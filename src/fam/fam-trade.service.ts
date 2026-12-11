import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import {
  AlgorandWalletClient,
  isDefinitiveRejection,
} from '../chain-wallet/algorand-wallet.client';
import { walletSigner } from '../chain-wallet/key-vault';
import { generateTxReference } from '../common/utils/reference.util';
import { famToBaseUnits } from '../referral-rewards/referral-fam-payout';
import { FamWalletService } from './fam-wallet.service';
import {
  checkFamAmount,
  famAssetId,
  famSendEnabled,
  famTradeEnabled,
  famTradeLimits,
} from './fam-rules';

type Kind = 'buy' | 'sell' | 'send';

/**
 * FAM buy / sell / send. Price is fixed: 1 FARM = 1 FAM, settled against
 * the FAM reserve (FARM_RESERVE_ADDRESS). FAM is moved, never minted.
 *  - buy:  FARM debited from the user's wallet first (conditional update),
 *          then the reserve sends FAM; refunded if the send is rejected or
 *          expires unconfirmed.
 *  - sell: the user's FAM goes to the reserve first; FARM is credited only
 *          after that transfer confirms (claimed once per order).
 *  - send: FAM from the user's wallet to an Algorand address or FΛЯM user.
 * Every chain txId is saved before broadcast; a reconcile job settles rows
 * left in flight.
 */
@Injectable()
export class FamTradeService {
  private readonly log = new Logger(FamTradeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: AlgorandWalletClient,
    private readonly famWallet: FamWalletService,
  ) {}

  private asset(): bigint {
    const id = famAssetId(process.env);
    if (!id) throw new ServiceUnavailableException('FAM is not available yet.');
    return id;
  }

  private reserveAddress(): string {
    const a = process.env.FARM_RESERVE_ADDRESS?.trim();
    if (!a) throw new ServiceUnavailableException('FAM reserve is not set up.');
    return a;
  }

  quote(side: string, raw: number) {
    const amount = Number(raw);
    const limits = famTradeLimits(process.env);
    return {
      data: {
        side,
        price_farm_per_fam: 1,
        fam: amount,
        farm: amount,
        fee: 0,
        limits,
        enabled: famTradeEnabled(process.env),
        send_enabled: famSendEnabled(process.env),
      },
    };
  }

  private async usedToday(userId: string): Promise<number> {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const agg = await this.prisma.fam_orders.aggregate({
      where: {
        user_id: userId,
        created_at: { gte: since },
        status: { in: ['pending', 'sending', 'completed'] },
      },
      _sum: { amount: true },
    });
    return Number(agg._sum.amount ?? 0);
  }

  private async readyWallet(userId: string) {
    const w = await this.prisma.user_chain_wallets.findUnique({
      where: { user_id: userId },
    });
    if (!w || w.status !== 'ready')
      throw new BadRequestException('Your FΛЯM wallet is not ready yet.');
    return w;
  }

  private async ensureOptIn(userId: string, address: string, asset: bigint) {
    const s = await this.chain.optInStatus(address, asset);
    if (s === 'opted_in') return;
    if (s === 'unknown')
      throw new ServiceUnavailableException('Network busy, try again shortly.');
    await this.famWallet.optIn(userId); // daily-capped, funder pays
  }

  private async newOrder(
    userId: string,
    kind: Kind,
    amount: number,
    idem: string | undefined,
    extra: Partial<Prisma.fam_ordersUncheckedCreateInput> = {},
  ) {
    const key = idem?.trim().slice(0, 64) || null;
    if (key) {
      const prior = await this.prisma.fam_orders.findFirst({
        where: { user_id: userId, idempotency_key: key },
      });
      if (prior) return { order: prior, replay: true };
    }
    const err = checkFamAmount(
      amount,
      await this.usedToday(userId),
      famTradeLimits(process.env),
    );
    if (err) throw new BadRequestException(err);
    const order = await this.prisma.fam_orders.create({
      data: {
        user_id: userId,
        kind,
        amount,
        idempotency_key: key,
        status: 'pending',
        ...extra,
      },
    });
    return { order, replay: false };
  }

  private view(o: {
    id: string;
    kind: string;
    amount: unknown;
    status: string;
    tx_id: string | null;
    error: string | null;
  }) {
    return {
      data: {
        id: o.id,
        kind: o.kind,
        amount: Number(o.amount),
        status: o.status,
        tx_id: o.tx_id,
        error: o.error,
      },
    };
  }

  // ── BUY ────────────────────────────────────────────────────────────────
  async buy(userId: string, amount: number, idem?: string) {
    if (!famTradeEnabled(process.env))
      throw new ServiceUnavailableException('Buying FAM is not available yet.');
    const asset = this.asset();
    const w = await this.readyWallet(userId);
    const { order, replay } = await this.newOrder(userId, 'buy', amount, idem);
    if (replay) return this.view(order);
    try {
      await this.ensureOptIn(userId, w.address, asset);
    } catch (e) {
      await this.fail(order.id, e);
      throw e;
    }
    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
      select: { id: true },
    });
    if (!wallet) {
      await this.fail(order.id, 'no_wallet');
      throw new NotFoundException('Wallet not found');
    }
    // Debit FARM first, atomically and only if the balance covers it.
    const debited = await this.prisma.$transaction(async (tx) => {
      const n =
        await tx.$executeRaw`UPDATE wallets SET balance = balance - ${amount}::numeric
        WHERE id = ${wallet.id}::uuid AND COALESCE(balance, 0) >= ${amount}::numeric`;
      if (!n) return null;
      const t = await tx.transactions.create({
        data: {
          transaction_reference: generateTxReference(),
          sender_wallet_id: wallet.id,
          transaction_type: 'conversion',
          status: 'pending',
          amount,
          fee: 0,
          net_amount: amount,
          description: `Bought ${amount} FAM (1 FARM = 1 FAM)`,
          metadata: { kind: 'fam_buy', fam_order_id: order.id },
        },
      });
      await tx.ledger_entries.create({
        data: {
          transaction_id: t.id,
          wallet_id: wallet.id,
          entry_type: 'debit',
          amount,
          description: 'FARM paid for FAM',
          category: 'fam_buy',
        },
      });
      await tx.fam_orders.update({
        where: { id: order.id },
        data: { status: 'sending', transaction_id: t.id },
      });
      return t.id;
    });
    if (!debited) {
      await this.fail(order.id, 'insufficient_farm');
      throw new BadRequestException('Not enough FARM.');
    }
    let prep: Awaited<ReturnType<AlgorandWalletClient['prepareReservePayout']>>;
    try {
      prep = await this.chain.prepareReservePayout({
        to: w.address,
        assetId: asset,
        amount: famToBaseUnits(amount),
        note: 'FARM: FAM purchase',
      });
    } catch {
      await this.refundBuy(order.id, 'sign_failed');
      throw new ServiceUnavailableException(
        'Could not send FAM right now. Your FARM was returned.',
      );
    }
    await this.prisma.fam_orders.update({
      where: { id: order.id },
      data: { tx_id: prep.txId, last_valid: prep.lastValid },
    });
    try {
      await prep.broadcast();
    } catch (e) {
      if (isDefinitiveRejection(e)) {
        await this.refundBuy(order.id, 'rejected_by_network');
        throw new ServiceUnavailableException(
          'The network rejected the transfer. Your FARM was returned.',
        );
      }
      return this.view({
        ...order,
        status: 'sending',
        tx_id: prep.txId,
        error: null,
      });
    }
    if (await this.chain.waitConfirmed(prep.txId))
      await this.completeBuy(order.id);
    return this.view(
      (await this.prisma.fam_orders.findUnique({ where: { id: order.id } }))!,
    );
  }

  private async completeBuy(orderId: string) {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.fam_orders.updateMany({
        where: { id: orderId, status: 'sending' },
        data: { status: 'completed' },
      });
      if (!c.count) return;
      const o = await tx.fam_orders.findUnique({ where: { id: orderId } });
      if (o?.transaction_id)
        await tx.transactions.update({
          where: { id: o.transaction_id },
          data: { status: 'completed', processed_at: new Date() },
        });
    });
  }

  private async refundBuy(orderId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.fam_orders.updateMany({
        where: { id: orderId, status: 'sending' },
        data: { status: 'refunded', error: reason, tx_id: null },
      });
      if (!c.count) return;
      const o = await tx.fam_orders.findUnique({ where: { id: orderId } });
      if (!o?.transaction_id) return;
      const t = await tx.transactions.findUnique({
        where: { id: o.transaction_id },
      });
      if (!t?.sender_wallet_id) return;
      await tx.wallets.update({
        where: { id: t.sender_wallet_id },
        data: { balance: { increment: Number(o.amount) } },
      });
      await tx.ledger_entries.create({
        data: {
          transaction_id: t.id,
          wallet_id: t.sender_wallet_id,
          entry_type: 'credit',
          amount: Number(o.amount),
          description: 'FAM purchase refunded',
          category: 'fam_buy_refund',
        },
      });
      await tx.transactions.update({
        where: { id: t.id },
        data: { status: 'failed' },
      });
    });
  }

  // ── SELL ───────────────────────────────────────────────────────────────
  async sell(userId: string, amount: number, idem?: string) {
    if (!famTradeEnabled(process.env))
      throw new ServiceUnavailableException(
        'Selling FAM is not available yet.',
      );
    const asset = this.asset();
    const reserve = this.reserveAddress();
    const w = await this.readyWallet(userId);
    const bal = await this.chain.assetBalance(w.address, asset).catch(() => 0n);
    if (bal < famToBaseUnits(amount))
      throw new BadRequestException('Not enough FAM.');
    const { order, replay } = await this.newOrder(
      userId,
      'sell',
      amount,
      idem,
      {
        to_address: reserve,
      },
    );
    if (replay) return this.view(order);
    return this.sendFrom(order.id, w, reserve, asset, amount, 'FARM: FAM sale');
  }

  private async completeSell(orderId: string) {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.fam_orders.updateMany({
        where: { id: orderId, status: 'sending', kind: 'sell' },
        data: { status: 'completed' },
      });
      if (!c.count) return; // credited once only
      const o = (await tx.fam_orders.findUnique({ where: { id: orderId } }))!;
      const wallet = await tx.wallets.findFirst({
        where: { user_id: o.user_id, is_active: true, wallet_type: 'user' },
        select: { id: true },
      });
      if (!wallet) throw new Error('Wallet not found for FAM sale credit');
      const amount = Number(o.amount);
      await tx.wallets.update({
        where: { id: wallet.id },
        data: { balance: { increment: amount } },
      });
      const t = await tx.transactions.create({
        data: {
          transaction_reference: generateTxReference(),
          receiver_wallet_id: wallet.id,
          transaction_type: 'conversion',
          status: 'completed',
          amount,
          fee: 0,
          net_amount: amount,
          description: `Sold ${amount} FAM (1 FAM = 1 FARM)`,
          metadata: { kind: 'fam_sell', fam_order_id: o.id, tx_id: o.tx_id },
          processed_at: new Date(),
        },
      });
      await tx.ledger_entries.create({
        data: {
          transaction_id: t.id,
          wallet_id: wallet.id,
          entry_type: 'credit',
          amount,
          description: 'FARM received for FAM',
          category: 'fam_sell',
        },
      });
      await tx.fam_orders.update({
        where: { id: o.id },
        data: { transaction_id: t.id },
      });
    });
  }

  // ── SEND ───────────────────────────────────────────────────────────────
  async send(
    userId: string,
    amount: number,
    to: { address?: string; username?: string },
    idem?: string,
  ) {
    if (!famSendEnabled(process.env))
      throw new ServiceUnavailableException(
        'Sending FAM is not available yet.',
      );
    const asset = this.asset();
    const w = await this.readyWallet(userId);
    let address = to.address?.trim();
    let toUserId: string | null = null;
    if (!address && to.username) {
      const u = await this.prisma.users.findFirst({
        where: { username: to.username.trim().replace(/^@/, '') },
        select: { id: true },
      });
      if (!u) throw new BadRequestException('No FΛЯM user with that username.');
      const rw = await this.readyWallet(u.id).catch(() => null);
      if (!rw)
        throw new BadRequestException('That user has no FAM wallet yet.');
      await this.ensureOptIn(u.id, rw.address, asset);
      address = rw.address;
      toUserId = u.id;
    }
    if (!address || !AlgorandWalletClient.isValidAddress(address))
      throw new BadRequestException(
        'Enter a valid Algorand address or username.',
      );
    if (address === w.address)
      throw new BadRequestException('That is your own wallet.');
    if (!toUserId) {
      const s = await this.chain.optInStatus(address, asset);
      if (s === 'not_opted_in')
        throw new BadRequestException(
          'That address has not turned on FAM (asset opt-in) yet.',
        );
    }
    const bal = await this.chain.assetBalance(w.address, asset).catch(() => 0n);
    if (bal < famToBaseUnits(amount))
      throw new BadRequestException('Not enough FAM.');
    const { order, replay } = await this.newOrder(
      userId,
      'send',
      amount,
      idem,
      {
        to_address: address,
        to_user_id: toUserId,
      },
    );
    if (replay) return this.view(order);
    return this.sendFrom(
      order.id,
      w,
      address,
      asset,
      amount,
      'FARM: FAM transfer',
    );
  }

  /** User → address FAM transfer with outbox; completes sells on confirm. */
  private async sendFrom(
    orderId: string,
    w: Parameters<typeof walletSigner>[0],
    to: string,
    asset: bigint,
    amount: number,
    note: string,
  ) {
    await this.prisma.fam_orders.update({
      where: { id: orderId },
      data: { status: 'sending' },
    });
    const sk = walletSigner(w);
    let prep: Awaited<ReturnType<AlgorandWalletClient['prepareFarmTransfer']>>;
    try {
      prep = await this.chain.prepareFarmTransfer({
        from: w.address,
        signer: sk,
        to,
        assetId: asset,
        amount: famToBaseUnits(amount),
        note,
      });
    } catch {
      await this.fail(orderId, 'sign_failed');
      throw new ServiceUnavailableException('Could not send FAM right now.');
    } finally {
      sk.wipe();
    }
    await this.prisma.fam_orders.update({
      where: { id: orderId },
      data: { tx_id: prep.txId, last_valid: prep.lastValid },
    });
    try {
      await prep.send();
    } catch (e) {
      if (isDefinitiveRejection(e)) {
        await this.fail(orderId, 'rejected_by_network');
        throw new ServiceUnavailableException(
          'The network rejected the transfer.',
        );
      }
    }
    if (await this.chain.waitConfirmed(prep.txId))
      await this.onConfirmed(orderId);
    return this.view(
      (await this.prisma.fam_orders.findUnique({ where: { id: orderId } }))!,
    );
  }

  private async onConfirmed(orderId: string) {
    const o = await this.prisma.fam_orders.findUnique({
      where: { id: orderId },
    });
    if (!o) return;
    if (o.kind === 'buy') return this.completeBuy(orderId);
    if (o.kind === 'sell') return this.completeSell(orderId);
    await this.prisma.fam_orders.updateMany({
      where: { id: orderId, status: 'sending' },
      data: { status: 'completed' },
    });
  }

  private async fail(orderId: string, e: unknown) {
    const msg =
      typeof e === 'string' ? e : e instanceof Error ? e.message : 'failed';
    await this.prisma.fam_orders.updateMany({
      where: { id: orderId, status: { in: ['pending', 'sending'] } },
      data: { status: 'failed', error: msg.slice(0, 200), tx_id: null },
    });
  }

  async history(userId: string) {
    const rows = await this.prisma.fam_orders.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 50,
      select: {
        id: true,
        kind: true,
        amount: true,
        status: true,
        to_address: true,
        tx_id: true,
        created_at: true,
      },
    });
    return { data: rows.map((r) => ({ ...r, amount: Number(r.amount) })) };
  }

  /** Settles orders left in flight (restart / timeout). */
  @Cron('*/2 * * * *')
  async reconcile(): Promise<number> {
    if (!famAssetId(process.env)) return 0;
    const rows = await this.prisma.fam_orders.findMany({
      where: { status: 'sending', tx_id: { not: null } },
      take: 50,
    });
    let n = 0;
    // Buys debited but never signed (crash between debit and sign): refund.
    const stale = await this.prisma.fam_orders.findMany({
      where: {
        kind: 'buy',
        status: 'sending',
        tx_id: null,
        updated_at: { lt: new Date(Date.now() - 10 * 60_000) },
      },
      take: 50,
      select: { id: true },
    });
    for (const o of stale) {
      await this.refundBuy(o.id, 'never_sent');
      n++;
    }
    let round: bigint | null = null;
    for (const o of rows) {
      try {
        const s = await this.chain.txStatus(o.tx_id!);
        if (s === 'confirmed') {
          await this.onConfirmed(o.id);
          n++;
        } else if (s === 'unknown' && o.last_valid != null) {
          round ??= await this.chain.currentRound();
          if (round > o.last_valid) {
            if (o.kind === 'buy')
              await this.refundBuy(o.id, 'expired_unconfirmed');
            else await this.fail(o.id, 'expired_unconfirmed');
            n++;
          }
        }
      } catch (e) {
        this.log.warn(
          `FAM order reconcile failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    return n;
  }
}
