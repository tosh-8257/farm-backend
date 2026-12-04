import {
  generateTxReference,
  generateWalletAddress,
} from '../common/utils/reference.util';
import { chainConfig } from '../chain-wallet/chain-config';
import { debitAvailable } from '../wallets/guarded-debit';
import { createBusinessChainAccount } from '../chain-wallet/business-chain.service';

/**
 * Business (merchant) wallet, separate from the owner's personal wallet.
 *
 * BUSINESS_WALLET_ENABLED (default off):
 *  - off: unchanged legacy behaviour, every business receipt lands in the
 *    owner's personal wallet and the Business tab shows that wallet.
 *  - on: receipts (invoices, payment links, escrow releases, project-fund
 *    payments, and deposits to the business Algorand address) credit the
 *    business wallet. Merchant QR sales credit the owner's personal balance
 *    and are still recorded on the business. The Business tab, merchant
 *    dashboard, payouts and project returns
 *    use it; the owner can "Move to personal" for free.
 *
 * The business wallet is a wallets row with wallet_type 'merchant' and
 * user_id NULL (so the ~100 personal lookups `findFirst({ user_id })` never
 * return it), linked from businesses.wallet_id. It is created lazily.
 * Nothing here moves an existing balance.
 */
export const businessWalletEnabled = (
  env: Record<string, string | undefined> = process.env,
) => env.BUSINESS_WALLET_ENABLED === 'true';

type Db = any;

async function personal(db: Db, ownerUserId: string) {
  return (
    (await db.wallets.findFirst({
      where: { user_id: ownerUserId, is_active: true, wallet_type: 'user' },
    })) ??
    (await db.wallets.findFirst({
      where: { user_id: ownerUserId, is_active: true },
    }))
  );
}

/** Owner's personal wallet (never the business wallet). */
export const personalWalletOf = personal;

/** Get or create the business wallet for an approved business. */
export async function ensureBusinessWallet(
  db: Db,
  business: {
    id: string;
    wallet_id?: string | null;
    trading_name?: string | null;
    legal_name?: string | null;
  },
) {
  const linked = business.wallet_id
    ? await db.wallets.findUnique({ where: { id: business.wallet_id } })
    : null;
  if (linked) return linked;
  const fresh = await db.businesses.findUnique({
    where: { id: business.id },
    select: { wallet_id: true, trading_name: true, legal_name: true },
  });
  if (fresh?.wallet_id) {
    const w = await db.wallets.findUnique({ where: { id: fresh.wallet_id } });
    if (w) return w;
  }
  const name = fresh?.trading_name || fresh?.legal_name || 'Business';
  const w = await db.wallets.create({
    data: {
      user_id: null,
      wallet_name: `${name} (Business)`.slice(0, 255),
      wallet_type: 'merchant',
      wallet_address: generateWalletAddress(
        'BIZ',
        business.id.replace(/-/g, ''),
      ),
      currency: 'FARM',
    },
  });
  // Race-safe link: only the first writer wins; a loser deactivates its row.
  const linkedNow = await db.businesses.updateMany({
    where: { id: business.id, wallet_id: null },
    data: { wallet_id: w.id },
  });
  if (!linkedNow.count) {
    await db.wallets.update({
      where: { id: w.id },
      data: { is_active: false },
    });
    const again = await db.businesses.findUnique({
      where: { id: business.id },
      select: { wallet_id: true },
    });
    return db.wallets.findUnique({ where: { id: again!.wallet_id! } });
  }
  // Own custodial Algorand account, created with the wallet. Only with the
  // root client (inside a caller's transaction the 60s tick creates it).
  if (typeof db.$transaction === 'function') {
    try {
      if (chainConfig().wallets.enabled)
        await createBusinessChainAccount(db, business.id, w.id);
    } catch {
      /* retried by BusinessChainService.tick; never logs key material */
    }
  }
  return w;
}

/**
 * Where money paid TO a business should land.
 * Flag off -> owner's personal wallet (legacy). Flag on -> business wallet
 * (if the owner has an approved business; otherwise personal).
 */
export async function settlementWalletFor(
  db: Db,
  key: {
    ownerUserId?: string | null;
    businessId?: string | null;
    merchantId?: string | null;
  },
) {
  let ownerUserId = key.ownerUserId ?? null;
  if (businessWalletEnabled()) {
    const where = key.businessId
      ? { id: key.businessId }
      : key.merchantId
        ? { merchant_id: key.merchantId }
        : ownerUserId
          ? { owner_user_id: ownerUserId }
          : null;
    const b = where
      ? await db.businesses.findFirst({
          where,
          select: {
            id: true,
            wallet_id: true,
            status: true,
            owner_user_id: true,
            trading_name: true,
            legal_name: true,
          },
        })
      : null;
    if (b?.status === 'approved') return ensureBusinessWallet(db, b);
    ownerUserId = ownerUserId ?? b?.owner_user_id ?? null;
  }
  if (!ownerUserId && key.merchantId) {
    const m = await db.merchants.findUnique({
      where: { id: key.merchantId },
      select: { user_id: true },
    });
    ownerUserId = m?.user_id ?? null;
  }
  return ownerUserId ? personal(db, ownerUserId) : null;
}

type MoveParams = {
  fromId: string;
  toId: string;
  amount: number;
  kind: string;
  description: string;
  metadata?: Record<string, unknown>;
};

/**
 * Free internal move between two wallets in one DB transaction (no fee).
 * Throws if the source's available balance (balance - locked) would go negative.
 */
export function internalMove(prisma: any, p: MoveParams) {
  return prisma.$transaction((tx: any) => internalMoveInTx(tx, p));
}

/** Same as internalMove, inside the caller's transaction. */
export async function internalMoveInTx(tx: any, p: MoveParams) {
  try {
    await debitAvailable(tx, p.fromId, p.amount);
  } catch {
    throw new Error('INSUFFICIENT_BUSINESS_BALANCE');
  }
  const from = await tx.wallets.findUnique({ where: { id: p.fromId } });
  const to = await tx.wallets.update({
    where: { id: p.toId },
    data: { balance: { increment: p.amount } },
  });
  const t = await tx.transactions.create({
    data: {
      transaction_reference: generateTxReference(),
      sender_wallet_id: p.fromId,
      receiver_wallet_id: p.toId,
      transaction_type: 'transfer',
      status: 'completed',
      amount: p.amount,
      fee: 0,
      net_amount: p.amount,
      description: p.description,
      metadata: { kind: p.kind, ...(p.metadata ?? {}) },
      processed_at: new Date(),
    },
  });
  await tx.ledger_entries.createMany({
    data: [
      {
        transaction_id: t.id,
        wallet_id: p.fromId,
        entry_type: 'debit',
        amount: p.amount,
        balance_before: Number(from.balance) + p.amount,
        balance_after: Number(from.balance),
        description: p.description,
        category: p.kind,
      },
      {
        transaction_id: t.id,
        wallet_id: p.toId,
        entry_type: 'credit',
        amount: p.amount,
        balance_before: Number(to.balance) - p.amount,
        balance_after: Number(to.balance),
        description: p.description,
        category: p.kind,
      },
    ],
  });
  return t;
}

/**
 * A business payout is funded by moving the amount business wallet -> the
 * owner's personal wallet, then withdrawing from the personal wallet. When
 * that withdrawal later fails (Paystack webhook, reconciler, status check,
 * admin reject), the hold is released on the personal wallet. This moves the
 * funding back to the business wallet, exactly once, in the caller's
 * transaction (right after the hold is released).
 *
 * Returns true when funds were returned. False when the withdrawal is not a
 * submitted business payout, was not funded from the business wallet
 * (BUSINESS_WALLET_ENABLED off, so the owner refund is already correct), or
 * the personal wallet cannot be debited (e.g. frozen); then nothing changes
 * and the refund stays on the personal wallet, as before.
 */
export async function returnBusinessPayoutFundingInTx(
  tx: any,
  withdrawalReference: string,
  reason: string,
): Promise<boolean> {
  const rec = await tx.business_api_payouts.findFirst({
    where: { withdrawal_reference: withdrawalReference, status: 'submitted' },
  });
  if (!rec) return false;
  const funding = await tx.transactions.findFirst({
    where: {
      status: 'completed',
      AND: [
        { metadata: { path: ['kind'], equals: 'business_payout_funding' } },
        { metadata: { path: ['payout_record'], equals: rec.id } },
      ],
    },
  });
  if (!funding?.sender_wallet_id || !funding?.receiver_wallet_id) return false;
  const previous =
    rec.response && typeof rec.response === 'object' ? rec.response : {};
  const claim = await tx.business_api_payouts.updateMany({
    where: { id: rec.id, status: 'submitted' },
    data: {
      status: 'failed',
      error: `Payout failed after submit: ${reason}`.slice(0, 500),
      response: {
        ...previous,
        data: { ...(previous.data ?? {}), status: 'FAILED' },
        refunded_to: 'business_wallet',
      },
    },
  });
  if (claim.count !== 1) return false;
  try {
    await internalMoveInTx(tx, {
      fromId: funding.receiver_wallet_id,
      toId: funding.sender_wallet_id,
      amount: Number(funding.amount),
      kind: 'business_payout_funding_reversal',
      description: 'Business payout failed; returned',
      metadata: {
        business_id: rec.business_id,
        payout_record: rec.id,
        withdrawal_reference: withdrawalReference,
      },
    });
  } catch {
    // Guarded debit refused (no SQL error): undo the claim, keep the refund
    // on the personal wallet rather than block the withdrawal refund.
    await tx.business_api_payouts.update({
      where: { id: rec.id },
      data: { status: 'submitted', error: null, response: rec.response },
    });
    return false;
  }
  return true;
}
