// src/withdraw/withdraw.service.ts
import {
  Injectable,
  BadGatewayException,
  BadRequestException,
  GoneException,
  Logger,
  Optional,
} from '@nestjs/common';
import { FeesService } from '../fees/fees.service';
import { feeFor } from '../fees/fee-defaults';
import { PrismaService } from '../database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { SecurityService } from '../security/security.service';
import { PaystackService } from '../paystack/paystack.service';
import { CreateWithdrawDto } from './dto/create-withdraw.dto';
import { v4 as uuidv4 } from 'uuid';
import { CacheService } from '../common/cache/cache.service';
import { assertResourceAccess } from '../common/utils/access-control.util';
import { NotificationsService } from '../notifications/notifications.service';
import { CurrencyConversionService } from '../currency/currency-conversion.service';
import { WebsocketGateway } from '../websocket/websocket.gateway';
import { PaystackTransferInitiationError } from '../paystack/paystack.service';
import { Cron } from '@nestjs/schedule';
import { NowpaymentsService } from '../nowpayments/nowpayments.service';
import { returnBusinessPayoutFundingInTx } from '../business-ops/business-wallet';

/**
 * NOWPayments crypto WITHDRAWALS are retired (replaced by on-chain ALGO, FARM
 * and USDC withdrawals on Algorand, see OnchainWithdrawService). New requests
 * get 410 Gone. Payouts already created at NOWPayments are still reconciled
 * (webhook, cron, admin verify) so no in-flight withdrawal is stranded.
 * NOWPayments DEPOSITS are unchanged.
 */
export const NOWPAYMENTS_WITHDRAWALS_RETIRED_MESSAGE =
  'Crypto withdrawals via NOWPayments have been retired. Withdraw ALGO, FARM or USDC on Algorand instead.';

export function nowpaymentsWithdrawalsRetired(): never {
  throw new GoneException({
    statusCode: 410,
    error: 'Gone',
    code: 'NOWPAYMENTS_WITHDRAWALS_RETIRED',
    message: NOWPAYMENTS_WITHDRAWALS_RETIRED_MESSAGE,
  });
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Per-user rolling 24h withdrawal limits. 0 disables a limit.
 * - maxCount: all methods combined.
 * - maxAmount (FARM): bank / mobile money only.
 * - cryptoMaxUsd (USD): per single NOWPayments crypto withdrawal.
 * - cryptoDailyMaxUsd (USD): NOWPayments crypto only, rolling 24h.
 * Crypto USD values use the live FARM/USD rate.
 */
export function withdrawalDailyLimits() {
  return {
    maxCount: envNumber('WITHDRAWAL_DAILY_MAX_COUNT', 5),
    maxAmount: envNumber('WITHDRAWAL_DAILY_MAX_AMOUNT', 1_000_000),
    cryptoMaxUsd: envNumber('CRYPTO_WITHDRAWAL_MAX_USD', 100_000),
    cryptoDailyMaxUsd: envNumber('CRYPTO_WITHDRAWAL_DAILY_MAX_USD', 1_000_000),
  };
}

@Injectable()
export class WithdrawService {
  private readonly logger = new Logger(WithdrawService.name);
  private reconcilingPaystackWithdrawals = false;
  private reconcilingNowpaymentsPayouts = false;

  constructor(
    private prisma: PrismaService,
    private authService: AuthService,
    private securityService: SecurityService,
    private paystack: PaystackService,
    private cache: CacheService,
    private notificationsService: NotificationsService,
    private readonly currencyConversionService: CurrencyConversionService,
    private readonly websocket: WebsocketGateway,
    private readonly nowpayments: NowpaymentsService,
    @Optional() private readonly fees?: FeesService,
  ) {}

  /**
   * @param opts.preAuthorized set only by trusted server code that has already
   *   authorised the request another way (a live business API key with the
   *   payout scope). It skips the PIN/biometric step and nothing else: the
   *   atomic balance lock, daily limits, address validation and automatic
   *   payout are identical.
   */
  async createWithdrawal(
    userId: string,
    dto: CreateWithdrawDto,
    opts: { preAuthorized?: string } = {},
  ) {
    const requestedMethod: string = dto.method;
    if (requestedMethod === 'CRYPTO') {
      nowpaymentsWithdrawalsRetired();
    }
    if (requestedMethod === 'ONCHAIN') {
      throw new BadRequestException(
        'On-chain withdrawals use POST /withdraw/onchain',
      );
    }

    // Support biometric-based authorization: verify device fingerprint server-side
    if (opts.preAuthorized) {
      this.logger.log(`Withdrawal pre-authorised by ${opts.preAuthorized}`);
    } else if (dto.biometric_auth) {
      const deviceFingerprint =
        dto.device_fingerprint || (dto as any).deviceFingerprint;
      if (!deviceFingerprint)
        throw new BadRequestException(
          'Device fingerprint required for biometric authorization',
        );
      const verified = await this.securityService.verifyDevice(
        userId,
        deviceFingerprint,
      );
      if (!verified || (verified as any).trusted !== true) {
        throw new BadRequestException('Biometric device verification failed');
      }
    } else {
      if (!dto.pin)
        throw new BadRequestException('Transaction PIN is required');
      await this.authService.verifyPin(userId, dto.pin);
    }

    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Invalid withdrawal amount');
    }

    const cryptoAddress =
      dto.cryptoAddress ??
      dto.walletAddress ??
      dto.walletaddress ??
      dto.wallet_address;
    const method = dto.method;

    const originalMethodMinima = {
      BANK_TRANSFER: 4999,
      MOBILE_MONEY: 1499,
    } as const;
    const effectiveMinimum =
      originalMethodMinima[method as keyof typeof originalMethodMinima];

    if (method === 'BANK_TRANSFER') {
      if (amount < effectiveMinimum) {
        throw new BadRequestException(
          `Minimum withdrawal amount for bank transfer is ${effectiveMinimum.toLocaleString()} FARM`,
        );
      }
      if (amount > 999999) {
        throw new BadRequestException(
          'Maximum withdrawal amount for bank transfer is 999,999 FARM',
        );
      }
    } else if (method === 'MOBILE_MONEY') {
      if (amount < effectiveMinimum) {
        throw new BadRequestException(
          `Minimum withdrawal amount for mobile money is ${effectiveMinimum.toLocaleString()} FARM`,
        );
      }
      if (amount > 249999) {
        throw new BadRequestException(
          'Maximum withdrawal amount for mobile money is 249,999 FARM',
        );
      }
    }

    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
    });
    if (!wallet) {
      throw new BadRequestException('Active wallet not found');
    }

    const availableBalance =
      Number(wallet.balance ?? 0) - Number(wallet.locked_balance ?? 0);
    if (availableBalance < amount) {
      throw new BadRequestException('Insufficient balance for this withdrawal');
    }

    if (dto.method === 'MOBILE_MONEY') {
      if (!dto.phoneNumber) {
        throw new BadRequestException(
          'Phone number is required for mobile money withdrawals',
        );
      }
    } else if (dto.method === 'BANK_TRANSFER') {
      if (!dto.accountNumber || !dto.bankName) {
        throw new BadRequestException(
          'Account number and bank name are required for bank transfer withdrawals',
        );
      }
    } else {
      throw new BadRequestException(
        `Unsupported withdrawal method: ${dto.method}`,
      );
    }

    // Platform withdrawal fee from the fee schedule (default 1.5%, all methods)
    const fee = await feeFor(this.fees, 'withdrawal', amount, 8);
    const settlement = Number((amount - fee).toFixed(8));
    const reference = uuidv4();
    const normalizedNetworkValue = dto.network ?? '';
    const normalizedCryptoAsset = dto.cryptoAsset ?? '';

    let paystackConversionSnapshot: any = null;
    {
      const rate = await this.currencyConversionService.getCurrentRate();
      const farmKesRate = Number(rate.farm_kes_rate ?? 0);
      if (!Number.isFinite(farmKesRate) || farmKesRate <= 0) {
        throw new BadRequestException(
          'A valid FARM to KES exchange rate is unavailable',
        );
      }
      const settlementKes =
        Math.round((settlement * farmKesRate + Number.EPSILON) * 100) / 100;
      paystackConversionSnapshot = {
        farmAmount: amount,
        feeFarm: fee,
        settlementFarm: settlement,
        farmKesRate,
        amountKes:
          Math.round((amount * farmKesRate + Number.EPSILON) * 100) / 100,
        feeKes: Math.round((fee * farmKesRate + Number.EPSILON) * 100) / 100,
        settlementKes,
        conversionTimestamp: new Date().toISOString(),
      };
    }

    const withdrawal = await this.prisma.$transaction(async (tx) => {
      await this.lockFundsInTx(tx, wallet.id, userId, amount);

      const created = await tx.withdrawal.create({
        data: {
          userId,
          amount,
          fee,
          settlement,
          total: amount,
          currency: 'FARM',
          method: dto.method,
          accountName: dto.accountName,
          accountNumber: dto.accountNumber,
          bankName: dto.bankName,
          phoneNumber: dto.phoneNumber,
          cryptoAddress,
          cryptoAsset: normalizedCryptoAsset,
          network: normalizedNetworkValue,
          reference,
          status: 'PENDING',
        },
      });

      await tx.transactions.create({
        data: {
          transaction_reference: reference,
          sender_wallet_id: wallet.id,
          transaction_type: 'withdrawal',
          status: 'pending',
          amount,
          fee,
          net_amount: settlement,
          currency: 'FARM',
          description: 'Withdrawal',
          metadata: {
            method: dto.method,
            provider: 'paystack',
            user_id: userId,
            reference,
            cryptoAsset: normalizedCryptoAsset,
            network: normalizedNetworkValue,
            paystack_conversion_snapshot: paystackConversionSnapshot,
          },
        },
      });

      return created;
    });

    setImmediate(() => {
      void this.processWithdrawal(reference).catch((error) =>
        this.logger.error(error?.message ?? error),
      );
    });

    await this.cache.cacheInvalidatePattern(`wallet:${userId}:balance`);
    await this.cache.cacheInvalidatePattern(`dashboard:${userId}`);
    await this.cache.cacheInvalidatePattern(`transactions:${userId}:*`);
    this.websocket.emitBalanceUpdate(userId, availableBalance - amount);

    return { success: true, reference, withdrawal };
  }

  /** Retired: NOWPayments crypto withdrawal quotes and creation return 410. */
  getNowpaymentsCryptoCurrencies(): never {
    return nowpaymentsWithdrawalsRetired();
  }

  getNowpaymentsCryptoMinimum(): never {
    return nowpaymentsWithdrawalsRetired();
  }

  getCryptoCoinLimit(_currency: string): never {
    return nowpaymentsWithdrawalsRetired();
  }

  createNowpaymentsCryptoWithdrawal(
    _userId: string,
    _dto: CreateWithdrawDto,
    _opts: { preAuthorized?: string } = {},
  ): never {
    return nowpaymentsWithdrawalsRetired();
  }

  async getPendingNowpaymentsCryptoWithdrawals() {
    const transactions = await this.prisma.transactions.findMany({
      where: {
        transaction_type: 'withdrawal',
        status: { in: ['pending', 'processing'] },
      },
      select: {
        transaction_reference: true,
        amount: true,
        metadata: true,
        status: true,
        created_at: true,
      },
      orderBy: { created_at: 'asc' },
      take: 100,
    });
    const pending = transactions.filter((transaction) => {
      const metadata =
        (transaction.metadata as Record<string, unknown> | null) ?? {};
      const rawPayoutStatus = metadata.nowpayments_payout_status;
      const payoutStatus = (
        typeof rawPayoutStatus === 'string' ? rawPayoutStatus : ''
      ).toLowerCase();
      return (
        metadata.provider === 'nowpayments' &&
        ['pending', 'processing'].includes(
          String(transaction.status).toLowerCase(),
        ) &&
        ['pending', 'approved'].includes(
          String(metadata.payout_approval_status),
        ) &&
        (!metadata.nowpayments_payout_id ||
          ['creating', 'unknown'].includes(payoutStatus) ||
          metadata.payout_approval_status === 'pending')
      );
    });
    return Promise.all(
      pending.map(async (transaction) => ({
        ...transaction,
        withdrawal: await this.prisma.withdrawal.findUnique({
          where: { reference: transaction.transaction_reference },
        }),
      })),
    );
  }

  /** Admin-triggered retry/reconcile. Never re-submits a payout whose outcome is unknown. */
  async approveNowpaymentsCryptoWithdrawal(reference: string, adminId: string) {
    return this.submitNowpaymentsPayout(reference, adminId);
  }

  async submitNowpaymentsPayout(reference: string, adminId: string) {
    const withdrawal = await this.prisma.withdrawal.findUnique({
      where: { reference },
    });
    const transaction = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    const metadata =
      (transaction?.metadata as Record<string, any> | null) ?? {};
    if (
      !withdrawal ||
      !transaction ||
      metadata.provider !== 'nowpayments' ||
      withdrawal.method !== 'CRYPTO'
    ) {
      throw new BadRequestException('NOWPayments withdrawal was not found');
    }
    if (metadata.nowpayments_payout_id) {
      return {
        success: true,
        payout_id: metadata.nowpayments_payout_id,
        status: metadata.nowpayments_payout_status,
        requires_provider_verification:
          metadata.nowpayments_payout_status === 'creating',
      };
    }
    const retryUnknownPayout =
      withdrawal.status === 'PROCESSING' &&
      metadata.payout_approval_status === 'approved' &&
      ['creating', 'unknown'].includes(
        String(metadata.nowpayments_payout_status ?? '').toLowerCase(),
      );
    if (
      !retryUnknownPayout &&
      (withdrawal.status !== 'PENDING' ||
        metadata.payout_approval_status !== 'pending')
    ) {
      throw new BadRequestException(
        'This crypto withdrawal is no longer awaiting approval',
      );
    }

    if (retryUnknownPayout) {
      // Outcome of an earlier submission is unknown: look it up by our
      // unique_external_id instead of creating a second payout.
      const found = await this.nowpayments.findPayoutByExternalId(reference);
      if (!found) {
        await this.prisma.transactions.update({
          where: { id: transaction.id },
          data: {
            metadata: {
              ...metadata,
              nowpayments_payout_lookup_at: new Date().toISOString(),
            },
          },
        });
        throw new BadRequestException(
          'No NOWPayments payout exists for this reference yet. It will not be re-submitted automatically; confirm in the NOWPayments dashboard, then reject the withdrawal to refund it.',
        );
      }
      return this.recordPayoutCreated(
        transaction.id,
        reference,
        found,
        adminId,
      );
    }

    const claimed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.withdrawal.updateMany({
        where: { reference, status: 'PENDING' },
        data: { status: 'PROCESSING' },
      });
      if (updated.count !== 1) return false;
      await tx.transactions.update({
        where: { id: transaction.id },
        data: {
          metadata: {
            ...metadata,
            payout_approval_status: 'approved',
            payout_approved_by: adminId,
            payout_approved_at: new Date().toISOString(),
            nowpayments_payout_status: 'creating',
          },
        },
      });
      return true;
    });
    if (!claimed) {
      throw new BadRequestException(
        'This crypto withdrawal was already approved',
      );
    }

    let payout: Record<string, any>;
    try {
      payout = await this.nowpayments.createPayout({
        address: String(metadata.nowpayments_address),
        currency: String(metadata.nowpayments_currency),
        amount: Number(metadata.nowpayments_payout_amount),
        reference,
      });
    } catch (error) {
      const current = await this.prisma.transactions.findUnique({
        where: { id: transaction.id },
        select: { metadata: true },
      });
      const currentMetadata =
        (current?.metadata as Record<string, any> | null) ?? metadata;
      await this.prisma.transactions.update({
        where: { id: transaction.id },
        data: {
          metadata: {
            ...currentMetadata,
            payout_approval_status: 'approved',
            nowpayments_payout_status: 'unknown',
            nowpayments_payout_creation_error:
              error instanceof Error ? error.message : 'Provider error',
            nowpayments_payout_last_attempt_at: new Date().toISOString(),
          },
        },
      });
      this.logger.error(
        `NOWPayments payout creation outcome is unknown for ${reference}; funds remain reserved`,
      );
      throw new BadGatewayException(
        'NOWPayments payout status is not yet known. Funds remain reserved; it will be looked up (never re-submitted) by the reconciler.',
      );
    }
    return this.recordPayoutCreated(transaction.id, reference, payout, adminId);
  }

  private async recordPayoutCreated(
    transactionId: string,
    reference: string,
    payout: Record<string, any>,
    adminId: string,
  ) {
    const payoutId = String(
      payout.id ??
        payout.batch_withdrawal_id ??
        payout.withdrawals?.[0]?.id ??
        '',
    );
    if (!payoutId) {
      throw new BadRequestException(
        'NOWPayments payout was submitted but did not return a payout ID; funds remain reserved for reconciliation',
      );
    }
    const payoutStatus = String(
      payout.status ?? payout.withdrawals?.[0]?.status ?? 'creating',
    ).toLowerCase();
    const current = await this.prisma.transactions.findUnique({
      where: { id: transactionId },
      select: { metadata: true },
    });
    const metadata = (current?.metadata as Record<string, any> | null) ?? {};
    await this.prisma.transactions.update({
      where: { id: transactionId },
      data: {
        metadata: {
          ...metadata,
          payout_approval_status: 'approved',
          payout_approved_by: metadata.payout_approved_by ?? adminId,
          nowpayments_payout_id: payoutId,
          nowpayments_payout_status: payoutStatus,
          nowpayments_payout_response: payout,
        },
      },
    });
    let status = payoutStatus;
    if (status === 'creating') {
      const code = this.nowpayments.generatePayoutVerificationCode();
      if (code) {
        try {
          const verified = await this.verifyNowpaymentsCryptoWithdrawal(
            reference,
            code,
            'system:auto',
          );
          status = verified.status;
        } catch (error) {
          this.logger.warn(
            `Automatic NOWPayments payout verification failed for ${reference}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
    return {
      success: true,
      payout_id: payoutId,
      status,
      requires_provider_verification: status === 'creating',
    };
  }

  async verifyNowpaymentsCryptoWithdrawal(
    reference: string,
    verificationCode: string,
    adminId: string,
  ) {
    const transaction = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    const metadata =
      (transaction?.metadata as Record<string, any> | null) ?? {};
    const payoutId = String(metadata.nowpayments_payout_id ?? '');
    if (
      !transaction ||
      metadata.provider !== 'nowpayments' ||
      metadata.payout_approval_status !== 'approved' ||
      !payoutId
    ) {
      throw new BadRequestException(
        'An approved NOWPayments payout is required before verification',
      );
    }
    const response = await this.nowpayments.verifyPayout(
      payoutId,
      verificationCode,
    );
    const status = String(
      response.status ?? response.withdrawals?.[0]?.status ?? 'creating',
    ).toLowerCase();
    await this.prisma.transactions.update({
      where: { id: transaction.id },
      data: {
        metadata: {
          ...metadata,
          nowpayments_payout_status: status,
          nowpayments_payout_verified_by: adminId,
          nowpayments_payout_verified_at: new Date().toISOString(),
          nowpayments_payout_verification_response: response,
        },
      },
    });
    return {
      success: true,
      payout_id: payoutId,
      status,
      requires_provider_verification: status === 'creating',
    };
  }

  async reconcileNowpaymentsPayoutWebhook(payload: Record<string, any>) {
    const payoutId = String(
      payload.id ??
        payload.payout_id ??
        payload.batch_withdrawal_id ??
        payload.withdrawal_id ??
        '',
    );
    if (!payoutId) {
      this.logger.warn(
        'NOWPayments payout webhook did not include a payout ID',
      );
      return false;
    }
    const transaction = await this.prisma.transactions.findFirst({
      where: {
        transaction_type: 'withdrawal',
        metadata: {
          path: ['nowpayments_payout_id'],
          equals: payoutId,
        },
      },
    });
    if (!transaction) {
      this.logger.warn(
        `NOWPayments payout webhook did not match payout ${payoutId}`,
      );
      return false;
    }
    const verified = await this.nowpayments.getPayout(payoutId);
    const status = String(
      verified.status ?? verified.withdrawals?.[0]?.status ?? '',
    ).toLowerCase();
    const metadata =
      (transaction.metadata as Record<string, unknown> | null) ?? {};
    await this.prisma.transactions.update({
      where: { id: transaction.id },
      data: {
        metadata: {
          ...metadata,
          nowpayments_payout_status: status || 'unknown',
          nowpayments_payout_last_checked_at: new Date().toISOString(),
          nowpayments_payout_response: verified,
        },
      },
    });
    if (['finished', 'success', 'completed'].includes(status)) {
      return this.markAsSuccess(transaction.transaction_reference);
    }
    if (['failed', 'rejected', 'cancelled', 'canceled'].includes(status)) {
      return this.rejectWithdrawal(
        transaction.transaction_reference,
        String(verified.failure_reason ?? 'NOWPayments payout failed'),
      );
    }
    return false;
  }

  async getUserWithdrawals(userId: string) {
    return this.prisma.withdrawal.findMany({
      where: { userId, status: { not: 'FAILED' } },
      orderBy: { createdAt: 'desc' },
    });
  }

  getProviderNetworks(_token?: string): never {
    return nowpaymentsWithdrawalsRetired();
  }

  async getWithdrawal(id: string, userId?: string) {
    const withdrawal = await this.prisma.withdrawal.findUnique({
      where: { id },
    });
    if (!withdrawal) {
      return null;
    }

    assertResourceAccess(withdrawal.userId, userId, 'withdrawal');
    return withdrawal;
  }

  async getWithdrawalStatus(reference: string, userId: string) {
    const withdrawal = await this.prisma.withdrawal.findFirst({
      where: { reference, userId },
    });
    if (!withdrawal) {
      return null;
    }

    const transaction = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    const metadata = (transaction?.metadata as any) ?? {};
    const statusResult: any = {
      reference,
      withdrawal_status: withdrawal.status,
      provider:
        metadata.provider ??
        (withdrawal.method === 'CRYPTO' ? 'legacy' : 'paystack'),
      method: withdrawal.method,
      amount: withdrawal.amount,
      currency: withdrawal.currency,
      rejection_reason: withdrawal.rejectionReason,
    };

    if (withdrawal.method === 'ONCHAIN') {
      // Settled only by OnchainWithdrawService from the chain, never by Paystack.
      statusResult.provider = 'algorand';
      statusResult.asset = withdrawal.cryptoAsset;
      statusResult.address = withdrawal.cryptoAddress;
      statusResult.tx_id = metadata.onchain_tx_id ?? null;
      statusResult.onchain_status = metadata.onchain_status ?? null;
      return statusResult;
    }

    if (withdrawal.method === 'CRYPTO' && metadata.provider === 'nowpayments') {
      statusResult.nowpayments_payout_id = metadata.nowpayments_payout_id;
      statusResult.nowpayments_payout_status =
        metadata.nowpayments_payout_status;
      statusResult.payout_approval_status = metadata.payout_approval_status;
      statusResult.estimated_crypto_amount = metadata.nowpayments_payout_amount;
      if (
        metadata.nowpayments_payout_id &&
        withdrawal.status.toUpperCase() === 'PROCESSING'
      ) {
        try {
          const verified = await this.nowpayments.getPayout(
            String(metadata.nowpayments_payout_id),
          );
          const providerStatus = String(
            verified.status ?? verified.withdrawals?.[0]?.status ?? '',
          ).toLowerCase();
          statusResult.nowpayments_payout_status =
            providerStatus || metadata.nowpayments_payout_status;
          const latestMetadata =
            (transaction?.metadata as Record<string, unknown> | null) ?? {};
          if (transaction) {
            await this.prisma.transactions.update({
              where: { id: transaction.id },
              data: {
                metadata: {
                  ...latestMetadata,
                  nowpayments_payout_status:
                    providerStatus || metadata.nowpayments_payout_status,
                  nowpayments_payout_last_checked_at: new Date().toISOString(),
                  nowpayments_payout_response: verified,
                },
              },
            });
          }
          if (['finished', 'success', 'completed'].includes(providerStatus)) {
            await this.markAsSuccess(reference);
          } else if (
            ['failed', 'rejected', 'cancelled', 'canceled'].includes(
              providerStatus,
            )
          ) {
            await this.rejectWithdrawal(
              reference,
              String(verified.failure_reason ?? 'NOWPayments payout failed'),
            );
          }
          const latestWithdrawal = await this.prisma.withdrawal.findFirst({
            where: { reference, userId },
          });
          if (latestWithdrawal) {
            statusResult.withdrawal_status = latestWithdrawal.status;
          }
        } catch (error) {
          statusResult.nowpayments_status_error =
            error instanceof Error
              ? error.message
              : 'Unable to verify NOWPayments payout status';
          this.logger.warn(
            `NOWPayments withdrawal status check failed for ${reference}: ${statusResult.nowpayments_status_error}`,
          );
        }
      }
    } else if (
      ['PENDING', 'PROCESSING'].includes(withdrawal.status.toUpperCase())
    ) {
      statusResult.paystack_transfer_code = metadata.paystack_transfer_code;
      statusResult.paystack_transfer_status = metadata.paystack_transfer_status;
      statusResult.paystack_failure_reason = metadata.paystack_failure_reason;
      try {
        const transferStatus =
          await this.paystack.getTransferByReference(reference);
        statusResult.paystack_transfer_details = transferStatus;
        statusResult.paystack_transfer_code =
          transferStatus.transfer_code ?? statusResult.paystack_transfer_code;
        statusResult.paystack_transfer_status =
          transferStatus.status ?? statusResult.paystack_transfer_status;
        const normalizedStatus = String(
          transferStatus.status ?? '',
        ).toLowerCase();
        if (normalizedStatus === 'success') {
          await this.markAsSuccess(reference);
        } else if (['failed', 'reversed'].includes(normalizedStatus)) {
          await this.rejectWithdrawal(
            reference,
            transferStatus.reason ||
              transferStatus.failure_message ||
              'Paystack transfer failed',
          );
        } else {
          const latestTransaction = await this.prisma.transactions.findUnique({
            where: { transaction_reference: reference },
          });
          if (latestTransaction) {
            const latestMetadata = (latestTransaction.metadata as any) ?? {};
            await this.prisma.transactions.update({
              where: { id: latestTransaction.id },
              data: {
                metadata: {
                  ...latestMetadata,
                  provider: 'paystack',
                  paystack_transfer_code:
                    transferStatus.transfer_code ??
                    latestMetadata.paystack_transfer_code,
                  paystack_transfer_status: transferStatus.status ?? 'pending',
                  paystack_transfer_requires_otp: normalizedStatus === 'otp',
                  paystack_transfer_last_checked_at: new Date().toISOString(),
                },
              },
            });
          }
          if (normalizedStatus === 'otp') {
            this.logger.warn(
              `Paystack transfer ${reference} requires OTP confirmation; disable transfer OTP in Paystack to enable automatic payouts.`,
            );
          }
        }

        const latestWithdrawal = await this.prisma.withdrawal.findFirst({
          where: { reference, userId },
        });
        if (latestWithdrawal) {
          statusResult.withdrawal_status = latestWithdrawal.status;
        }
      } catch (e: any) {
        statusResult.paystack_transfer_status_error =
          e.message || 'Unable to query Paystack transfer status';
      }
    }

    return statusResult;
  }

  @Cron('* * * * *')
  async reconcilePendingPaystackWithdrawals() {
    if (this.reconcilingPaystackWithdrawals) return;
    this.reconcilingPaystackWithdrawals = true;

    try {
      const cutoff = new Date(Date.now() - 60_000);
      const pending = await this.prisma.withdrawal.findMany({
        where: {
          status: 'PROCESSING',
          method: { in: ['MOBILE_MONEY', 'BANK_TRANSFER'] },
          updatedAt: { lt: cutoff },
        },
        select: { reference: true, userId: true },
        orderBy: { updatedAt: 'asc' },
        take: 50,
      });

      for (const withdrawal of pending) {
        try {
          const status = await this.getWithdrawalStatus(
            withdrawal.reference,
            withdrawal.userId,
          );
          if (status?.withdrawal_status === 'PROCESSING') {
            await this.prisma.withdrawal.updateMany({
              where: {
                reference: withdrawal.reference,
                status: 'PROCESSING',
              },
              data: { updatedAt: new Date() },
            });
          }
        } catch (error) {
          this.logger.error(
            `Paystack withdrawal reconciliation failed for ${withdrawal.reference}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Could not load pending Paystack withdrawals for reconciliation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.reconcilingPaystackWithdrawals = false;
    }
  }

  /** Re-checks NOWPayments payouts so a missed IPN can never strand funds. */
  @Cron('*/5 * * * *')
  async reconcileNowpaymentsPayouts() {
    if (this.reconcilingNowpaymentsPayouts) return;
    this.reconcilingNowpaymentsPayouts = true;
    try {
      const cutoff = new Date(Date.now() - 2 * 60_000);
      const candidates = await this.prisma.transactions.findMany({
        where: {
          transaction_type: 'withdrawal',
          status: { in: ['pending', 'processing'] },
          created_at: { lt: cutoff },
          metadata: { path: ['provider'], equals: 'nowpayments' },
        },
        select: { transaction_reference: true, metadata: true },
        orderBy: { created_at: 'asc' },
        take: 50,
      });
      for (const candidate of candidates) {
        const reference = candidate.transaction_reference;
        const metadata =
          (candidate.metadata as Record<string, any> | null) ?? {};
        try {
          if (metadata.nowpayments_payout_id) {
            await this.reconcileNowpaymentsPayoutWebhook({
              id: metadata.nowpayments_payout_id,
            });
          } else if (metadata.payout_approval_status === 'pending') {
            // Auto-submit never ran (e.g. restart): submit now. Claim is guarded.
            await this.submitNowpaymentsPayout(reference, 'system:reconciler');
          } else {
            const found =
              await this.nowpayments.findPayoutByExternalId(reference);
            if (found) {
              const tx = await this.prisma.transactions.findUnique({
                where: { transaction_reference: reference },
                select: { id: true },
              });
              if (tx) {
                await this.recordPayoutCreated(
                  tx.id,
                  reference,
                  found,
                  'system:reconciler',
                );
              }
            }
          }
        } catch (error) {
          this.logger.warn(
            `NOWPayments payout reconciliation failed for ${reference}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Could not load NOWPayments payouts for reconciliation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.reconcilingNowpaymentsPayouts = false;
    }
  }

  /** Legacy IvoryPay withdrawals still holding locked funds (read-only). */
  async listStuckLegacyWithdrawals() {
    const rows = await this.prisma.withdrawal.findMany({
      where: { method: 'CRYPTO', status: { in: ['PENDING', 'PROCESSING'] } },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const result: any[] = [];
    for (const row of rows) {
      const tx = await this.prisma.transactions.findUnique({
        where: { transaction_reference: row.reference },
        select: { metadata: true },
      });
      const provider = (tx?.metadata as any)?.provider;
      if (provider !== 'nowpayments')
        result.push({ ...row, provider: provider ?? 'ivorypay' });
    }
    return result;
  }

  /** Refunds (unlocks) and closes one stuck legacy IvoryPay withdrawal. SUPER_ADMIN only. */
  async refundLegacyWithdrawal(
    idOrReference: string,
    adminId: string,
    reason?: string,
  ) {
    const withdrawal = await this.prisma.withdrawal.findFirst({
      where: { OR: [{ id: idOrReference }, { reference: idOrReference }] },
    });
    if (!withdrawal || withdrawal.method !== 'CRYPTO') {
      throw new BadRequestException('Legacy crypto withdrawal not found');
    }
    const tx = await this.prisma.transactions.findUnique({
      where: { transaction_reference: withdrawal.reference },
      select: { metadata: true },
    });
    if ((tx?.metadata as any)?.provider === 'nowpayments') {
      throw new BadRequestException(
        'Only legacy (IvoryPay) withdrawals can be closed here',
      );
    }
    if (!['PENDING', 'PROCESSING'].includes(withdrawal.status)) {
      throw new BadRequestException('This withdrawal is already closed');
    }
    this.logger.warn(
      `Legacy withdrawal ${withdrawal.reference} refunded and closed by ${adminId}`,
    );
    return this.rejectWithdrawal(
      withdrawal.reference,
      reason ?? 'IvoryPay retired: legacy withdrawal refunded and closed',
    );
  }

  private async processWithdrawal(reference: string) {
    const withdrawal = await this.prisma.withdrawal.findUnique({
      where: { reference },
      include: {
        user: {
          select: {
            first_name: true,
            last_name: true,
          },
        },
      },
    });
    if (!withdrawal || (withdrawal.status && withdrawal.status !== 'PENDING'))
      return;

    const claim = await this.prisma.withdrawal.updateMany({
      where: { reference, status: 'PENDING' },
      data: { status: 'PROCESSING' },
    });
    if (claim.count !== 1) return;

    try {
      let recipient: any;

      if (withdrawal.method === 'MOBILE_MONEY') {
        const phoneNumber = this.formatMpesaNumber(withdrawal.phoneNumber);
        recipient = await this.paystack.createTransferRecipient({
          type: 'mobile_money',
          name:
            withdrawal.accountName ||
            `${withdrawal.user?.first_name ?? ''} ${withdrawal.user?.last_name ?? ''}`.trim() ||
            'FARM User',
          account_number: phoneNumber,
          bank_code: 'MPESA',
          currency: 'KES',
        });
      } else if (withdrawal.method === 'BANK_TRANSFER') {
        const bankCode = await this.paystack.getBankCodeByName(
          withdrawal.bankName || '',
        );
        this.logger.log(
          `Resolved bank name='${withdrawal.bankName}' -> bank_code='${bankCode}'`,
        );
        recipient = await this.paystack.createTransferRecipient({
          type: 'kepss',
          name:
            withdrawal.accountName ||
            `${withdrawal.user?.first_name ?? ''} ${withdrawal.user?.last_name ?? ''}`.trim() ||
            'FARM User',
          account_number: withdrawal.accountNumber!,
          bank_code: bankCode,
          currency: 'KES',
        });
      } else {
        throw new BadRequestException(
          'Unsupported withdrawal method for transfer processing',
        );
      }

      if (recipient) {
        const transaction = await this.prisma.transactions.findUnique({
          where: { transaction_reference: reference },
        });
        const metadata = (transaction?.metadata as any) ?? {};
        const snapshot = metadata.paystack_conversion_snapshot;
        const farmKesRate = Number(snapshot?.farmKesRate ?? 0);
        const settlementKes = Number(
          snapshot?.settlementKes ??
            (farmKesRate > 0
              ? Math.round(
                  (Number(withdrawal.settlement) * farmKesRate +
                    Number.EPSILON) *
                    100,
                ) / 100
              : NaN),
        );
        const payoutAmount =
          Number.isFinite(settlementKes) && settlementKes > 0
            ? settlementKes
            : await this.currencyConversionService.farmToKes(
                Number(withdrawal.settlement),
              );
        if (!Number.isFinite(payoutAmount) || payoutAmount <= 0) {
          throw new BadRequestException('Invalid KES payout amount');
        }

        const transferResponse = await this.paystack.initiateTransfer({
          source: 'balance',
          amount: payoutAmount,
          recipient: recipient.recipient_code,
          reference,
          currency: 'KES',
          reason: `FARM withdrawal ${reference}`,
        });

        const transferData = transferResponse?.data ?? {};
        if (transaction) {
          const updatedMetadata = {
            ...metadata,
            paystack_transfer_code:
              transferData.transfer_code ||
              transferData.id ||
              metadata.paystack_transfer_code,
            paystack_transfer_status:
              transferData.status ||
              metadata.paystack_transfer_status ||
              'pending',
            paystack_transfer_requires_otp:
              String(transferData.status ?? '').toLowerCase() === 'otp',
            paystack_transfer_initiated_at: new Date().toISOString(),
          };
          await this.prisma.transactions.update({
            where: { id: transaction.id },
            data: { metadata: updatedMetadata },
          });
          if (String(transferData.status ?? '').toLowerCase() === 'otp') {
            this.logger.warn(
              `Paystack transfer ${reference} requires OTP confirmation; disable transfer OTP in Paystack to enable automatic payouts.`,
            );
          }
        }
      }
      // Do NOT mark success here – wait for webhook or provider callback
    } catch (e: any) {
      if (
        e instanceof PaystackTransferInitiationError &&
        e.outcome === 'unknown'
      ) {
        const transaction = await this.prisma.transactions.findUnique({
          where: { transaction_reference: reference },
        });
        if (transaction) {
          const metadata = (transaction.metadata as any) ?? {};
          await this.prisma.transactions.update({
            where: { id: transaction.id },
            data: {
              metadata: {
                ...metadata,
                paystack_transfer_status: 'unknown',
                paystack_transfer_outcome_unknown_reason: e.message,
              },
            },
          });
        }
        return;
      }
      await this.rejectWithdrawal(
        reference,
        e.message || 'Withdrawal transfer failed',
      );
    }
  }

  // Called from webhook
  /**
   * @param opts.onchainConfirmed required for ONCHAIN withdrawals: only
   *   OnchainWithdrawService sets it, after the payout txn confirmed on chain.
   *   A Paystack webhook or an admin approve can never complete one.
   */
  async markAsSuccess(
    reference: string,
    opts: { onchainConfirmed?: boolean } = {},
  ) {
    const withdrawal = await this.prisma.withdrawal.findUnique({
      where: { reference },
    });
    if (!withdrawal) return false;
    if (withdrawal.status === 'COMPLETED') return true;
    if (withdrawal.status === 'FAILED') return false;
    if (withdrawal.method === 'ONCHAIN' && opts.onchainConfirmed !== true) {
      this.logger.warn(
        `Refused to complete on-chain withdrawal ${reference} without chain confirmation`,
      );
      return false;
    }

    const transaction = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    const wallet = await this.prisma.wallets.findFirst({
      where: {
        user_id: withdrawal.userId,
        is_active: true,
        wallet_type: 'user',
      },
    });
    if (!wallet) return false;

    const amount = Number(withdrawal.amount ?? 0);
    const previousBalance = Number(wallet.balance ?? 0);
    const previousLocked = Number(wallet.locked_balance ?? 0);
    const unlockAmount = Math.min(previousLocked, amount);

    const finalized = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.withdrawal.updateMany({
        where: { reference, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status: 'COMPLETED' },
      });
      if (claim.count !== 1) return false;

      // Guarded debit: never takes balance or locked_balance below zero.
      const debited = await tx.$executeRaw`
        UPDATE wallets
           SET balance = COALESCE(balance, 0) - ${amount}::numeric,
               locked_balance = GREATEST(COALESCE(locked_balance, 0) - ${amount}::numeric, 0)
         WHERE id = ${wallet.id}::uuid
           AND COALESCE(balance, 0) >= ${amount}::numeric`;
      if (debited !== 1) {
        throw new BadRequestException(
          `Wallet balance is insufficient to finalize withdrawal ${reference}`,
        );
      }

      if (transaction) {
        const existingMetadata =
          (transaction.metadata as Record<string, any> | null) ?? {};
        const provider = existingMetadata.provider;
        await tx.transactions.update({
          where: { id: transaction.id },
          data: {
            status: 'completed',
            processed_at: new Date(),
            description: 'Successful withdrawal',
            metadata:
              withdrawal.method === 'ONCHAIN'
                ? { ...existingMetadata, onchain_status: 'confirmed' }
                : withdrawal.method === 'CRYPTO'
                  ? provider === 'nowpayments'
                    ? {
                        ...existingMetadata,
                        nowpayments_payout_status: 'finished',
                      }
                    : { ...existingMetadata, legacy_status: 'success' }
                  : {
                      ...existingMetadata,
                      provider: 'paystack',
                      paystack_transfer_status: 'success',
                    },
          },
        });

        await tx.ledger_entries.create({
          data: {
            transaction_id: transaction.id,
            wallet_id: wallet.id,
            entry_type: 'debit',
            amount,
            balance_before: previousBalance,
            balance_after: previousBalance - amount,
            description: `Withdrawal completed — ref: ${reference}`,
          },
        });
      }

      await this.creditPlatformFeeInTx(
        tx,
        Number(withdrawal.fee ?? 0),
        reference,
        transaction?.id,
      );
      return true;
    });
    if (!finalized) return false;

    await Promise.all([
      this.cache.cacheInvalidatePattern(`wallet:${withdrawal.userId}:balance`),
      this.cache.cacheInvalidatePattern(`dashboard:${withdrawal.userId}`),
      this.cache.cacheInvalidatePattern(`transactions:${withdrawal.userId}:*`),
      this.cache.cacheDelete('admin:dashboard:stats'),
      this.cache.cacheDelete('admin:analytics'),
      this.cache.cacheDelete('admin:superadmin-dashboard'),
    ]);
    this.websocket.emitBalanceUpdate(
      withdrawal.userId,
      previousBalance - amount - (previousLocked - unlockAmount),
    );

    await this.notificationsService.sendNotification(withdrawal.userId, {
      type: 'withdrawal_completed',
      title: 'Withdrawal completed',
      body: `Your withdrawal of ${Number(withdrawal.amount ?? 0)} FARM has been processed successfully.`,
      entityId: withdrawal.id,
      metadata: {
        reference,
        amount: Number(withdrawal.amount ?? 0),
        currency: withdrawal.currency || 'FARM',
      },
    });

    return true;
  }

  async creditPlatformFeeInTx(
    tx: any,
    platformFee: number,
    referenceOrDescription: string,
    transactionId?: string,
  ) {
    if (platformFee <= 0) return;

    const description = transactionId
      ? `Platform withdrawal fee credited — ref: ${referenceOrDescription}`
      : referenceOrDescription;

    const superadminUser = await tx.users.findFirst({
      where: { role: 'super_admin', is_deleted: false },
      include: { wallets: { where: { is_active: true }, take: 1 } },
    });
    const superWallet = superadminUser?.wallets?.[0];
    if (!superWallet) {
      throw new BadRequestException('Superadmin wallet not found');
    }

    const previousBalance = Number(superWallet.balance ?? 0);
    await tx.wallets.update({
      where: { id: superWallet.id },
      data: { balance: { increment: platformFee } },
    });
    await tx.ledger_entries.create({
      data: {
        transaction_id: transactionId ?? null,
        wallet_id: superWallet.id,
        entry_type: 'credit',
        amount: platformFee,
        balance_before: previousBalance,
        balance_after: previousBalance + platformFee,
        description,
      },
    });
  }

  async reconcileCompletedPlatformFees() {
    await this.prisma.$transaction(async (tx) => {
      const superadminUser = await tx.users.findFirst({
        where: { role: 'super_admin', is_deleted: false },
        include: { wallets: { where: { is_active: true }, take: 1 } },
      });
      const superWallet = superadminUser?.wallets?.[0];
      if (!superWallet) return;
      let currentBalance = Number(superWallet.balance ?? 0);

      const completedWithdrawals = await tx.transactions.findMany({
        where: {
          transaction_type: 'withdrawal',
          status: 'completed',
          fee: { gt: 0 },
          metadata: { path: ['provider'], equals: 'paystack' },
        },
        select: {
          id: true,
          transaction_reference: true,
          fee: true,
        },
      });

      for (const transaction of completedWithdrawals) {
        const fee = Number(transaction.fee ?? 0);
        if (!Number.isFinite(fee) || fee <= 0) continue;

        const existingEntry = await tx.ledger_entries.findFirst({
          where: {
            transaction_id: transaction.id,
            wallet_id: superWallet.id,
            entry_type: 'credit',
          },
        });
        if (existingEntry) continue;

        const previousBalance = currentBalance;
        await tx.wallets.update({
          where: { id: superWallet.id },
          data: { balance: { increment: fee } },
        });
        await tx.ledger_entries.create({
          data: {
            transaction_id: transaction.id,
            wallet_id: superWallet.id,
            entry_type: 'credit',
            amount: fee,
            balance_before: previousBalance,
            balance_after: previousBalance + fee,
            description: `Platform withdrawal fee credited — ref: ${transaction.transaction_reference}`,
          },
        });
        currentBalance = previousBalance + fee;
      }
    });
  }

  /**
   * @param opts.onchainSafe required for ONCHAIN withdrawals: only
   *   OnchainWithdrawService sets it, once it has proven the payout txn was
   *   never broadcast or expired unconfirmed (so releasing the hold is safe).
   */
  async rejectWithdrawal(
    reference: string,
    reason: string,
    opts: { onchainSafe?: boolean } = {},
  ) {
    const withdrawal = await this.prisma.withdrawal.findUnique({
      where: { reference },
    });
    if (!withdrawal) return false;
    if (withdrawal.status === 'FAILED') return true;
    if (withdrawal.status === 'COMPLETED') return false;
    if (withdrawal.method === 'ONCHAIN' && opts.onchainSafe !== true) {
      this.logger.warn(
        `Refused to refund on-chain withdrawal ${reference} outside the on-chain queue`,
      );
      return false;
    }

    const transaction = await this.prisma.transactions.findUnique({
      where: { transaction_reference: reference },
    });
    const wallet = await this.prisma.wallets.findFirst({
      where: {
        user_id: withdrawal.userId,
        is_active: true,
        wallet_type: 'user',
      },
    });
    if (!wallet) return false;

    const amount = Number(withdrawal.amount ?? 0);
    const previousLocked = Number(wallet.locked_balance ?? 0);
    const unlockAmount = Math.min(previousLocked, amount);

    let returnedToBusiness = false;
    const rejected = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.withdrawal.updateMany({
        where: { reference, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status: 'FAILED', rejectionReason: reason },
      });
      if (claim.count !== 1) return false;

      await tx.$executeRaw`
        UPDATE wallets
           SET locked_balance = GREATEST(COALESCE(locked_balance, 0) - ${amount}::numeric, 0)
         WHERE id = ${wallet.id}::uuid`;

      if (transaction) {
        const metadata = (transaction.metadata as any) ?? {};
        const failureMetadata =
          withdrawal.method === 'ONCHAIN'
            ? {
                ...metadata,
                onchain_status: 'failed',
                onchain_failure_reason: reason,
              }
            : withdrawal.method === 'CRYPTO' &&
                metadata.provider === 'nowpayments'
              ? {
                  ...metadata,
                  nowpayments_failure_reason: reason,
                  nowpayments_payout_status: 'failed',
                }
              : withdrawal.method === 'CRYPTO'
                ? {
                    ...metadata,
                    legacy_failure_reason: reason,
                    legacy_status: 'failed',
                  }
                : {
                    ...metadata,
                    provider: 'paystack',
                    paystack_failure_reason: reason,
                    paystack_transfer_status: 'failed',
                  };
        await tx.transactions.update({
          where: { id: transaction.id },
          data: {
            status: 'failed',
            processed_at: new Date(),
            metadata: failureMetadata,
          },
        });
      }
      // A failed business payout goes back to the business wallet, not the
      // owner's personal wallet (ONCHAIN payouts do this in their own queue).
      if (withdrawal.method !== 'ONCHAIN') {
        returnedToBusiness = await returnBusinessPayoutFundingInTx(
          tx,
          reference,
          reason,
        );
      }
      return true;
    });
    if (!rejected) return false;
    if (returnedToBusiness)
      this.logger.log(
        `Business payout ${reference} failed; funding returned to the business wallet`,
      );

    await Promise.all([
      this.cache.cacheInvalidatePattern(`wallet:${withdrawal.userId}:balance`),
      this.cache.cacheInvalidatePattern(`dashboard:${withdrawal.userId}`),
      this.cache.cacheInvalidatePattern(`transactions:${withdrawal.userId}:*`),
      this.cache.cacheDelete('admin:dashboard:stats'),
      this.cache.cacheDelete('admin:analytics'),
      this.cache.cacheDelete('admin:superadmin-dashboard'),
    ]);
    this.websocket.emitBalanceUpdate(
      withdrawal.userId,
      Number(wallet.balance ?? 0) - (previousLocked - unlockAmount),
    );

    await this.notificationsService.sendNotification(withdrawal.userId, {
      type: 'transaction',
      title: 'Withdrawal failed',
      body: reason
        ? `Your withdrawal could not be completed: ${reason}`
        : 'Your withdrawal could not be completed.',
      entityId: withdrawal.id,
      metadata: { reference, reason },
    });

    return true;
  }

  async getPaystackDestinations(type?: string) {
    return this.paystack.getBanks('KES', type);
  }

  async adminApproveWithdrawal(idOrReference: string) {
    const withdrawal = await this.prisma.withdrawal.findFirst({
      where: { OR: [{ id: idOrReference }, { reference: idOrReference }] },
    });
    if (!withdrawal) throw new BadRequestException('Withdrawal not found');
    if (withdrawal.status === 'COMPLETED') return true;
    if (withdrawal.status === 'FAILED') {
      throw new BadRequestException('A rejected withdrawal cannot be approved');
    }
    if (withdrawal.method === 'ONCHAIN') {
      throw new BadRequestException(
        'On-chain withdrawals complete only when the chain confirms them. Use the on-chain withdrawal queue.',
      );
    }
    return this.markAsSuccess(withdrawal.reference);
  }

  async adminRejectWithdrawal(idOrReference: string, reason: string) {
    const withdrawal = await this.prisma.withdrawal.findFirst({
      where: { OR: [{ id: idOrReference }, { reference: idOrReference }] },
    });
    if (!withdrawal) throw new BadRequestException('Withdrawal not found');
    if (withdrawal.method === 'ONCHAIN') {
      throw new BadRequestException(
        'Cancel on-chain withdrawals from the on-chain withdrawal queue (it checks the chain first).',
      );
    }
    return this.rejectWithdrawal(withdrawal.reference, reason);
  }

  /**
   * Atomically reserves `amount` on the wallet inside `tx`. The availability
   * check and the increment are one UPDATE, so concurrent requests cannot
   * over-reserve. The row lock it takes also serialises the daily-limit check.
   */
  async lockFundsInTx(
    tx: any,
    walletId: string,
    userId: string,
    amount: number,
    opts: { cryptoFarmUsdRate?: number; onchain?: boolean } = {},
  ) {
    const locked = await tx.$executeRaw`
      UPDATE wallets
         SET locked_balance = COALESCE(locked_balance, 0) + ${amount}::numeric
       WHERE id = ${walletId}::uuid
         AND COALESCE(is_frozen, false) = false
         AND COALESCE(balance, 0) - COALESCE(locked_balance, 0) >= ${amount}::numeric`;
    if (locked !== 1) {
      throw new BadRequestException('Insufficient balance for this withdrawal');
    }
    const isCrypto = opts.cryptoFarmUsdRate !== undefined;
    const { maxCount, maxAmount, cryptoMaxUsd, cryptoDailyMaxUsd } =
      withdrawalDailyLimits();
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const baseWhere = {
      userId,
      createdAt: { gte: since },
      status: { not: 'FAILED' },
    };
    if (maxCount > 0) {
      const all = await tx.withdrawal.aggregate({
        where: baseWhere,
        _count: { _all: true },
      });
      const count = Number(all?._count?._all ?? 0);
      if (count + 1 > maxCount) {
        throw new BadRequestException(
          `Daily withdrawal limit reached (${maxCount} withdrawals per 24 hours)`,
        );
      }
    }
    if (opts.onchain) {
      // On-chain limits (per withdrawal, per user, platform-wide) are enforced
      // by OnchainWithdrawService inside this same DB transaction.
      return;
    }
    if (isCrypto) {
      const rate = Number(opts.cryptoFarmUsdRate);
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new BadRequestException('Live FARM/USD rate unavailable');
      }
      if (cryptoMaxUsd > 0 && amount * rate > cryptoMaxUsd) {
        throw new BadRequestException(
          `Maximum crypto withdrawal is USD ${cryptoMaxUsd.toLocaleString()} per withdrawal`,
        );
      }
      if (cryptoDailyMaxUsd > 0) {
        const recent = await tx.withdrawal.aggregate({
          where: { ...baseWhere, method: 'CRYPTO' },
          _sum: { amount: true },
        });
        const totalFarm = Number(recent?._sum?.amount ?? 0) + amount;
        if (totalFarm * rate > cryptoDailyMaxUsd) {
          throw new BadRequestException(
            `Daily crypto withdrawal limit is USD ${cryptoDailyMaxUsd.toLocaleString()} per 24 hours`,
          );
        }
      }
    } else if (maxAmount > 0) {
      const recent = await tx.withdrawal.aggregate({
        where: { ...baseWhere, method: { notIn: ['CRYPTO', 'ONCHAIN'] } },
        _sum: { amount: true },
      });
      const total = Number(recent?._sum?.amount ?? 0);
      if (total + amount > maxAmount) {
        throw new BadRequestException(
          `Daily withdrawal amount limit is ${maxAmount.toLocaleString()} FARM per 24 hours`,
        );
      }
    }
  }

  private formatMpesaNumber(phone: string | null) {
    if (!phone) return phone || '';
    if (phone.startsWith('+254')) {
      return '0' + phone.substring(4);
    }
    return phone;
  }

  private resolveBankCode(bankName: string) {
    return bankName?.toUpperCase() ?? bankName;
  }
}
