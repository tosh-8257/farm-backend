import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { SecurityService } from '../security/security.service';
import {
  PaystackService,
  PaystackTransferInitiationError,
} from '../paystack/paystack.service';
import { NotificationsService } from '../notifications/notifications.service';
import { authorizeSpend, SpendAuth } from '../security/authorize-spend';
import {
  describeTarget,
  lipaHistoryDescription,
  payeeLabelFor,
  providerRecipientName,
  LIPA_OPEN_STATUSES,
  lipaEnabled,
  lipaFeeBps,
  lipaLimits,
  lipaQuote,
  lipaRequestHash,
  LipaTarget,
  newLipaReference,
  paystackRecipientFor,
  validateAmount,
  validateTarget,
} from './lipa-na-farm.rules';

export interface LipaTargetInput {
  kind: string;
  destination: string;
  accountReference?: string | null;
}

export interface LipaPayInput extends LipaTargetInput, SpendAuth {
  amount: number;
  idempotencyKey: string;
  saveRecipient?: boolean;
  nickname?: string;
}

type Payment = {
  id: string;
  user_id: string;
  wallet_id: string;
  reference: string;
  kind: string;
  destination: string;
  account_reference: string | null;
  recipient_name: string | null;
  name_verified: boolean;
  recipient_code: string | null;
  transfer_code: string | null;
  amount: Prisma.Decimal | number;
  fee: Prisma.Decimal | number;
  total: Prisma.Decimal | number;
  fee_bps: number;
  currency: string;
  status: string;
  transaction_id: string | null;
  failure_reason: string | null;
  completed_at: Date | null;
  refunded_at: Date | null;
  created_at: Date;
};

const OPEN = [...LIPA_OPEN_STATUSES];

/**
 * Lipa na FARM: pays M-Pesa tills, paybills and mobile numbers from the FARM
 * balance (1 FARM = 1 KES) through Paystack transfers.
 *
 * Money flow: total (amount + fee) is held in wallets.locked_balance when the
 * payment is accepted. transfer.success debits it and books the fee;
 * transfer.failed / transfer.reversed releases it exactly once (status claim).
 */
@Injectable()
export class LipaNaFarmService {
  private readonly logger = new Logger(LipaNaFarmService.name);
  private reconciling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly paystack: PaystackService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly security?: SecurityService,
  ) {}

  config() {
    return {
      enabled: lipaEnabled(),
      fee_bps: lipaFeeBps(),
      currency: 'KES',
      farm_per_kes: 1,
      limits: lipaLimits(),
    };
  }

  private assertEnabled() {
    if (!lipaEnabled()) {
      throw new ForbiddenException('Lipa na FARM is not available yet');
    }
  }

  /** Saved name first, then a read-only Paystack lookup when allowed. */
  private async resolveName(userId: string, target: LipaTarget) {
    const saved = await this.prisma.lipa_recipients.findUnique({
      where: {
        user_id_kind_destination_account_reference: {
          user_id: userId,
          kind: target.kind,
          destination: target.destination,
          account_reference: target.accountReference ?? '',
        },
      },
    });
    if (process.env.LIPA_NA_FARM_RESOLVE_NAMES === 'true') {
      const { bank_code } = paystackRecipientFor(target.kind);
      const name = await this.paystack.resolveAccountName(
        target.destination,
        bank_code,
      );
      if (name) return { name, verified: true, source: 'paystack', saved };
    }
    if (saved?.name) {
      return { name: saved.name, verified: false, source: 'saved', saved };
    }
    return { name: null, verified: false, source: null, saved };
  }

  async quote(userId: string, input: LipaTargetInput & { amount: number }) {
    this.assertEnabled();
    const target = validateTarget(input);
    const amount = validateAmount(input.amount);
    const q = lipaQuote(amount);
    const name = await this.resolveName(userId, target);
    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
    });
    const available = wallet
      ? Number(wallet.balance ?? 0) - Number(wallet.locked_balance ?? 0)
      : 0;
    return {
      kind: target.kind,
      destination: target.destination,
      account_reference: target.accountReference,
      label: describeTarget({
        kind: target.kind,
        destination: target.destination,
        account_reference: target.accountReference,
      }),
      recipient_name: name.name,
      name_verified: name.verified,
      name_source: name.source,
      currency: 'KES',
      ...q,
      farm_debit: q.total,
      sufficient_balance: available >= q.total,
    };
  }

  async pay(userId: string, input: LipaPayInput) {
    this.assertEnabled();
    const key = String(input.idempotencyKey ?? '').trim();
    if (key.length < 8 || key.length > 120) {
      throw new BadRequestException('idempotencyKey must be 8-120 characters');
    }
    const target = validateTarget(input);
    const amount = validateAmount(input.amount);
    await authorizeSpend(this.auth, this.security, userId, input);

    const hash = lipaRequestHash(target, amount);
    const prior = await this.prisma.lipa_payments.findUnique({
      where: {
        user_id_idempotency_key: { user_id: userId, idempotency_key: key },
      },
    });
    if (prior) return this.replay(prior, hash);

    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
    });
    if (!wallet) throw new BadRequestException('Active wallet not found');

    const q = lipaQuote(amount);
    const name = await this.resolveName(userId, target);
    const reference = newLipaReference();
    const limits = lipaLimits();
    const label = describeTarget({
      kind: target.kind,
      destination: target.destination,
      account_reference: target.accountReference,
    });

    let payment: Payment;
    try {
      payment = await this.prisma.$transaction(async (tx) => {
        const held = await tx.$executeRaw`
          UPDATE wallets
             SET locked_balance = COALESCE(locked_balance, 0) + ${q.total}::numeric
           WHERE id = ${wallet.id}::uuid
             AND COALESCE(is_frozen, false) = false
             AND COALESCE(balance, 0) - COALESCE(locked_balance, 0) >= ${q.total}::numeric`;
        if (Number(held) !== 1) {
          throw new BadRequestException(
            'Insufficient balance. The payment was not sent.',
          );
        }
        // The wallet row lock above serialises this user's limit check.
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recent = await tx.lipa_payments.aggregate({
          where: {
            user_id: userId,
            created_at: { gte: since },
            status: { notIn: ['failed', 'refunded', 'reversed'] },
          },
          _sum: { amount: true },
          _count: { _all: true },
        });
        const count = Number(recent?._count?._all ?? 0);
        const sum = Number(recent?._sum?.amount ?? 0);
        if (limits.dailyMaxCount > 0 && count + 1 > limits.dailyMaxCount) {
          throw new BadRequestException(
            `Daily limit reached (${limits.dailyMaxCount} payments per 24 hours)`,
          );
        }
        if (limits.dailyMaxAmount > 0 && sum + amount > limits.dailyMaxAmount) {
          throw new BadRequestException(
            `Daily limit is KES ${limits.dailyMaxAmount.toLocaleString('en-US')} per 24 hours`,
          );
        }

        const txn = await tx.transactions.create({
          data: {
            transaction_reference: reference,
            sender_wallet_id: wallet.id,
            transaction_type: 'withdrawal',
            status: 'pending',
            amount: q.total,
            fee: q.fee,
            net_amount: q.amount,
            currency: 'FARM',
            payment_channel: 'lipa_na_farm',
            description: `Lipa na FARM — ${label}`,
            metadata: {
              type: 'lipa_na_farm',
              provider: 'paystack',
              user_id: userId,
              reference,
              kind: target.kind,
              destination: target.destination,
              account_reference: target.accountReference,
              amount_kes: q.amount,
              fee_bps: q.fee_bps,
              farm_per_kes: 1,
            },
          },
        });
        const created = await tx.lipa_payments.create({
          data: {
            user_id: userId,
            wallet_id: wallet.id,
            reference,
            idempotency_key: key,
            request_hash: hash,
            kind: target.kind,
            destination: target.destination,
            account_reference: target.accountReference,
            recipient_name: name.name,
            name_verified: name.verified,
            recipient_code: name.saved?.recipient_code ?? null,
            amount: q.amount,
            fee: q.fee,
            total: q.total,
            fee_bps: q.fee_bps,
            status: 'held',
            transaction_id: txn.id,
          },
        });
        await tx.ledger_entries.create({
          data: {
            transaction_id: txn.id,
            wallet_id: wallet.id,
            entry_type: 'hold',
            amount: q.total,
            description: `Lipa na FARM hold — ref: ${reference}`,
            category: 'lipa_na_farm',
          },
        });
        await tx.lipa_recipients.upsert({
          where: {
            user_id_kind_destination_account_reference: {
              user_id: userId,
              kind: target.kind,
              destination: target.destination,
              account_reference: target.accountReference ?? '',
            },
          },
          create: {
            user_id: userId,
            kind: target.kind,
            destination: target.destination,
            account_reference: target.accountReference ?? '',
            name: name.name,
            nickname: input.nickname?.trim().slice(0, 60) || null,
            saved: input.saveRecipient === true,
            use_count: 1,
            last_used_at: new Date(),
          },
          update: {
            use_count: { increment: 1 },
            last_used_at: new Date(),
            ...(name.name ? { name: name.name } : {}),
            ...(input.saveRecipient === true ? { saved: true } : {}),
            ...(input.nickname?.trim()
              ? { nickname: input.nickname.trim().slice(0, 60) }
              : {}),
          },
        });
        return created;
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const again = await this.prisma.lipa_payments.findUnique({
          where: {
            user_id_idempotency_key: { user_id: userId, idempotency_key: key },
          },
        });
        if (again) return this.replay(again, hash);
      }
      throw err;
    }

    const settled = await this.sendTransfer(payment);
    return { replayed: false, receipt: this.receipt(settled) };
  }

  private replay(prior: Payment, hash: string) {
    if ((prior as any).request_hash !== hash) {
      throw new ConflictException(
        'idempotencyKey was already used for a different payment',
      );
    }
    return { replayed: true, receipt: this.receipt(prior) };
  }

  /** Creates (or reuses) the Paystack recipient and initiates the transfer. */
  private async sendTransfer(payment: Payment): Promise<Payment> {
    try {
      let recipientCode = payment.recipient_code;
      if (!recipientCode) {
        const { type, bank_code } = paystackRecipientFor(
          payment.kind as LipaTarget['kind'],
        );
        const recipient = await this.paystack.createTransferRecipient({
          type,
          name: payment.recipient_name || describeTarget(payment).slice(0, 100),
          account_number: payment.destination,
          bank_code,
          currency: 'KES',
        });
        recipientCode = recipient?.recipient_code;
        if (!recipientCode) {
          throw new PaystackTransferInitiationError(
            'Paystack did not return a recipient code',
            'rejected',
          );
        }
        // Paystack's account_name is provider-verified; a saved name is not.
        const providerName = providerRecipientName(recipient);
        const resolvedName = providerName || payment.recipient_name || null;
        const nameVerified = providerName ? true : payment.name_verified;
        await this.prisma.lipa_recipients.updateMany({
          where: {
            user_id: payment.user_id,
            kind: payment.kind,
            destination: payment.destination,
            account_reference: payment.account_reference ?? '',
          },
          data: { recipient_code: recipientCode, name: resolvedName },
        });
        await this.prisma.lipa_payments.update({
          where: { id: payment.id },
          data: {
            recipient_code: recipientCode,
            recipient_name: resolvedName,
            name_verified: nameVerified,
          },
        });
      }

      const response = await this.paystack.initiateTransfer({
        source: 'balance',
        amount: Number(payment.amount),
        recipient: recipientCode,
        reference: payment.reference,
        currency: 'KES',
        reason: `Lipa na FARM ${describeTarget(payment)}`.slice(0, 100),
        ...(payment.kind === 'paybill'
          ? { account_reference: payment.account_reference }
          : payment.kind === 'till'
            ? { account_reference: payment.destination }
            : {}),
      });
      const data = response?.data ?? {};
      const status = String(data.status ?? '').toLowerCase();
      if (status === 'failed' || status === 'reversed') {
        await this.release(
          payment.reference,
          'Paystack rejected the transfer',
          'failed',
        );
      } else {
        if (status === 'otp') {
          this.logger.warn(
            `Lipa na FARM ${payment.reference} needs a Paystack OTP. Disable transfer OTP for automatic payouts.`,
          );
        }
        await this.prisma.lipa_payments.updateMany({
          where: { id: payment.id, status: 'held' },
          data: {
            status: 'processing',
            transfer_code: data.transfer_code ?? null,
          },
        });
      }
    } catch (e: any) {
      if (
        e instanceof PaystackTransferInitiationError &&
        e.outcome === 'unknown'
      ) {
        // Funds stay held; the reconciler or the webhook settles it.
        await this.prisma.lipa_payments.updateMany({
          where: { id: payment.id, status: 'held' },
          data: { status: 'unknown', failure_reason: e.message?.slice(0, 500) },
        });
      } else {
        await this.release(
          payment.reference,
          e?.message || 'The payment could not be sent',
          'failed',
        );
      }
    }
    return (await this.prisma.lipa_payments.findUnique({
      where: { id: payment.id },
    })) as Payment;
  }

  /**
   * Paystack transfer.* webhook for an lnf_ reference. The HTTP layer has
   * already verified the x-paystack-signature. Returns true when handled.
   */
  async handleTransferWebhook(event: string, data: any): Promise<boolean> {
    const reference = data?.reference;
    const payment = (await this.prisma.lipa_payments.findUnique({
      where: { reference },
    })) as Payment | null;
    if (!payment) {
      this.logger.warn(
        `Lipa na FARM webhook for unknown reference ${reference}`,
      );
      return false;
    }
    const expected = Math.round(Number(payment.amount) * 100);
    if (data?.amount !== undefined && Number(data.amount) !== expected) {
      this.logger.error(
        `Lipa na FARM webhook amount mismatch ${reference}: expected ${expected}, got ${data.amount}`,
      );
      return false;
    }
    if (data?.currency && String(data.currency).toUpperCase() !== 'KES') {
      this.logger.error(`Lipa na FARM webhook currency mismatch ${reference}`);
      return false;
    }
    // data.reason is our own narration, not a failure cause.
    const rawReason =
      data?.reason_for_failure ||
      data?.failure_message ||
      data?.gateway_response ||
      data?.failures ||
      null;
    const reason =
      rawReason && typeof rawReason === 'object'
        ? JSON.stringify(rawReason).slice(0, 500)
        : rawReason;
    switch (event) {
      case 'transfer.success':
        return this.finalize(
          reference,
          data?.transfer_code,
          providerRecipientName(data?.recipient),
        );
      case 'transfer.failed':
        return this.release(
          reference,
          String(reason ?? 'Transfer failed'),
          'failed',
        );
      case 'transfer.reversed':
        if (payment.status === 'completed') {
          return this.reverseCompleted(
            reference,
            String(reason ?? 'Transfer reversed'),
          );
        }
        return this.release(
          reference,
          String(reason ?? 'Transfer reversed'),
          'reversed',
        );
      default:
        return false;
    }
  }

  /** transfer.success: debit the held total and book the fee. Exactly once. */
  async finalize(
    reference: string,
    transferCode?: string,
    verifiedName?: string | null,
  ): Promise<boolean> {
    const found = (await this.prisma.lipa_payments.findUnique({
      where: { reference },
    })) as Payment | null;
    if (!found) return false;
    // A name in the provider's own success event is verified; use it.
    const payment: Payment = verifiedName
      ? { ...found, recipient_name: verifiedName, name_verified: true }
      : found;
    const total = Number(payment.total);
    const fee = Number(payment.fee);
    const done = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.lipa_payments.updateMany({
        where: { id: payment.id, status: { in: OPEN } },
        data: {
          status: 'completed',
          completed_at: new Date(),
          ...(transferCode ? { transfer_code: transferCode } : {}),
          ...(verifiedName
            ? { recipient_name: verifiedName, name_verified: true }
            : {}),
        },
      });
      if (claim.count !== 1) return false;
      const before = await tx.wallets.findUnique({
        where: { id: payment.wallet_id },
      });
      const debited = await tx.$executeRaw`
        UPDATE wallets
           SET balance = COALESCE(balance, 0) - ${total}::numeric,
               locked_balance = GREATEST(COALESCE(locked_balance, 0) - ${total}::numeric, 0)
         WHERE id = ${payment.wallet_id}::uuid
           AND COALESCE(balance, 0) >= ${total}::numeric`;
      if (Number(debited) !== 1) {
        throw new Error(`Held balance missing for Lipa na FARM ${reference}`);
      }
      const balanceBefore = Number(before?.balance ?? 0);
      await tx.ledger_entries.create({
        data: {
          transaction_id: payment.transaction_id,
          wallet_id: payment.wallet_id,
          entry_type: 'debit',
          amount: total,
          balance_before: balanceBefore,
          balance_after: balanceBefore - total,
          description: `Lipa na FARM paid — ref: ${reference}`,
          category: 'lipa_na_farm',
        },
      });
      if (fee > 0) {
        const feeWallet = await this.feeWallet(tx);
        await tx.wallets.update({
          where: { id: feeWallet.id },
          data: { balance: { increment: fee } },
        });
        await tx.ledger_entries.create({
          data: {
            transaction_id: payment.transaction_id,
            wallet_id: feeWallet.id,
            entry_type: 'credit',
            amount: fee,
            balance_before: Number(feeWallet.balance ?? 0),
            balance_after: Number(feeWallet.balance ?? 0) + fee,
            description: `Lipa na FARM fee — ref: ${reference}`,
            category: 'lipa_na_farm_fee',
          },
        });
      }
      if (payment.transaction_id) {
        await tx.transactions.update({
          where: { id: payment.transaction_id },
          data: {
            status: 'completed',
            processed_at: new Date(),
            // History shows who was paid, not only the number.
            description: lipaHistoryDescription(payment),
          },
        });
      }
      return true;
    });
    if (done) {
      await this.notify(
        payment,
        'lipa_na_farm_completed',
        'Payment sent',
        `KES ${Number(payment.amount).toLocaleString('en-US')} sent to ${this.payeeLabel(payment)}.`,
      );
    }
    return done;
  }

  /** transfer.failed / reversed before success: release the hold exactly once. */
  async release(
    reference: string,
    reason: string,
    outcome: 'failed' | 'reversed',
  ): Promise<boolean> {
    const payment = (await this.prisma.lipa_payments.findUnique({
      where: { reference },
    })) as Payment | null;
    if (!payment) return false;
    const total = Number(payment.total);
    const done = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.lipa_payments.updateMany({
        where: { id: payment.id, status: { in: OPEN } },
        data: {
          status: 'refunded',
          failure_reason: reason.slice(0, 500),
          refunded_at: new Date(),
        },
      });
      if (claim.count !== 1) return false;
      await tx.$executeRaw`
        UPDATE wallets
           SET locked_balance = GREATEST(COALESCE(locked_balance, 0) - ${total}::numeric, 0)
         WHERE id = ${payment.wallet_id}::uuid`;
      await tx.ledger_entries.create({
        data: {
          transaction_id: payment.transaction_id,
          wallet_id: payment.wallet_id,
          entry_type: 'release',
          amount: total,
          description: `Lipa na FARM hold released (${outcome}) — ref: ${reference}`,
          category: 'lipa_na_farm',
        },
      });
      if (payment.transaction_id) {
        await tx.transactions.update({
          where: { id: payment.transaction_id },
          data: {
            status: outcome === 'reversed' ? 'reversed' : 'failed',
            processed_at: new Date(),
          },
        });
      }
      return true;
    });
    if (done) {
      await this.notify(
        payment,
        'lipa_na_farm_failed',
        'Payment not sent',
        `Your payment to ${this.payeeLabel(payment)} did not go through. ${Number(payment.total).toLocaleString('en-US')} FARM is back in your balance.`,
      );
    }
    return done;
  }

  /** transfer.reversed after success: refund the debited total once. */
  async reverseCompleted(reference: string, reason: string): Promise<boolean> {
    const payment = (await this.prisma.lipa_payments.findUnique({
      where: { reference },
    })) as Payment | null;
    if (!payment) return false;
    const total = Number(payment.total);
    const fee = Number(payment.fee);
    const done = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.lipa_payments.updateMany({
        where: { id: payment.id, status: 'completed' },
        data: {
          status: 'reversed',
          failure_reason: reason.slice(0, 500),
          refunded_at: new Date(),
        },
      });
      if (claim.count !== 1) return false;
      if (fee > 0) {
        const feeWallet = await this.feeWallet(tx);
        const taken = await tx.$executeRaw`
          UPDATE wallets SET balance = COALESCE(balance, 0) - ${fee}::numeric
           WHERE id = ${feeWallet.id}::uuid AND COALESCE(balance, 0) >= ${fee}::numeric`;
        if (Number(taken) !== 1) {
          throw new Error(
            `Fee wallet cannot cover Lipa na FARM reversal ${reference}`,
          );
        }
        await tx.ledger_entries.create({
          data: {
            transaction_id: payment.transaction_id,
            wallet_id: feeWallet.id,
            entry_type: 'debit',
            amount: fee,
            description: `Lipa na FARM fee reversed — ref: ${reference}`,
            category: 'lipa_na_farm_fee',
          },
        });
      }
      const before = await tx.wallets.findUnique({
        where: { id: payment.wallet_id },
      });
      await tx.wallets.update({
        where: { id: payment.wallet_id },
        data: { balance: { increment: total } },
      });
      const balanceBefore = Number(before?.balance ?? 0);
      await tx.ledger_entries.create({
        data: {
          transaction_id: payment.transaction_id,
          wallet_id: payment.wallet_id,
          entry_type: 'credit',
          amount: total,
          balance_before: balanceBefore,
          balance_after: balanceBefore + total,
          description: `Lipa na FARM reversed — ref: ${reference}`,
          category: 'lipa_na_farm',
        },
      });
      if (payment.transaction_id) {
        await tx.transactions.update({
          where: { id: payment.transaction_id },
          data: { status: 'reversed' },
        });
      }
      return true;
    });
    if (done) {
      await this.notify(
        payment,
        'lipa_na_farm_reversed',
        'Payment reversed',
        `Your payment to ${this.payeeLabel(payment)} was reversed. ${total.toLocaleString('en-US')} FARM is back in your balance.`,
      );
    }
    return done;
  }

  /** LIPA_NA_FARM_FEE_WALLET_ID, else the super admin wallet (as withdrawal fees). */
  private async feeWallet(tx: any) {
    const configured = process.env.LIPA_NA_FARM_FEE_WALLET_ID?.trim();
    if (configured) {
      const w = await tx.wallets.findUnique({ where: { id: configured } });
      if (w) return w;
    }
    const admin = await tx.users.findFirst({
      where: { role: 'super_admin', is_deleted: false },
      include: { wallets: { where: { is_active: true }, take: 1 } },
    });
    const w = admin?.wallets?.[0];
    if (!w) throw new Error('Lipa na FARM fee wallet not found');
    return w;
  }

  private payeeLabel(p: Payment) {
    return payeeLabelFor(p);
  }

  private async notify(
    payment: Payment,
    type: string,
    title: string,
    body: string,
  ) {
    try {
      await this.notifications.sendNotification(payment.user_id, {
        type,
        title,
        body,
        entityId: payment.id,
        metadata: {
          reference: payment.reference,
          amount: Number(payment.amount),
          fee: Number(payment.fee),
          total: Number(payment.total),
          currency: 'KES',
        },
      });
    } catch (e: any) {
      this.logger.warn(`Lipa na FARM notification failed: ${e?.message ?? e}`);
    }
  }

  receipt(p: Payment) {
    return {
      id: p.id,
      reference: p.reference,
      status: p.status,
      kind: p.kind,
      destination: p.destination,
      account_reference: p.account_reference,
      label: describeTarget(p),
      recipient_name: p.recipient_name,
      name_verified: p.name_verified,
      amount: Number(p.amount),
      fee: Number(p.fee),
      total: Number(p.total),
      fee_bps: p.fee_bps,
      currency: 'KES',
      farm_debit: Number(p.total),
      transfer_code: p.transfer_code,
      failure_reason: p.failure_reason,
      created_at: p.created_at,
      completed_at: p.completed_at,
      refunded_at: p.refunded_at,
    };
  }

  async list(userId: string, limit = 20) {
    const rows = await this.prisma.lipa_payments.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: Math.min(Math.max(Number(limit) || 20, 1), 100),
    });
    return { data: rows.map((r) => this.receipt(r as Payment)) };
  }

  async getReceipt(userId: string, id: string) {
    const row = await this.prisma.lipa_payments.findFirst({
      where: { id, user_id: userId },
    });
    if (!row) throw new NotFoundException('Payment not found');
    return this.receipt(row);
  }

  async recipients(userId: string) {
    const rows = await this.prisma.lipa_recipients.findMany({
      where: { user_id: userId },
      orderBy: { last_used_at: 'desc' },
      take: 50,
    });
    const shape = (r: any) => ({
      id: r.id,
      kind: r.kind,
      destination: r.destination,
      account_reference: r.account_reference || null,
      name: r.name,
      nickname: r.nickname,
      saved: r.saved,
      last_used_at: r.last_used_at,
    });
    return {
      saved: rows.filter((r) => r.saved).map(shape),
      recent: rows.slice(0, 10).map(shape),
    };
  }

  async setSaved(
    userId: string,
    id: string,
    saved: boolean,
    nickname?: string,
  ) {
    const res = await this.prisma.lipa_recipients.updateMany({
      where: { id, user_id: userId },
      data: {
        saved,
        ...(nickname !== undefined
          ? { nickname: nickname.trim().slice(0, 60) || null }
          : {}),
      },
    });
    if (res.count !== 1) throw new NotFoundException('Recipient not found');
    return { ok: true };
  }

  async removeRecipient(userId: string, id: string) {
    const res = await this.prisma.lipa_recipients.deleteMany({
      where: { id, user_id: userId },
    });
    if (res.count !== 1) throw new NotFoundException('Recipient not found');
    return { ok: true };
  }

  /**
   * Settles payments whose webhook never arrived. Read-only on Paystack
   * (GET /transfer/verify/:reference). Runs even with the flag off so
   * in-flight holds are never stranded.
   */
  @Cron('*/5 * * * *')
  async reconcile() {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const cutoff = new Date(Date.now() - 10 * 60 * 1000);
      const stale = await this.prisma.lipa_payments.findMany({
        where: {
          status: { in: ['processing', 'unknown'] },
          created_at: { lt: cutoff },
        },
        orderBy: { created_at: 'asc' },
        take: 25,
      });
      for (const p of stale) {
        try {
          const t = await this.paystack.getTransferByReference(p.reference);
          const status = String(t?.status ?? '').toLowerCase();
          if (status === 'success')
            await this.finalize(p.reference, t?.transfer_code);
          else if (status === 'failed')
            await this.release(p.reference, 'Transfer failed', 'failed');
          else if (status === 'reversed')
            await this.release(p.reference, 'Transfer reversed', 'reversed');
        } catch (e: any) {
          this.logger.warn(
            `Lipa na FARM reconcile ${p.reference}: ${e?.message ?? e}`,
          );
        }
      }
      const stuck = await this.prisma.lipa_payments.count({
        where: { status: 'held', created_at: { lt: cutoff } },
      });
      if (stuck > 0) {
        this.logger.error(
          `Lipa na FARM: ${stuck} payment(s) held >10 min without a transfer; review manually`,
        );
      }
    } finally {
      this.reconciling = false;
    }
  }
}
