import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../database/prisma.service';
import { WithdrawService } from '../withdraw/withdraw.service';
import { OnchainWithdrawService } from '../withdraw/onchain/onchain-withdraw.service';
import { BusinessWebhooksService } from '../business-ops/business-webhooks.service';
import { ApiPayoutDto } from './business-api.dto';
import {
  businessWalletEnabled,
  internalMove,
  returnBusinessPayoutFundingInTx,
  personalWalletOf,
  settlementWalletFor,
} from '../business-ops/business-wallet';

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_\-:.]{8,255}$/;

/**
 * Live payouts requested through the business API. They go through
 * WithdrawService.createWithdrawal exactly like an app withdrawal (atomic
 * balance lock, daily limits, address validation, automatic payout, no admin
 * step). The live API key with payouts:write replaces the PIN. Every request
 * needs an Idempotency-Key; repeats return the original result.
 */
@Injectable()
export class ApiPayoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly withdraw: WithdrawService,
    private readonly webhooks: BusinessWebhooksService,
    @Optional() private readonly onchain?: OnchainWithdrawService,
  ) {}

  static hash(dto: ApiPayoutDto) {
    const keys = Object.keys(dto).sort();
    return createHash('sha256')
      .update(JSON.stringify(keys.map((k) => [k, (dto as any)[k]])))
      .digest('hex');
  }

  /**
   * Dashboard payouts: same automatic pipeline, no admin step. Only roles
   * with payouts:create (Owner, Finance) and the actor's own PIN.
   */
  async createFromDashboard(
    access: { resolve: (u: string, p: 'payouts:create') => Promise<any> },
    verifyPin: (u: string, pin: string) => Promise<unknown>,
    userId: string,
    dto: ApiPayoutDto & { pin: string },
    idempotencyKey?: string,
  ) {
    const a = await access.resolve(userId, 'payouts:create');
    await verifyPin(userId, dto.pin);
    const { pin: _pin, ...rest } = dto;
    return this.create(
      {
        businessId: a.business.id,
        ownerUserId: a.business.owner_user_id,
        actorUserId: userId,
      },
      rest,
      idempotencyKey,
    );
  }

  /**
   * ONCHAIN business payout: ALGO, FARM or USDC on Algorand. Same rules as an
   * app on-chain withdrawal (hold, limits, opt-in check, exactly-once send).
   * The payout record id is the idempotency key, so a retried request with
   * the same Idempotency-Key can never create a second on-chain payout.
   */
  private async createOnchain(
    ctx: { businessId: string; ownerUserId: string; actorUserId?: string },
    dto: ApiPayoutDto,
    recordId: string,
    preAuthorized: string,
    funded: { bizId: string; personalId: string } | null,
  ) {
    if (!this.onchain)
      throw new BadRequestException('On-chain payouts are not available');
    const r = await this.onchain.create(
      ctx.ownerUserId,
      {
        asset: dto.crypto_currency ?? '',
        amount: Number(dto.amount),
        address: dto.crypto_address ?? '',
        idempotency_key: `biz:${recordId}`,
      },
      {
        preAuthorized,
        businessId: ctx.businessId,
        businessWalletId: funded?.bizId,
        actorUserId: ctx.actorUserId,
      },
    );
    return {
      reference: r.reference,
      status: r.status === 'queued' ? 'PROCESSING' : r.status.toUpperCase(),
      withdrawal: {
        id: r.reference,
        amount: r.amount_farm,
        fee: r.fee_farm,
        settlement: r.settlement_farm,
      },
      onchain: {
        asset: r.asset,
        asset_amount: r.asset_amount,
        to_address: r.to_address,
        tx_id: r.tx_id,
        explorer_url: r.explorer_url,
      },
    };
  }

  async create(
    ctx: {
      businessId: string;
      ownerUserId: string;
      keyId?: string;
      actorUserId?: string;
    },
    dto: ApiPayoutDto,
    idempotencyKey?: string,
  ) {
    if (!ctx.keyId && !ctx.actorUserId)
      throw new ForbiddenException('Payout is not authorised');
    if (!idempotencyKey || !IDEMPOTENCY_KEY_RE.test(idempotencyKey))
      throw new BadRequestException(
        'An Idempotency-Key header (8-255 letters, digits, - _ : .) is required for live payouts',
      );
    const biz = await this.prisma.businesses.findUnique({
      where: { id: ctx.businessId },
      select: {
        status: true,
        merchant_id: true,
        merchant: { select: { status: true } },
      },
    });
    if (biz?.status !== 'approved' || biz.merchant?.status !== 'approved')
      throw new ForbiddenException(
        'Live payouts need an approved business and merchant account',
      );

    const requestHash = ApiPayoutsService.hash(dto);
    const where = {
      business_id_idempotency_key: {
        business_id: ctx.businessId,
        idempotency_key: idempotencyKey,
      },
    };
    // Claim the idempotency key atomically (unique index).
    let record: any;
    try {
      record = await this.prisma.business_api_payouts.create({
        data: {
          business_id: ctx.businessId,
          api_key_id: ctx.keyId ?? null,
          source: ctx.keyId ? 'api' : 'dashboard',
          actor_user_id: ctx.actorUserId ?? null,
          idempotency_key: idempotencyKey,
          request_hash: requestHash,
        },
      });
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e;
      const existing = await this.prisma.business_api_payouts.findUnique({
        where,
      });
      if (!existing) throw new ConflictException('Try again');
      if (existing.request_hash !== requestHash)
        throw new ConflictException(
          'This Idempotency-Key was used with a different request',
        );
      if (existing.status === 'submitted')
        return { ...(existing.response as any), idempotent_replay: true };
      if (existing.status === 'processing')
        throw new ConflictException(
          'A payout with this Idempotency-Key is still being processed',
        );
      // failed before any money moved: allow a retry, but only one at a time
      const retry = await this.prisma.business_api_payouts.updateMany({
        where: { id: existing.id, status: 'failed' },
        data: { status: 'processing', error: null },
      });
      if (!retry.count)
        throw new ConflictException(
          'A payout with this Idempotency-Key is still being processed',
        );
      record = existing;
    }

    // BUSINESS_WALLET_ENABLED: the payout is funded from the business wallet.
    // The withdrawal pipeline debits the owner's personal wallet, so first move
    // the amount business -> personal (free), and move it back if the
    // withdrawal is rejected before any money leaves.
    let funded: { bizId: string; personalId: string } | null = null;
    if (businessWalletEnabled()) {
      const biz = await settlementWalletFor(this.prisma, {
        businessId: ctx.businessId,
      });
      const me = await personalWalletOf(this.prisma, ctx.ownerUserId);
      if (biz?.wallet_type === 'merchant' && me) {
        try {
          await internalMove(this.prisma, {
            fromId: biz.id,
            toId: me.id,
            amount: Number(dto.amount),
            kind: 'business_payout_funding',
            description: 'Business payout funding',
            metadata: { business_id: ctx.businessId, payout_record: record.id },
          });
        } catch {
          await this.prisma.business_api_payouts.update({
            where: { id: record.id },
            data: { status: 'failed', error: 'Insufficient business balance' },
          });
          throw new BadRequestException('Insufficient business balance');
        }
        funded = { bizId: biz.id, personalId: me.id };
      }
    }

    let submitted = false;
    try {
      const preAuthorized = ctx.keyId
        ? `business_api_key:${ctx.keyId}`
        : `business_member_pin:${ctx.actorUserId}`;
      const res: any =
        dto.method === 'ONCHAIN'
          ? await this.createOnchain(ctx, dto, record.id, preAuthorized, funded)
          : await this.withdraw.createWithdrawal(
              ctx.ownerUserId,
              {
                amount: dto.amount,
                method: dto.method,
                accountName: dto.account_name,
                accountNumber: dto.account_number,
                bankName: dto.bank_name,
                phoneNumber: dto.phone_number,
                cryptoAddress: dto.crypto_address,
                cryptoAsset: dto.crypto_currency,
                network: dto.network,
                extra_id: dto.extra_id,
              },
              { preAuthorized },
            );
      const w = res?.withdrawal ?? {};
      const response = {
        data: {
          id: w.id ?? null,
          reference: res?.reference,
          amount: Number(w.amount ?? dto.amount),
          fee: Number(w.fee ?? 0),
          settlement: Number(w.settlement ?? 0),
          method: dto.method,
          status: res?.status ?? 'PROCESSING',
          ...(res?.onchain ? { onchain: res.onchain } : {}),
        },
        message: 'Payout submitted for automatic processing',
      };
      await this.prisma.business_api_payouts.update({
        where: { id: record.id },
        data: {
          status: 'submitted',
          withdrawal_reference: res?.reference ?? null,
          response,
        },
      });
      submitted = true;
      // The transfer can fail synchronously (e.g. Paystack refused it) before
      // the reference was saved above, so the failure hook could not see this
      // record. Re-check now and return the funding to the business wallet.
      if (funded && dto.method !== 'ONCHAIN' && res?.reference) {
        const w2 = await this.prisma.withdrawal.findUnique({
          where: { reference: res.reference },
          select: { status: true, rejectionReason: true },
        });
        if (w2?.status === 'FAILED') {
          const returned = await this.prisma.$transaction((tx: any) =>
            returnBusinessPayoutFundingInTx(
              tx,
              res.reference,
              w2.rejectionReason ?? 'Withdrawal failed',
            ),
          );
          if (returned) response.data.status = 'FAILED';
        }
      }
      await this.prisma.audit_logs
        .create({
          data: {
            user_id: ctx.actorUserId ?? ctx.ownerUserId,
            action: ctx.keyId
              ? 'business.api_payout'
              : 'business.dashboard_payout',
            entity_type: 'business',
            entity_id: ctx.businessId,
            new_values: {
              reference: res?.reference,
              amount: dto.amount,
              api_key_id: ctx.keyId ?? null,
              source: ctx.keyId ? 'api' : 'dashboard',
              actor_user_id: ctx.actorUserId ?? null,
            },
          } as any,
        })
        .catch(() => undefined);
      this.webhooks.emit(ctx.businessId, 'live', 'payout.requested', {
        reference: res?.reference,
        amount: dto.amount,
        method: dto.method,
        status: response.data.status,
      });
      return response;
    } catch (e: any) {
      // Once submitted, the withdrawal is live and owns the money; a later
      // failure returns it through the withdrawal failure hook.
      if (submitted) throw e;
      if (funded) {
        // Withdrawal rejected: return the funding to the business wallet.
        await internalMove(this.prisma, {
          fromId: funded.personalId,
          toId: funded.bizId,
          amount: Number(dto.amount),
          kind: 'business_payout_funding_reversal',
          description: 'Business payout not sent; returned',
          metadata: { business_id: ctx.businessId, payout_record: record.id },
        }).catch(() => undefined);
      }
      await this.prisma.business_api_payouts.update({
        where: { id: record.id },
        data: {
          status: 'failed',
          error: String(e?.message ?? e).slice(0, 500),
          // keep what was asked for so the payouts list can show it
          response: {
            data: {
              amount: dto.amount,
              method: dto.method,
              status: 'FAILED',
            },
          },
        },
      });
      throw e;
    }
  }
}
