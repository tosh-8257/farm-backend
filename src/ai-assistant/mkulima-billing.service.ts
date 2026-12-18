import { randomUUID } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CurrencyConversionService } from '../currency/currency-conversion.service';
import { ProviderUsage } from './ai-provider';

/** USD prices per 1M tokens for one chat model. */
export interface ModelPrice {
  input: number;
  cached_input?: number;
  output: number;
}

/** Price table from MKULIMA_PRICE_TABLE (JSON). */
export interface PriceTable {
  models: Record<string, ModelPrice>;
  stt: Record<string, { per_minute: number }>;
}

export interface UsageCost {
  cost_usd: number;
  source: 'provider' | 'db_pricing' | 'price_table';
}

export const CUSTOMER_BILLING_DESCRIPTION = 'Mkulima Usage Fees';
export const GROK_SERVICE_FEE_RATE = 0.2;
export const DEFAULT_RESERVATION_TTL_MS = 5 * 60 * 1000;

export const LOW_BALANCE_MESSAGE =
  'Your FARM balance is too low to use Mkulima right now. Top up your wallet to continue.';

export const formatCustomerBillingLabel = (amountFarm: number): string =>
  `${CUSTOMER_BILLING_DESCRIPTION} — KSh ${Number(amountFarm).toFixed(2)}`;

const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;
const asStr = (v: unknown, fallback = ''): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
    ? String(v)
    : fallback;

export interface CustomerBillingItem {
  id: string;
  receipt_number: string;
  description: string;
  display_label: string;
  amount_farm: number;
  currency: string;
  status: string;
  refund_status: string;
  refunded_amount_farm: number;
  conversation_id: string | null;
  created_at: Date;
}

export interface CustomerEstimate {
  description: string;
  estimated_max_charge_farm: number;
  available_balance_farm: number;
  currency: string;
  can_proceed: boolean;
  reason?: string;
}

export interface SpendingLimitsDto {
  per_operation_limit_farm?: number | null;
  daily_limit_farm?: number | null;
  monthly_limit_farm?: number | null;
}

export interface ReservationResult {
  duplicate: boolean;
  reservation: {
    id: string;
    user_id: string;
    wallet_id: string;
    idempotency_key: string;
    provider: string;
    model: string;
    reserved_farm: number;
    status: string;
    expires_at: Date;
  };
  existing_receipt?: CustomerBillingItem | null;
}

export interface SettlementResult {
  record: Record<string, unknown>;
  customer_receipt: CustomerBillingItem;
  already_settled: boolean;
}

/**
 * Strictly sanitize a billing record for customer-facing responses.
 * NEVER exposes provider cost, Grok API cost, 20% markup, service fee,
 * profit, margin, provider, model, or internal reconciliation details.
 */
export function toCustomerBillingItem(
  row: Record<string, unknown>,
): CustomerBillingItem {
  const amount = round8(Number(row.final_charge_farm ?? 0));
  const refunded = round8(Number(row.refunded_farm ?? 0));
  return {
    id: asStr(row.id),
    receipt_number: asStr(row.receipt_number),
    description: CUSTOMER_BILLING_DESCRIPTION,
    display_label: formatCustomerBillingLabel(amount),
    amount_farm: amount,
    currency: 'FARM',
    status: asStr(row.settlement_status, 'settled'),
    refund_status: asStr(row.refund_status, 'none'),
    refunded_amount_farm: refunded,
    conversation_id: row.conversation_id ? asStr(row.conversation_id) : null,
    created_at:
      row.created_at instanceof Date
        ? row.created_at
        : new Date(asStr(row.created_at) || Date.now()),
  };
}

/**
 * Mkulima AI Prepaid Wallet Billing Service (Phase 1 — Master Spec Sections 16 & 17).
 *
 * Uses the existing FARM Wallet (`wallets`) and existing FARM transaction ledger
 * (`transactions` + `ledger_entries`). Never creates a separate wallet.
 *
 * Grok pricing rule: Actual Grok API cost × 1.20 (exact 20% Mkulima service fee).
 * Customer-facing description everywhere: "Mkulima Usage Fees".
 */
@Injectable()
export class MkulimaBillingService {
  private readonly log = new Logger(MkulimaBillingService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly fx?: CurrencyConversionService,
  ) {}

  enabled(): boolean {
    return this.config.get<string>('MKULIMA_BILLING_ENABLED') === 'true';
  }

  /**
   * Grok service fee percentage. Spec Section 16 mandates 20% for Grok operations.
   */
  marginPct(): number {
    const raw = this.config.get<string>('MKULIMA_MARGIN_PCT');
    if (raw === undefined || raw === null || raw === '') return 20;
    const v = Number(raw);
    return Number.isFinite(v) && v >= 0 ? v : 20;
  }

  minBalance(): number {
    const v = Number(this.config.get<string>('MKULIMA_MIN_BALANCE_FARM') ?? 1);
    return Number.isFinite(v) && v >= 0 ? v : 1;
  }

  reservationTtlMs(): number {
    const v = Number(
      this.config.get<string>('MKULIMA_RESERVATION_TTL_MS') ??
        DEFAULT_RESERVATION_TTL_MS,
    );
    return Number.isFinite(v) && v >= 10_000 ? v : DEFAULT_RESERVATION_TTL_MS;
  }

  priceTable(): PriceTable | null {
    const raw = this.config.get<string>('MKULIMA_PRICE_TABLE');
    if (!raw) return null;
    try {
      const t = JSON.parse(raw) as Partial<PriceTable>;
      return { models: t.models ?? {}, stt: t.stt ?? {} };
    } catch {
      this.log.warn('MKULIMA_PRICE_TABLE is not valid JSON');
      return null;
    }
  }

  /**
   * Resolve pricing for a model: DB `mk_provider_pricing` first, then
   * `MKULIMA_PRICE_TABLE` env JSON.
   */
  async resolveModelPrice(
    model: string,
    provider = 'xai',
  ): Promise<{
    price: ModelPrice;
    serviceFeeRate: number;
    source: 'db_pricing' | 'price_table';
  } | null> {
    try {
      const dbPricing = await (
        this.prisma as unknown as {
          mk_provider_pricing?: {
            findFirst: (args: unknown) => Promise<{
              input_per_million_usd: unknown;
              cached_input_per_million_usd: unknown;
              output_per_million_usd: unknown;
              service_fee_rate: unknown;
            } | null>;
          };
        }
      ).mk_provider_pricing?.findFirst({
        where: { provider, model, is_active: true },
      });
      if (dbPricing) {
        return {
          price: {
            input: Number(dbPricing.input_per_million_usd),
            cached_input:
              dbPricing.cached_input_per_million_usd !== null &&
              dbPricing.cached_input_per_million_usd !== undefined
                ? Number(dbPricing.cached_input_per_million_usd)
                : undefined,
            output: Number(dbPricing.output_per_million_usd),
          },
          serviceFeeRate: Number(
            dbPricing.service_fee_rate ?? GROK_SERVICE_FEE_RATE,
          ),
          source: 'db_pricing',
        };
      }
    } catch {
      // Fall back to env price table when table is not mocked/migrated yet.
    }
    const envPrice = this.priceTable()?.models[model];
    if (envPrice && envPrice.input >= 0 && envPrice.output >= 0) {
      return {
        price: envPrice,
        serviceFeeRate: this.marginPct() / 100,
        source: 'price_table',
      };
    }
    return null;
  }

  /** Synchronous USD cost calculation from provider ticks or env price table. */
  chatCostUsd(usages: ProviderUsage[]): UsageCost {
    if (usages.length && usages.every((u) => u.cost_usd !== null))
      return {
        cost_usd: usages.reduce((t, u) => t + (u.cost_usd ?? 0), 0),
        source: 'provider',
      };
    const table = this.priceTable();
    let total = 0;
    for (const u of usages) {
      const p = table?.models[u.model];
      if (!p || !(p.input >= 0) || !(p.output >= 0))
        throw new Error(`No price configured for model ${u.model}`);
      const cached = Math.min(u.cached_tokens, u.prompt_tokens);
      const cachedPrice = p.cached_input ?? p.input;
      total +=
        ((u.prompt_tokens - cached) * p.input +
          cached * cachedPrice +
          u.output_tokens * p.output) /
        1e6;
    }
    return { cost_usd: total, source: 'price_table' };
  }

  /** Async USD cost calculation supporting provider ticks, DB pricing, and env price table. */
  async chatCostUsdAsync(
    usages: ProviderUsage[],
    provider = 'xai',
  ): Promise<{
    cost_usd: number;
    source: UsageCost['source'];
    serviceFeeRate: number;
  }> {
    if (usages.length && usages.every((u) => u.cost_usd !== null)) {
      const firstModel = usages[0].model;
      const resolved = await this.resolveModelPrice(firstModel, provider);
      return {
        cost_usd: usages.reduce((t, u) => t + (u.cost_usd ?? 0), 0),
        source: 'provider',
        serviceFeeRate:
          provider === 'xai'
            ? GROK_SERVICE_FEE_RATE
            : (resolved?.serviceFeeRate ?? this.marginPct() / 100),
      };
    }
    let total = 0;
    let source: UsageCost['source'] = 'price_table';
    let feeRate =
      provider === 'xai' ? GROK_SERVICE_FEE_RATE : this.marginPct() / 100;
    for (const u of usages) {
      const resolved = await this.resolveModelPrice(u.model, provider);
      if (!resolved)
        throw new Error(`No price configured for model ${u.model}`);
      source = resolved.source;
      feeRate =
        provider === 'xai' ? GROK_SERVICE_FEE_RATE : resolved.serviceFeeRate;
      const p = resolved.price;
      const cached = Math.min(u.cached_tokens, u.prompt_tokens);
      const cachedPrice = p.cached_input ?? p.input;
      total +=
        ((u.prompt_tokens - cached) * p.input +
          cached * cachedPrice +
          u.output_tokens * p.output) /
        1e6;
    }
    return { cost_usd: total, source, serviceFeeRate: feeRate };
  }

  sttCostUsd(model: string, seconds: number): UsageCost {
    const p = this.priceTable()?.stt[model];
    if (!p || !(p.per_minute >= 0))
      throw new Error(`No price configured for STT model ${model}`);
    return { cost_usd: (seconds / 60) * p.per_minute, source: 'price_table' };
  }

  /** True when the configured chat model can be priced (or the provider reports cost). */
  canPrice(model: string, kind: 'chat' | 'voice' = 'chat'): boolean {
    if (kind === 'voice') return !!this.priceTable()?.stt[model];
    const p = this.priceTable()?.models[model];
    return (
      !!p || this.config.get<string>('MKULIMA_TRUST_PROVIDER_COST') === 'true'
    );
  }

  async canPriceAsync(
    model: string,
    provider = 'xai',
    kind: 'chat' | 'voice' = 'chat',
  ): Promise<boolean> {
    if (this.canPrice(model, kind)) return true;
    if (kind === 'chat') {
      const resolved = await this.resolveModelPrice(model, provider);
      if (resolved) return true;
      const unitResolved = await this.resolveProviderUnitPrice(provider, model);
      return !!unitResolved;
    }
    const unitVoice = await this.resolveProviderUnitPrice(provider, model);
    return !!unitVoice;
  }

  /**
   * Legacy gate before spending money with the provider (used by /api/v1/ai/*).
   * Throws 402 with a plain top-up message when the wallet is below the minimum,
   * 503 if pricing is missing.
   */
  async assertCanUse(
    userId: string,
    model: string,
    kind: 'chat' | 'voice' = 'chat',
  ): Promise<void> {
    if (!this.enabled()) return;
    if (!(await this.canPriceAsync(model, 'xai', kind)))
      throw new HttpException(
        'Mkulima is temporarily unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    const w = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true },
    });
    const available = round8(
      Number(w?.balance ?? 0) - Number(w?.locked_balance ?? 0),
    );
    const need = await this.requiredBalance(userId, kind);
    if (!w || w.is_frozen || !(available > 0) || available < need)
      throw new HttpException(
        {
          statusCode: 402,
          code: 'MKULIMA_LOW_BALANCE',
          message: LOW_BALANCE_MESSAGE,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
  }

  async requiredBalance(userId: string, kind: 'chat' | 'voice') {
    let recentMax = 0;
    try {
      const rows: { charge_farm: unknown }[] = await (
        this.prisma as unknown as {
          mkulima_usage: {
            findMany: (args: unknown) => Promise<{ charge_farm: unknown }[]>;
          };
        }
      ).mkulima_usage.findMany({
        where: { user_id: userId, kind },
        orderBy: { created_at: 'desc' },
        take: 20,
        select: { charge_farm: true },
      });
      recentMax = Math.max(0, ...rows.map((r) => Number(r.charge_farm ?? 0)));
    } catch {
      // No history yet: fall back to the floor.
    }
    return Math.max(this.minBalance(), recentMax);
  }

  dayKey(at = new Date()): string {
    const off = Number(
      this.config.get<string>('MKULIMA_BILLING_TZ_OFFSET_MIN') ?? 180,
    );
    const d = new Date(
      at.getTime() + (Number.isFinite(off) ? off : 180) * 60000,
    );
    return d.toISOString().slice(0, 10).replace(/-/g, '');
  }

  dailyRef(userId: string, day = this.dayKey()): string {
    return `MKAI-${day}-${userId.replace(/-/g, '')}`;
  }

  private async usdKes(): Promise<{ usdKes: number; farmKes: number }> {
    const r = this.fx ? await this.fx.getCurrentRate() : null;
    const usdKes = Number(r?.usd_kes_rate);
    const farmKes = Number(r?.farm_kes_rate ?? 1) || 1;
    if (!(usdKes > 0)) throw new Error('No USD/KES rate available');
    return { usdKes, farmKes };
  }

  /** Price breakdown in FARM for a USD provider cost (default 20% Grok fee). */
  async quote(costUsd: number, feeRateOverride?: number) {
    const { usdKes, farmKes } = await this.usdKes();
    const cost = round8((costUsd * usdKes) / farmKes);
    const rate =
      feeRateOverride !== undefined ? feeRateOverride : this.marginPct() / 100;
    const margin = round8(cost * rate);
    return {
      usd_kes_rate: usdKes,
      cost_farm: cost,
      margin_farm: margin,
      charge_farm: round8(cost + margin),
    };
  }

  /**
   * Estimate maximum expected operation charge in FARM (including 20% fee)
   * without ever exposing internal provider cost or fee breakdown to customers.
   */
  async estimateOperation(
    userId: string,
    input: {
      model: string;
      provider?: string;
      promptChars?: number;
      maxOutputTokens?: number;
    },
  ): Promise<CustomerEstimate> {
    const provider = input.provider ?? 'xai';
    const resolved = await this.resolveModelPrice(input.model, provider);
    const w = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true },
    });
    const available =
      w && !w.is_frozen
        ? round8(
            Math.max(0, Number(w.balance ?? 0) - Number(w.locked_balance ?? 0)),
          )
        : 0;

    let estimatedMaxFarm = this.minBalance();
    if (resolved) {
      const estPromptTokens = Math.max(
        500,
        Math.ceil((input.promptChars ?? 400) / 3) + 600,
      );
      const estOutputTokens = Math.max(
        256,
        Math.min(input.maxOutputTokens ?? 1500, 8192),
      );
      const maxCostUsd =
        (estPromptTokens * resolved.price.input +
          estOutputTokens * resolved.price.output) /
        1e6;
      try {
        const q = await this.quote(
          maxCostUsd,
          provider === 'xai' ? GROK_SERVICE_FEE_RATE : resolved.serviceFeeRate,
        );
        estimatedMaxFarm = Math.max(this.minBalance(), q.charge_farm);
      } catch {
        estimatedMaxFarm = this.minBalance();
      }
    }

    const canProceed =
      !!w && !w.is_frozen && available > 0 && available >= estimatedMaxFarm;
    let reason: string | undefined;
    if (!w || w.is_frozen) reason = 'Wallet is unavailable or frozen.';
    else if (available <= 0 || available < estimatedMaxFarm)
      reason = LOW_BALANCE_MESSAGE;

    return {
      description: CUSTOMER_BILLING_DESCRIPTION,
      estimated_max_charge_farm: round8(estimatedMaxFarm),
      available_balance_farm: available,
      currency: 'FARM',
      can_proceed: canProceed,
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * Mandatory Prepaid Payment Gate (Master Spec Section 17):
   * 1. Check idempotency key (prevent duplicate charges/reservations).
   * 2. Read trusted FARM Wallet balance inside an atomic DB transaction.
   * 3. Enforce zero/insufficient balance hard-block.
   * 4. Enforce user spending limits (per-operation, daily, monthly) bounded by available funds.
   * 5. Atomically reserve required funds in `wallets.locked_balance` so concurrent
   *    requests can NEVER overspend or drive available balance negative.
   */
  async reserveForOperation(input: {
    userId: string;
    idempotencyKey?: string;
    model: string;
    provider?: string;
    conversationId?: string | null;
    taskId?: string | null;
    promptChars?: number;
    maxOutputTokens?: number;
    estimatedMaxChargeFarm?: number;
  }): Promise<ReservationResult> {
    const provider = input.provider ?? 'xai';
    const idempotencyKey =
      input.idempotencyKey?.trim() || `mkres-${randomUUID()}`;

    if (!(await this.canPriceAsync(input.model, provider, 'chat'))) {
      throw new HttpException(
        'Mkulima is temporarily unavailable',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    let reserveAmount = input.estimatedMaxChargeFarm;
    if (!(reserveAmount && reserveAmount > 0)) {
      const est = await this.estimateOperation(input.userId, {
        model: input.model,
        provider,
        promptChars: input.promptChars,
        maxOutputTokens: input.maxOutputTokens,
      });
      reserveAmount = est.estimated_max_charge_farm;
    }
    reserveAmount = round8(Math.max(0.01, reserveAmount));

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_wallet_reservations: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          create: (a: unknown) => Promise<Record<string, unknown>>;
          aggregate: (
            a: unknown,
          ) => Promise<{ _sum: { reserved_farm: unknown } }>;
        };
        mk_billing_records: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          aggregate: (
            a: unknown,
          ) => Promise<{ _sum: { final_charge_farm: unknown } }>;
        };
        mk_spending_limits: {
          findUnique: (a: unknown) => Promise<{
            per_operation_limit_farm: unknown;
            daily_limit_farm: unknown;
            monthly_limit_farm: unknown;
          } | null>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        $executeRaw?: (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
      };

      // 1. Idempotency check
      const existing = await txAny.mk_wallet_reservations.findUnique({
        where: { idempotency_key: idempotencyKey },
      });
      if (existing) {
        if (String(existing.user_id) !== input.userId) {
          throw new ForbiddenException('Invalid idempotency key');
        }
        if (existing.status === 'settled') {
          const rec = await txAny.mk_billing_records.findUnique({
            where: { reservation_id: String(existing.id) },
          });
          return {
            duplicate: true,
            reservation: {
              id: String(existing.id),
              user_id: String(existing.user_id),
              wallet_id: String(existing.wallet_id),
              idempotency_key: String(existing.idempotency_key),
              provider: String(existing.provider),
              model: String(existing.model),
              reserved_farm: Number(existing.reserved_farm),
              status: String(existing.status),
              expires_at: new Date(String(existing.expires_at)),
            },
            existing_receipt: rec ? toCustomerBillingItem(rec) : null,
          };
        }
        if (
          existing.status === 'reserved' &&
          new Date(String(existing.expires_at)).getTime() > Date.now()
        ) {
          return {
            duplicate: false,
            reservation: {
              id: String(existing.id),
              user_id: String(existing.user_id),
              wallet_id: String(existing.wallet_id),
              idempotency_key: String(existing.idempotency_key),
              provider: String(existing.provider),
              model: String(existing.model),
              reserved_farm: Number(existing.reserved_farm),
              status: String(existing.status),
              expires_at: new Date(String(existing.expires_at)),
            },
          };
        }
        throw new ConflictException(
          'This request key has already been released or expired. Please retry with a new request.',
        );
      }

      // 2. Trusted FARM Wallet check
      const wallet = await txAny.wallets.findFirst({
        where: { user_id: input.userId, is_active: true },
      });
      const balance = Number(wallet?.balance ?? 0);
      const locked = Number(wallet?.locked_balance ?? 0);
      const available = round8(balance - locked);

      if (
        !wallet ||
        wallet.is_frozen ||
        !(available > 0) ||
        available < reserveAmount
      ) {
        throw new HttpException(
          {
            statusCode: 402,
            code: 'MKULIMA_INSUFFICIENT_BALANCE',
            message: LOW_BALANCE_MESSAGE,
            available_balance_farm: Math.max(0, available),
            required_farm: reserveAmount,
          },
          HttpStatus.PAYMENT_REQUIRED,
        );
      }

      // 3. Spending limits check (limits can never exceed available funds)
      const limits = await txAny.mk_spending_limits.findUnique({
        where: { user_id: input.userId },
      });
      if (limits) {
        const perOp =
          limits.per_operation_limit_farm !== null &&
          limits.per_operation_limit_farm !== undefined
            ? Number(limits.per_operation_limit_farm)
            : null;
        if (perOp !== null && reserveAmount > Math.min(perOp, available)) {
          throw new HttpException(
            {
              statusCode: 402,
              code: 'MKULIMA_SPENDING_LIMIT_EXCEEDED',
              message:
                'This request exceeds your Mkulima per-operation spending limit.',
              limit_type: 'per_operation',
              limit_farm: perOp,
              required_farm: reserveAmount,
            },
            HttpStatus.PAYMENT_REQUIRED,
          );
        }

        const now = new Date();
        if (
          limits.daily_limit_farm !== null &&
          limits.daily_limit_farm !== undefined
        ) {
          const dailyLimit = Number(limits.daily_limit_farm);
          const dayStart = new Date(now);
          dayStart.setHours(0, 0, 0, 0);
          const [spentToday, activeRes] = await Promise.all([
            txAny.mk_billing_records.aggregate({
              where: {
                user_id: input.userId,
                settlement_status: 'settled',
                created_at: { gte: dayStart },
              },
              _sum: { final_charge_farm: true },
            }),
            txAny.mk_wallet_reservations.aggregate({
              where: {
                user_id: input.userId,
                status: 'reserved',
                expires_at: { gt: now },
              },
              _sum: { reserved_farm: true },
            }),
          ]);
          const usedToday = round8(
            Number(spentToday._sum.final_charge_farm ?? 0) +
              Number(activeRes._sum.reserved_farm ?? 0),
          );
          if (usedToday + reserveAmount > dailyLimit) {
            throw new HttpException(
              {
                statusCode: 402,
                code: 'MKULIMA_SPENDING_LIMIT_EXCEEDED',
                message:
                  'This request would exceed your Mkulima daily spending limit.',
                limit_type: 'daily',
                limit_farm: dailyLimit,
                used_farm: usedToday,
                required_farm: reserveAmount,
              },
              HttpStatus.PAYMENT_REQUIRED,
            );
          }
        }

        if (
          limits.monthly_limit_farm !== null &&
          limits.monthly_limit_farm !== undefined
        ) {
          const monthlyLimit = Number(limits.monthly_limit_farm);
          const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
          const [spentMonth, activeRes] = await Promise.all([
            txAny.mk_billing_records.aggregate({
              where: {
                user_id: input.userId,
                settlement_status: 'settled',
                created_at: { gte: monthStart },
              },
              _sum: { final_charge_farm: true },
            }),
            txAny.mk_wallet_reservations.aggregate({
              where: {
                user_id: input.userId,
                status: 'reserved',
                expires_at: { gt: now },
              },
              _sum: { reserved_farm: true },
            }),
          ]);
          const usedMonth = round8(
            Number(spentMonth._sum.final_charge_farm ?? 0) +
              Number(activeRes._sum.reserved_farm ?? 0),
          );
          if (usedMonth + reserveAmount > monthlyLimit) {
            throw new HttpException(
              {
                statusCode: 402,
                code: 'MKULIMA_SPENDING_LIMIT_EXCEEDED',
                message:
                  'This request would exceed your Mkulima monthly spending limit.',
                limit_type: 'monthly',
                limit_farm: monthlyLimit,
                used_farm: usedMonth,
                required_farm: reserveAmount,
              },
              HttpStatus.PAYMENT_REQUIRED,
            );
          }
        }
      }

      // 4. Atomic conditional lock in wallets.locked_balance (row-level DB lock)
      let lockedRows: number;
      if (typeof txAny.$executeRaw === 'function') {
        lockedRows = await txAny.$executeRaw`
          UPDATE wallets
          SET locked_balance = COALESCE(locked_balance, 0) + ${reserveAmount},
              updated_at = NOW()
          WHERE id = ${wallet.id}::uuid
            AND is_active = true
            AND COALESCE(is_frozen, false) = false
            AND (COALESCE(balance, 0) - COALESCE(locked_balance, 0)) >= ${reserveAmount}
        `;
      } else {
        const upd = await txAny.wallets.updateMany({
          where: {
            id: wallet.id,
            is_active: true,
            is_frozen: false,
            balance: { gte: round8(locked + reserveAmount) },
          },
          data: {
            locked_balance: { increment: reserveAmount },
            updated_at: new Date(),
          },
        });
        lockedRows = upd.count;
      }

      if (lockedRows !== 1) {
        throw new HttpException(
          {
            statusCode: 402,
            code: 'MKULIMA_INSUFFICIENT_BALANCE',
            message: LOW_BALANCE_MESSAGE,
            available_balance_farm: Math.max(0, available),
            required_farm: reserveAmount,
          },
          HttpStatus.PAYMENT_REQUIRED,
        );
      }

      // 5. Persist reservation with expiry
      const expiresAt = new Date(Date.now() + this.reservationTtlMs());
      const created = await txAny.mk_wallet_reservations.create({
        data: {
          user_id: input.userId,
          wallet_id: wallet.id,
          idempotency_key: idempotencyKey,
          conversation_id: input.conversationId ?? null,
          task_id: input.taskId ?? null,
          provider,
          model: input.model,
          reserved_farm: reserveAmount,
          status: 'reserved',
          expires_at: expiresAt,
        },
      });

      return {
        duplicate: false,
        reservation: {
          id: String(created.id),
          user_id: String(created.user_id),
          wallet_id: String(created.wallet_id),
          idempotency_key: String(created.idempotency_key),
          provider: String(created.provider),
          model: String(created.model),
          reserved_farm: Number(created.reserved_farm),
          status: String(created.status),
          expires_at: new Date(String(created.expires_at)),
        },
      };
    });
  }

  /**
   * Atomically settle a reservation using actual Grok usage × 1.20 (exact 20% fee),
   * release unused reserved funds, post to the existing FARM Wallet ledger under
   * "Mkulima Usage Fees", and create the authoritative internal finance record.
   * Idempotent: duplicate settlements return the existing record without double-charging.
   */
  async settleReservation(input: {
    reservationId: string;
    userId: string;
    usages: ProviderUsage[];
    conversationId?: string | null;
    taskId?: string | null;
  }): Promise<SettlementResult> {
    const usages = input.usages ?? [];
    if (!usages.length) {
      await this.releaseReservation(input.reservationId, 'no_usage');
      throw new BadRequestException('No provider usage returned to settle');
    }

    const provider = 'xai';
    const costInfo = await this.chatCostUsdAsync(usages, provider);
    const q = await this.quote(costInfo.cost_usd, costInfo.serviceFeeRate);

    const sum = (k: 'prompt_tokens' | 'cached_tokens' | 'output_tokens') =>
      usages.reduce((t, u) => t + Number(u[k] ?? 0), 0);
    const promptTokens = sum('prompt_tokens');
    const cachedTokens = sum('cached_tokens');
    const completionTokens = sum('output_tokens');
    const totalTokens = promptTokens + completionTokens;

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_wallet_reservations: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          updateMany: (a: unknown) => Promise<{ count: number }>;
          update: (a: unknown) => Promise<Record<string, unknown>>;
        };
        mk_billing_records: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          create: (a: unknown) => Promise<Record<string, unknown>>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        transactions: Prisma.TransactionClient['transactions'];
        ledger_entries: Prisma.TransactionClient['ledger_entries'];
        users: Prisma.TransactionClient['users'];
        $executeRaw?: (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
      };

      const res = await txAny.mk_wallet_reservations.findUnique({
        where: { id: input.reservationId },
      });
      if (!res) throw new NotFoundException('Reservation not found');
      if (String(res.user_id) !== input.userId) {
        throw new ForbiddenException('Reservation does not belong to user');
      }

      // Atomic transition reserved -> settled (prevents duplicate settlement)
      const now = new Date();
      const claimed = await txAny.mk_wallet_reservations.updateMany({
        where: { id: input.reservationId, status: 'reserved' },
        data: { status: 'settled', settled_at: now, updated_at: now },
      });
      if (claimed.count !== 1) {
        const existingRec = await txAny.mk_billing_records.findUnique({
          where: { reservation_id: input.reservationId },
        });
        if (existingRec) {
          return {
            record: existingRec,
            customer_receipt: toCustomerBillingItem(existingRec),
            already_settled: true,
          };
        }
        throw new ConflictException(
          `Reservation ${input.reservationId} cannot be settled (status: ${String(res.status)})`,
        );
      }

      const reservedFarm = round8(Number(res.reserved_farm));
      const fullChargeFarm = round8(q.charge_farm);
      // Never exceed the reserved funds (prevents negative balances)
      const settledFarm = round8(Math.min(reservedFarm, fullChargeFarm));
      const releasedFarm = round8(Math.max(0, reservedFarm - settledFarm));
      const overrunFarm = round8(Math.max(0, fullChargeFarm - reservedFarm));

      // Proportional fee when capped, otherwise exact 20% of actual provider cost
      const serviceFeeFarm =
        overrunFarm > 0
          ? round8(
              (settledFarm * costInfo.serviceFeeRate) /
                (1 + costInfo.serviceFeeRate),
            )
          : q.margin_farm;
      const providerCostSettledFarm = round8(settledFarm - serviceFeeFarm);

      const wallet = await txAny.wallets.findFirst({
        where: { id: String(res.wallet_id) },
      });
      const platform = await this.platformWallet(txAny);
      const balBefore = Number(wallet?.balance ?? 0);

      // Unlock full reserved amount and debit exact settled amount
      if (wallet) {
        if (typeof txAny.$executeRaw === 'function') {
          await txAny.$executeRaw`
            UPDATE wallets
            SET balance = GREATEST(0, COALESCE(balance, 0) - ${settledFarm}),
                locked_balance = GREATEST(0, COALESCE(locked_balance, 0) - ${reservedFarm}),
                updated_at = NOW()
            WHERE id = ${wallet.id}::uuid
          `;
        } else {
          await txAny.wallets.update({
            where: { id: wallet.id },
            data: {
              balance: { decrement: settledFarm },
              locked_balance: { decrement: reservedFarm },
              updated_at: now,
            },
          });
        }
      }

      const receiptNumber = `MKU-${this.dayKey(now)}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const txRef = `MKU-TX-${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
      let walletTxId: string | null = null;

      if (settledFarm > 0 && wallet && platform) {
        const pb = Number(platform.balance ?? 0);
        await txAny.wallets.update({
          where: { id: platform.id },
          data: { balance: { increment: settledFarm }, updated_at: now },
        });

        const txRow = await txAny.transactions.create({
          data: {
            transaction_reference: txRef,
            sender_wallet_id: wallet.id,
            receiver_wallet_id: platform.id,
            transaction_type: 'mkulima_usage',
            status: 'completed',
            amount: settledFarm,
            fee: serviceFeeFarm,
            net_amount: providerCostSettledFarm,
            currency: 'FARM',
            description: CUSTOMER_BILLING_DESCRIPTION,
            metadata: {
              kind: 'mkulima_usage',
              receipt_number: receiptNumber,
              reservation_id: input.reservationId,
            },
            processed_at: now,
          },
        });
        walletTxId = txRow.id;

        await txAny.ledger_entries.create({
          data: {
            transaction_id: txRow.id,
            wallet_id: wallet.id,
            entry_type: 'debit',
            amount: settledFarm,
            balance_before: balBefore,
            balance_after: round8(Math.max(0, balBefore - settledFarm)),
            description: CUSTOMER_BILLING_DESCRIPTION,
          },
        });
        await txAny.ledger_entries.create({
          data: {
            transaction_id: txRow.id,
            wallet_id: platform.id,
            entry_type: 'credit',
            amount: settledFarm,
            balance_before: pb,
            balance_after: round8(pb + settledFarm),
            description: CUSTOMER_BILLING_DESCRIPTION,
            category: 'mkulima_usage',
          },
        });
      }

      await txAny.mk_wallet_reservations.update({
        where: { id: input.reservationId },
        data: {
          settled_farm: settledFarm,
          released_farm: releasedFarm,
          updated_at: now,
        },
      });

      const record = await txAny.mk_billing_records.create({
        data: {
          receipt_number: receiptNumber,
          user_id: input.userId,
          conversation_id:
            input.conversationId ??
            (res.conversation_id ? asStr(res.conversation_id) : null),
          task_id: input.taskId ?? (res.task_id ? asStr(res.task_id) : null),
          reservation_id: input.reservationId,
          wallet_transaction_id: walletTxId,
          transaction_ref: walletTxId ? txRef : null,
          provider: asStr(res.provider, provider),
          model: usages[0]?.model || String(res.model),
          prompt_tokens: promptTokens,
          cached_tokens: cachedTokens,
          completion_tokens: completionTokens,
          total_tokens: totalTokens,
          cost_source: costInfo.source,
          provider_cost_usd: costInfo.cost_usd,
          usd_kes_rate: q.usd_kes_rate,
          provider_cost_farm: q.cost_farm,
          service_fee_rate: costInfo.serviceFeeRate,
          service_fee_farm: serviceFeeFarm,
          final_charge_farm: settledFarm,
          customer_description: CUSTOMER_BILLING_DESCRIPTION,
          settlement_status: 'settled',
          refund_status: 'none',
          refunded_farm: 0,
          reconciliation_details: {
            reserved_farm: reservedFarm,
            released_farm: releasedFarm,
            overrun_farm: overrunFarm,
            provider_calls: usages.length,
          },
        },
      });

      return {
        record,
        customer_receipt: toCustomerBillingItem(record),
        already_settled: false,
      };
    });
  }

  /**
   * Release a reservation safely on failed provider call, timeout, or expiry.
   * Idempotent: calling twice never unlocks funds twice.
   */
  async releaseReservation(
    reservationId: string,
    reason: 'failed' | 'expired' | 'no_usage' | 'cancelled' = 'failed',
  ): Promise<{ released: boolean; released_farm: number }> {
    const targetStatus = reason === 'expired' ? 'expired' : 'released';
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_wallet_reservations: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          updateMany: (a: unknown) => Promise<{ count: number }>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        $executeRaw?: (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
      };

      const res = await txAny.mk_wallet_reservations.findUnique({
        where: { id: reservationId },
      });
      if (!res) return { released: false, released_farm: 0 };

      const reservedFarm = round8(Number(res.reserved_farm));
      const now = new Date();
      const upd = await txAny.mk_wallet_reservations.updateMany({
        where: { id: reservationId, status: 'reserved' },
        data: {
          status: targetStatus,
          released_farm: reservedFarm,
          released_at: now,
          updated_at: now,
        },
      });
      if (upd.count !== 1) return { released: false, released_farm: 0 };

      if (typeof txAny.$executeRaw === 'function') {
        await txAny.$executeRaw`
          UPDATE wallets
          SET locked_balance = GREATEST(0, COALESCE(locked_balance, 0) - ${reservedFarm}),
              updated_at = NOW()
          WHERE id = ${String(res.wallet_id)}::uuid
        `;
      } else {
        await txAny.wallets.update({
          where: { id: String(res.wallet_id) },
          data: {
            locked_balance: { decrement: reservedFarm },
            updated_at: now,
          },
        });
      }

      return { released: true, released_farm: reservedFarm };
    });
  }

  /** Reconcile and release expired reservations every 2 minutes. */
  @Cron('*/2 * * * *')
  async expireStaleReservations(
    now = new Date(),
  ): Promise<{ expired: number }> {
    const stale: { id: string }[] = await (
      this.prisma as unknown as {
        mk_wallet_reservations: {
          findMany: (a: unknown) => Promise<{ id: string }[]>;
        };
      }
    ).mk_wallet_reservations.findMany({
      where: { status: 'reserved', expires_at: { lt: now } },
      select: { id: true },
      take: 200,
    });
    let expired = 0;
    for (const r of stale) {
      const out = await this.releaseReservation(r.id, 'expired');
      if (out.released) expired += 1;
    }
    return { expired };
  }

  /**
   * Admin/system refund: reverses a settled charge on the FARM Wallet ledger
   * and updates the internal finance record. Idempotent (cannot double-refund).
   */
  async refundBillingRecord(
    recordId: string,
    adminUserId: string,
    reason: string,
  ): Promise<Record<string, unknown>> {
    const cleanReason = (reason ?? '').trim() || 'Admin refund';
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_billing_records: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          updateMany: (a: unknown) => Promise<{ count: number }>;
          update: (a: unknown) => Promise<Record<string, unknown>>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        transactions: Prisma.TransactionClient['transactions'];
        ledger_entries: Prisma.TransactionClient['ledger_entries'];
        users: Prisma.TransactionClient['users'];
      };

      const rec = await txAny.mk_billing_records.findUnique({
        where: { id: recordId },
      });
      if (!rec) throw new NotFoundException('Billing record not found');

      const refundAmount = round8(Number(rec.final_charge_farm ?? 0));
      const now = new Date();
      const claimed = await txAny.mk_billing_records.updateMany({
        where: {
          id: recordId,
          refund_status: 'none',
          settlement_status: 'settled',
        },
        data: {
          refund_status: 'refunded',
          settlement_status: 'refunded',
          refunded_farm: refundAmount,
          refund_reason: cleanReason,
          updated_at: now,
        },
      });
      if (claimed.count !== 1) {
        throw new ConflictException(
          'Billing record has already been refunded or is not settled',
        );
      }

      const wallet = await txAny.wallets.findFirst({
        where: { user_id: String(rec.user_id), is_active: true },
      });
      const platform = await this.platformWallet(txAny);
      let refundTxId: string | null = null;

      if (refundAmount > 0 && wallet && platform) {
        const userBal = Number(wallet.balance ?? 0);
        const platBal = Number(platform.balance ?? 0);

        await txAny.wallets.update({
          where: { id: wallet.id },
          data: { balance: { increment: refundAmount }, updated_at: now },
        });
        await txAny.wallets.update({
          where: { id: platform.id },
          data: {
            balance: { decrement: Math.min(platBal, refundAmount) },
            updated_at: now,
          },
        });

        const txRow = await txAny.transactions.create({
          data: {
            transaction_reference: `MKU-REF-${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`,
            sender_wallet_id: platform.id,
            receiver_wallet_id: wallet.id,
            transaction_type:
              'refund' as Prisma.transactionsCreateInput['transaction_type'],
            status: 'completed',
            amount: refundAmount,
            fee: 0,
            net_amount: refundAmount,
            currency: 'FARM',
            description: CUSTOMER_BILLING_DESCRIPTION,
            metadata: {
              kind: 'mkulima_refund',
              original_billing_record_id: recordId,
              refunded_by: adminUserId,
            },
            processed_at: now,
          },
        });
        refundTxId = txRow.id;

        await txAny.ledger_entries.create({
          data: {
            transaction_id: txRow.id,
            wallet_id: wallet.id,
            entry_type: 'credit',
            amount: refundAmount,
            balance_before: userBal,
            balance_after: round8(userBal + refundAmount),
            description: CUSTOMER_BILLING_DESCRIPTION,
          },
        });
      }

      return txAny.mk_billing_records.update({
        where: { id: recordId },
        data: {
          refund_transaction_id: refundTxId,
          reconciliation_details: {
            ...((rec.reconciliation_details as Record<string, unknown>) ?? {}),
            refunded_by: adminUserId,
            refunded_at: now.toISOString(),
            refund_reason: cleanReason,
          },
        },
      });
    });
  }

  // ---------- Customer-facing billing APIs (STRICTLY SANITIZED) ----------

  async getCustomerUsage(userId: string) {
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const prismaAny = this.prisma as unknown as {
      mk_billing_records: {
        aggregate: (a: unknown) => Promise<{
          _sum: { final_charge_farm: unknown; refunded_farm: unknown };
          _count: { id: number };
        }>;
      };
      mk_wallet_reservations: {
        aggregate: (
          a: unknown,
        ) => Promise<{ _sum: { reserved_farm: unknown } }>;
      };
      mk_spending_limits: {
        findUnique: (a: unknown) => Promise<{
          per_operation_limit_farm: unknown;
          daily_limit_farm: unknown;
          monthly_limit_farm: unknown;
        } | null>;
      };
    };

    const [wallet, todayAgg, monthAgg, activeRes, limits] = await Promise.all([
      this.prisma.wallets.findFirst({
        where: { user_id: userId, is_active: true },
      }),
      prismaAny.mk_billing_records.aggregate({
        where: {
          user_id: userId,
          settlement_status: 'settled',
          created_at: { gte: dayStart },
        },
        _sum: { final_charge_farm: true, refunded_farm: true },
        _count: { id: true },
      }),
      prismaAny.mk_billing_records.aggregate({
        where: {
          user_id: userId,
          settlement_status: 'settled',
          created_at: { gte: monthStart },
        },
        _sum: { final_charge_farm: true, refunded_farm: true },
        _count: { id: true },
      }),
      prismaAny.mk_wallet_reservations.aggregate({
        where: {
          user_id: userId,
          status: 'reserved',
          expires_at: { gt: now },
        },
        _sum: { reserved_farm: true },
      }),
      prismaAny.mk_spending_limits.findUnique({
        where: { user_id: userId },
      }),
    ]);

    const balance = round8(Number(wallet?.balance ?? 0));
    const locked = round8(Number(wallet?.locked_balance ?? 0));
    const available = round8(Math.max(0, balance - locked));

    return {
      description: CUSTOMER_BILLING_DESCRIPTION,
      currency: 'FARM',
      wallet_balance_farm: balance,
      available_balance_farm: available,
      reserved_balance_farm: round8(Number(activeRes._sum.reserved_farm ?? 0)),
      today_usage_fees_farm: round8(
        Number(todayAgg._sum.final_charge_farm ?? 0),
      ),
      today_operations: todayAgg._count.id,
      month_usage_fees_farm: round8(
        Number(monthAgg._sum.final_charge_farm ?? 0),
      ),
      month_operations: monthAgg._count.id,
      limits: {
        per_operation_limit_farm:
          limits?.per_operation_limit_farm != null
            ? Number(limits.per_operation_limit_farm)
            : null,
        daily_limit_farm:
          limits?.daily_limit_farm != null
            ? Number(limits.daily_limit_farm)
            : null,
        monthly_limit_farm:
          limits?.monthly_limit_farm != null
            ? Number(limits.monthly_limit_farm)
            : null,
      },
    };
  }

  async getCustomerHistory(userId: string, limit = 50, offset = 0) {
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = Math.max(offset, 0);
    const rows: Record<string, unknown>[] = await (
      this.prisma as unknown as {
        mk_billing_records: {
          findMany: (a: unknown) => Promise<Record<string, unknown>[]>;
        };
      }
    ).mk_billing_records.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take,
      skip,
    });
    return {
      description: CUSTOMER_BILLING_DESCRIPTION,
      items: rows.map(toCustomerBillingItem),
    };
  }

  async getCustomerReceipt(
    userId: string,
    id: string,
  ): Promise<CustomerBillingItem> {
    const row = await (
      this.prisma as unknown as {
        mk_billing_records: {
          findFirst: (a: unknown) => Promise<Record<string, unknown> | null>;
        };
      }
    ).mk_billing_records.findFirst({
      where: { id, user_id: userId },
    });
    if (!row) throw new NotFoundException('Receipt not found');
    return toCustomerBillingItem(row);
  }

  async getSpendingLimits(userId: string) {
    const [wallet, limits] = await Promise.all([
      this.prisma.wallets.findFirst({
        where: { user_id: userId, is_active: true },
      }),
      (
        this.prisma as unknown as {
          mk_spending_limits: {
            findUnique: (a: unknown) => Promise<{
              per_operation_limit_farm: unknown;
              daily_limit_farm: unknown;
              monthly_limit_farm: unknown;
            } | null>;
          };
        }
      ).mk_spending_limits.findUnique({ where: { user_id: userId } }),
    ]);
    const available = round8(
      Math.max(
        0,
        Number(wallet?.balance ?? 0) - Number(wallet?.locked_balance ?? 0),
      ),
    );
    return {
      available_balance_farm: available,
      per_operation_limit_farm:
        limits?.per_operation_limit_farm != null
          ? Number(limits.per_operation_limit_farm)
          : null,
      daily_limit_farm:
        limits?.daily_limit_farm != null
          ? Number(limits.daily_limit_farm)
          : null,
      monthly_limit_farm:
        limits?.monthly_limit_farm != null
          ? Number(limits.monthly_limit_farm)
          : null,
    };
  }

  async updateSpendingLimits(userId: string, dto: SpendingLimitsDto) {
    const clean = (v: number | null | undefined): number | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        throw new BadRequestException(
          'Spending limits must be non-negative numbers',
        );
      }
      return round8(n);
    };
    const perOp = clean(dto.per_operation_limit_farm);
    const daily = clean(dto.daily_limit_farm);
    const monthly = clean(dto.monthly_limit_farm);

    const saved = await (
      this.prisma as unknown as {
        mk_spending_limits: {
          upsert: (a: unknown) => Promise<{
            per_operation_limit_farm: unknown;
            daily_limit_farm: unknown;
            monthly_limit_farm: unknown;
          }>;
        };
      }
    ).mk_spending_limits.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        per_operation_limit_farm: perOp ?? null,
        daily_limit_farm: daily ?? null,
        monthly_limit_farm: monthly ?? null,
      },
      update: {
        ...(perOp !== undefined ? { per_operation_limit_farm: perOp } : {}),
        ...(daily !== undefined ? { daily_limit_farm: daily } : {}),
        ...(monthly !== undefined ? { monthly_limit_farm: monthly } : {}),
      },
    });
    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true },
    });
    const available = round8(
      Math.max(
        0,
        Number(wallet?.balance ?? 0) - Number(wallet?.locked_balance ?? 0),
      ),
    );
    return {
      available_balance_farm: available,
      per_operation_limit_farm:
        saved.per_operation_limit_farm != null
          ? Number(saved.per_operation_limit_farm)
          : null,
      daily_limit_farm:
        saved.daily_limit_farm != null ? Number(saved.daily_limit_farm) : null,
      monthly_limit_farm:
        saved.monthly_limit_farm != null
          ? Number(saved.monthly_limit_farm)
          : null,
    };
  }

  // ---------- Admin-only internal finance API ----------

  async getAdminFinance(days = 30, limit = 100) {
    const since = new Date(Date.now() - days * 86400000);
    const where = { created_at: { gte: since } };
    const prismaAny = this.prisma as unknown as {
      mk_billing_records: {
        aggregate: (a: unknown) => Promise<{
          _sum: Record<string, unknown>;
          _count: { id: number };
        }>;
        findMany: (a: unknown) => Promise<Record<string, unknown>[]>;
      };
    };
    const [agg, records] = await Promise.all([
      prismaAny.mk_billing_records.aggregate({
        where,
        _sum: {
          provider_cost_usd: true,
          provider_cost_farm: true,
          service_fee_farm: true,
          final_charge_farm: true,
          refunded_farm: true,
          prompt_tokens: true,
          cached_tokens: true,
          completion_tokens: true,
          total_tokens: true,
        },
        _count: { id: true },
      }),
      prismaAny.mk_billing_records.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take: Math.min(Math.max(limit, 1), 500),
      }),
    ]);
    const n = (v: unknown) => Number(v ?? 0);
    return {
      days,
      operations: agg._count.id,
      provider_cost_usd: n(agg._sum.provider_cost_usd),
      provider_cost_farm: n(agg._sum.provider_cost_farm),
      service_fee_farm: n(agg._sum.service_fee_farm),
      final_charge_farm: n(agg._sum.final_charge_farm),
      refunded_farm: n(agg._sum.refunded_farm),
      prompt_tokens: n(agg._sum.prompt_tokens),
      cached_tokens: n(agg._sum.cached_tokens),
      completion_tokens: n(agg._sum.completion_tokens),
      total_tokens: n(agg._sum.total_tokens),
      records: records.map((r) => ({
        id: r.id,
        receipt_number: r.receipt_number,
        user_id: r.user_id,
        conversation_id: r.conversation_id,
        task_id: r.task_id,
        provider: r.provider,
        model: r.model,
        actual_usage: {
          prompt_tokens: Number(r.prompt_tokens ?? 0),
          cached_tokens: Number(r.cached_tokens ?? 0),
          completion_tokens: Number(r.completion_tokens ?? 0),
          total_tokens: Number(r.total_tokens ?? 0),
        },
        provider_cost_usd: Number(r.provider_cost_usd ?? 0),
        provider_cost_farm: Number(r.provider_cost_farm ?? 0),
        service_fee_rate: Number(r.service_fee_rate ?? GROK_SERVICE_FEE_RATE),
        service_fee_farm: Number(r.service_fee_farm ?? 0),
        final_charge_farm: Number(r.final_charge_farm ?? 0),
        reservation_id: r.reservation_id,
        wallet_transaction_id: r.wallet_transaction_id,
        transaction_ref: r.transaction_ref,
        settlement_status: r.settlement_status,
        refund_status: r.refund_status,
        refunded_farm: Number(r.refunded_farm ?? 0),
        refund_reason: r.refund_reason,
        reconciliation_details: r.reconciliation_details,
        created_at: r.created_at,
      })),
    };
  }

  // ---------- Legacy /api/v1/ai/* post-call charge (preserved for backwards compat) ----------

  async charge(input: {
    userId: string;
    kind: 'chat' | 'voice';
    model: string;
    conversationId?: string | null;
    usages?: ProviderUsage[];
    audioSeconds?: number;
  }) {
    if (!this.enabled()) return null;
    const usages = input.usages ?? [];
    let usage: UsageCost;
    try {
      usage =
        input.kind === 'voice'
          ? this.sttCostUsd(input.model, input.audioSeconds ?? 0)
          : this.chatCostUsd(usages);
    } catch (e) {
      this.log.error(`Mkulima billing: ${(e as Error).message}`);
      return null;
    }
    if (!(usage.cost_usd > 0)) return null;
    try {
      const q = await this.quote(usage.cost_usd);
      const sum = (k: keyof ProviderUsage) =>
        usages.reduce((t, u) => t + Number(u[k] ?? 0), 0);
      return await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const txAny = tx as unknown as {
            wallets: Prisma.TransactionClient['wallets'];
            transactions: Prisma.TransactionClient['transactions'];
            ledger_entries: Prisma.TransactionClient['ledger_entries'];
            users: Prisma.TransactionClient['users'];
            mkulima_usage: { create: (a: unknown) => Promise<unknown> };
          };
          const w = await txAny.wallets.findFirst({
            where: { user_id: input.userId, is_active: true },
          });
          const platform = await this.platformWallet(txAny);
          const bal = Number(w?.balance ?? 0);
          const paid =
            w && !w.is_frozen ? round8(Math.min(bal, q.charge_farm)) : 0;
          const shortfall = round8(q.charge_farm - paid);
          const fee = round8(Math.min(q.margin_farm, paid));
          let ref: string | null = null;
          if (paid > 0 && w && platform) {
            const debit = await txAny.wallets.updateMany({
              where: { id: w.id, balance: { gte: paid } },
              data: { balance: { decrement: paid } },
            });
            if (debit.count !== 1) throw new Error('balance changed');
            await txAny.wallets.update({
              where: { id: platform.id },
              data: { balance: { increment: paid } },
            });
            const day = this.dayKey();
            ref = this.dailyRef(input.userId, day);
            const t = await txAny.transactions.upsert({
              where: { transaction_reference: ref },
              create: {
                transaction_reference: ref,
                sender_wallet_id: w.id,
                receiver_wallet_id: platform.id,
                transaction_type: 'mkulima_usage',
                status: 'pending',
                amount: paid,
                fee,
                net_amount: round8(paid - fee),
                currency: 'FARM',
                description: CUSTOMER_BILLING_DESCRIPTION,
                metadata: { kind: 'mkulima_usage', day },
              },
              update: {
                amount: { increment: paid },
                fee: { increment: fee },
                net_amount: { increment: round8(paid - fee) },
                updated_at: new Date(),
              },
            });
            if (t.status !== 'pending') throw new Error('day already settled');
            await txAny.ledger_entries.create({
              data: {
                transaction_id: t.id,
                wallet_id: w.id,
                entry_type: 'debit',
                amount: paid,
                balance_before: bal,
                balance_after: round8(bal - paid),
                description: CUSTOMER_BILLING_DESCRIPTION,
              },
            });
            const pb = Number(platform.balance ?? 0);
            await txAny.ledger_entries.create({
              data: {
                transaction_id: t.id,
                wallet_id: platform.id,
                entry_type: 'credit',
                amount: paid,
                balance_before: pb,
                balance_after: round8(pb + paid),
                description: CUSTOMER_BILLING_DESCRIPTION,
                category: 'mkulima_usage',
              },
            });
          }
          return txAny.mkulima_usage.create({
            data: {
              user_id: input.userId,
              conversation_id: input.conversationId ?? null,
              kind: input.kind,
              model: input.model,
              provider_calls: usages.length || 1,
              prompt_tokens: sum('prompt_tokens'),
              cached_tokens: sum('cached_tokens'),
              completion_tokens: sum('output_tokens'),
              audio_seconds: input.audioSeconds ?? 0,
              cost_source: usage.source,
              provider_cost_usd: usage.cost_usd,
              usd_kes_rate: q.usd_kes_rate,
              cost_farm: q.cost_farm,
              margin_farm: fee,
              charge_farm: q.charge_farm,
              transaction_ref: ref,
              status:
                shortfall > 0 ? (paid > 0 ? 'partial' : 'unpaid') : 'charged',
              shortfall_farm: shortfall,
            },
          });
        },
      );
    } catch (e) {
      this.log.error(`Mkulima billing failed: ${(e as Error).message}`);
      return null;
    }
  }

  @Cron('7 * * * *')
  async settleDaily(now = new Date()) {
    if (!this.enabled()) return { settled: 0 };
    const today = this.dayKey(now);
    const pending: { id: string; transaction_reference: string }[] =
      await this.prisma.transactions.findMany({
        where: {
          transaction_type:
            'mkulima_usage' as Prisma.Enumtransaction_typeFilter<'transactions'>,
          status: 'pending',
        },
        select: { id: true, transaction_reference: true },
        take: 1000,
      });
    const due = pending
      .filter((t) => {
        const day = /^MKAI-(\d{8})-/.exec(t.transaction_reference)?.[1];
        return !!day && day < today;
      })
      .map((t) => t.id);
    if (!due.length) return { settled: 0 };
    const r = await this.prisma.transactions.updateMany({
      where: { id: { in: due }, status: 'pending' },
      data: { status: 'completed', processed_at: now, updated_at: now },
    });
    return { settled: r.count };
  }

  private async platformWallet(tx: {
    users: Prisma.TransactionClient['users'];
  }) {
    const admin = await tx.users.findFirst({
      where: { role: 'super_admin', is_deleted: false },
      include: { wallets: { where: { is_active: true }, take: 1 } },
    });
    return admin?.wallets?.[0] ?? null;
  }

  async adminSummary(days = 30) {
    const since = new Date(Date.now() - days * 86400000);
    const where = { created_at: { gte: since } };
    const prismaAny = this.prisma as unknown as {
      mkulima_usage: {
        aggregate: (a: unknown) => Promise<{
          _sum: Record<string, unknown>;
          _count: { id: number };
        }>;
        findMany: (a: unknown) => Promise<unknown[]>;
      };
    };
    const agg = await prismaAny.mkulima_usage.aggregate({
      where,
      _sum: {
        provider_cost_usd: true,
        cost_farm: true,
        margin_farm: true,
        charge_farm: true,
        shortfall_farm: true,
        prompt_tokens: true,
        completion_tokens: true,
        audio_seconds: true,
      },
      _count: { id: true },
    });
    const recent = await prismaAny.mkulima_usage.findMany({
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    const n = (v: unknown) => Number(v ?? 0);
    return {
      enabled: this.enabled(),
      margin_pct: this.marginPct(),
      days,
      uses: agg._count.id,
      provider_cost_usd: n(agg._sum.provider_cost_usd),
      cost_farm: n(agg._sum.cost_farm),
      margin_farm: n(agg._sum.margin_farm),
      charged_farm: n(agg._sum.charge_farm),
      shortfall_farm: n(agg._sum.shortfall_farm),
      prompt_tokens: n(agg._sum.prompt_tokens),
      completion_tokens: n(agg._sum.completion_tokens),
      audio_seconds: n(agg._sum.audio_seconds),
      recent,
    };
  }

  /**
   * Default USD unit pricing fallbacks for Phase 3 non-text providers.
   * DB table `mk_provider_pricing` ALWAYS takes precedence when populated.
   * Kept strictly separate from Grok text token pricing.
   */
  static readonly PHASE3_UNIT_PRICING_FALLBACK: Record<
    string,
    { unitCostUsd: number; serviceFeeRate: number }
  > = {
    'xai-image:grok-2-image': { unitCostUsd: 0.07, serviceFeeRate: 0.2 },
    'xai-video:grok-imagine-video': { unitCostUsd: 0.5, serviceFeeRate: 0.2 },
    'xai-voice-realtime:grok-voice-realtime': {
      unitCostUsd: 0.05,
      serviceFeeRate: 0.2,
    },
    'xai-search:grok-live-search': { unitCostUsd: 0.005, serviceFeeRate: 0.2 },
  };

  /**
   * Resolve separate per-unit pricing for non-text Phase 3 providers
   * (image, video, realtime voice, live search) from `mk_provider_pricing`.
   */
  async resolveProviderUnitPrice(
    provider: string,
    model: string,
  ): Promise<{
    unitCostUsd: number;
    serviceFeeRate: number;
    source: 'db_pricing' | 'price_table';
  } | null> {
    const resolved = await this.resolveModelPrice(model, provider);
    if (resolved) {
      const unitCost =
        resolved.price.output > 0
          ? resolved.price.output
          : resolved.price.input;
      return {
        unitCostUsd: unitCost,
        serviceFeeRate: resolved.serviceFeeRate,
        source: resolved.source,
      };
    }
    const fallback =
      MkulimaBillingService.PHASE3_UNIT_PRICING_FALLBACK[
        `${provider}:${model}`
      ];
    if (fallback) {
      return { ...fallback, source: 'price_table' };
    }
    return null;
  }

  /**
   * Settle a prepaid reservation using a direct USD provider cost (image, video,
   * realtime voice, live search). Uses the exact same atomic FARM Wallet ledger
   * settlement, unused-fund release, idempotency, and "Mkulima Usage Fees"
   * customer-facing description while preserving internal provider/model separation.
   */
  async settleDirectCostReservation(input: {
    reservationId: string;
    userId: string;
    provider: string;
    model: string;
    costUsd: number;
    serviceFeeRate?: number;
    costSource?: UsageCost['source'];
    conversationId?: string | null;
    taskId?: string | null;
    reconciliationDetails?: Record<string, unknown>;
  }): Promise<SettlementResult> {
    const costUsd = Math.max(0, Number(input.costUsd ?? 0));
    const unitInfo = await this.resolveProviderUnitPrice(
      input.provider,
      input.model,
    );
    const feeRate =
      input.serviceFeeRate ?? unitInfo?.serviceFeeRate ?? GROK_SERVICE_FEE_RATE;
    const costSource: UsageCost['source'] =
      input.costSource ?? unitInfo?.source ?? 'db_pricing';
    const q = await this.quote(costUsd, feeRate);

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_wallet_reservations: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          updateMany: (a: unknown) => Promise<{ count: number }>;
          update: (a: unknown) => Promise<Record<string, unknown>>;
        };
        mk_billing_records: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          create: (a: unknown) => Promise<Record<string, unknown>>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        transactions: Prisma.TransactionClient['transactions'];
        ledger_entries: Prisma.TransactionClient['ledger_entries'];
        users: Prisma.TransactionClient['users'];
        $executeRaw?: (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
      };

      const res = await txAny.mk_wallet_reservations.findUnique({
        where: { id: input.reservationId },
      });
      if (!res) {
        throw new NotFoundException('Wallet reservation not found');
      }
      if (String(res.user_id) !== input.userId) {
        throw new ForbiddenException('Reservation does not belong to user');
      }

      if (res.status === 'settled') {
        const existingRec = await txAny.mk_billing_records.findUnique({
          where: { reservation_id: input.reservationId },
        });
        if (existingRec) {
          return {
            record: existingRec,
            customer_receipt: toCustomerBillingItem(existingRec),
            already_settled: true,
          };
        }
      }

      const now = new Date();
      const claimed = await txAny.mk_wallet_reservations.updateMany({
        where: { id: input.reservationId, status: 'reserved' },
        data: { status: 'settled', settled_at: now, updated_at: now },
      });
      if (claimed.count !== 1) {
        const existingRec = await txAny.mk_billing_records.findUnique({
          where: { reservation_id: input.reservationId },
        });
        if (existingRec) {
          return {
            record: existingRec,
            customer_receipt: toCustomerBillingItem(existingRec),
            already_settled: true,
          };
        }
        throw new ConflictException(
          `Reservation ${input.reservationId} cannot be settled (status: ${String(res.status)})`,
        );
      }

      const reservedFarm = round8(Number(res.reserved_farm));
      const fullChargeFarm = round8(q.charge_farm);
      const settledFarm = round8(Math.min(reservedFarm, fullChargeFarm));
      const releasedFarm = round8(Math.max(0, reservedFarm - settledFarm));
      const overrunFarm = round8(Math.max(0, fullChargeFarm - reservedFarm));

      const serviceFeeFarm =
        overrunFarm > 0
          ? round8((settledFarm * feeRate) / (1 + feeRate))
          : q.margin_farm;
      const providerCostSettledFarm = round8(settledFarm - serviceFeeFarm);

      const wallet = await txAny.wallets.findFirst({
        where: { id: String(res.wallet_id) },
      });
      const platform = await this.platformWallet(txAny);
      const balBefore = Number(wallet?.balance ?? 0);

      if (wallet) {
        if (typeof txAny.$executeRaw === 'function') {
          await txAny.$executeRaw`
            UPDATE wallets
            SET balance = GREATEST(0, COALESCE(balance, 0) - ${settledFarm}),
                locked_balance = GREATEST(0, COALESCE(locked_balance, 0) - ${reservedFarm}),
                updated_at = NOW()
            WHERE id = ${wallet.id}::uuid
          `;
        } else {
          await txAny.wallets.update({
            where: { id: wallet.id },
            data: {
              balance: { decrement: settledFarm },
              locked_balance: { decrement: reservedFarm },
              updated_at: now,
            },
          });
        }
      }

      const receiptNumber = `MKU-${this.dayKey(now)}-${randomUUID().slice(0, 8).toUpperCase()}`;
      const txRef = `MKU-TX-${randomUUID().replace(/-/g, '').slice(0, 20).toUpperCase()}`;
      let walletTxId: string | null = null;

      if (settledFarm > 0 && wallet && platform) {
        const pb = Number(platform.balance ?? 0);
        await txAny.wallets.update({
          where: { id: platform.id },
          data: { balance: { increment: settledFarm }, updated_at: now },
        });

        const txRow = await txAny.transactions.create({
          data: {
            transaction_reference: txRef,
            sender_wallet_id: wallet.id,
            receiver_wallet_id: platform.id,
            transaction_type: 'mkulima_usage',
            status: 'completed',
            amount: settledFarm,
            fee: serviceFeeFarm,
            net_amount: providerCostSettledFarm,
            currency: 'FARM',
            description: CUSTOMER_BILLING_DESCRIPTION,
            metadata: {
              kind: 'mkulima_usage',
              receipt_number: receiptNumber,
              reservation_id: input.reservationId,
            },
            processed_at: now,
          },
        });
        walletTxId = txRow.id;

        await txAny.ledger_entries.create({
          data: {
            transaction_id: txRow.id,
            wallet_id: wallet.id,
            entry_type: 'debit',
            amount: settledFarm,
            balance_before: balBefore,
            balance_after: round8(Math.max(0, balBefore - settledFarm)),
            description: CUSTOMER_BILLING_DESCRIPTION,
          },
        });
        await txAny.ledger_entries.create({
          data: {
            transaction_id: txRow.id,
            wallet_id: platform.id,
            entry_type: 'credit',
            amount: settledFarm,
            balance_before: pb,
            balance_after: round8(pb + settledFarm),
            description: CUSTOMER_BILLING_DESCRIPTION,
            category: 'mkulima_usage',
          },
        });
      }

      await txAny.mk_wallet_reservations.update({
        where: { id: input.reservationId },
        data: {
          settled_farm: settledFarm,
          released_farm: releasedFarm,
          updated_at: now,
        },
      });

      const record = await txAny.mk_billing_records.create({
        data: {
          receipt_number: receiptNumber,
          user_id: input.userId,
          conversation_id:
            input.conversationId ??
            (res.conversation_id ? asStr(res.conversation_id) : null),
          task_id: input.taskId ?? (res.task_id ? asStr(res.task_id) : null),
          reservation_id: input.reservationId,
          wallet_transaction_id: walletTxId,
          transaction_ref: walletTxId ? txRef : null,
          provider: input.provider,
          model: input.model,
          prompt_tokens: 0,
          cached_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          cost_source: costSource,
          provider_cost_usd: costUsd,
          usd_kes_rate: q.usd_kes_rate,
          provider_cost_farm: q.cost_farm,
          service_fee_rate: feeRate,
          service_fee_farm: serviceFeeFarm,
          final_charge_farm: settledFarm,
          customer_description: CUSTOMER_BILLING_DESCRIPTION,
          settlement_status: 'settled',
          refund_status: 'none',
          refunded_farm: 0,
          reconciliation_details: {
            reserved_farm: reservedFarm,
            released_farm: releasedFarm,
            overrun_farm: overrunFarm,
            ...(input.reconciliationDetails ?? {}),
          },
        },
      });

      return {
        record,
        customer_receipt: toCustomerBillingItem(record),
        already_settled: false,
      };
    });
  }

  /**
   * Atomically extend an active reservation for continuous-usage operations
   * such as Call Mkulima real-time voice sessions. Checks available wallet
   * balance and spending limits; returns `extended: false` when funds cannot
   * be secured so the caller can pause/end the session cleanly.
   */
  async extendReservation(input: {
    reservationId: string;
    userId: string;
    additionalFarm: number;
    extendTtlMs?: number;
  }): Promise<{
    extended: boolean;
    reserved_farm: number;
    available_balance_farm: number;
    reason?: string;
  }> {
    const additional = round8(
      Math.max(0.01, Number(input.additionalFarm ?? 0)),
    );
    const ttlMs = input.extendTtlMs ?? this.reservationTtlMs();

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const txAny = tx as unknown as {
        mk_wallet_reservations: {
          findUnique: (a: unknown) => Promise<Record<string, unknown> | null>;
          update: (a: unknown) => Promise<Record<string, unknown>>;
        };
        mk_spending_limits: {
          findUnique: (a: unknown) => Promise<{
            per_operation_limit_farm: unknown;
            daily_limit_farm: unknown;
            monthly_limit_farm: unknown;
          } | null>;
        };
        wallets: Prisma.TransactionClient['wallets'];
        $executeRaw?: (
          strings: TemplateStringsArray,
          ...values: unknown[]
        ) => Promise<number>;
      };

      const res = await txAny.mk_wallet_reservations.findUnique({
        where: { id: input.reservationId },
      });
      if (
        !res ||
        String(res.user_id) !== input.userId ||
        res.status !== 'reserved'
      ) {
        return {
          extended: false,
          reserved_farm: Number(res?.reserved_farm ?? 0),
          available_balance_farm: 0,
          reason: 'Reservation is no longer active.',
        };
      }

      const wallet = await txAny.wallets.findFirst({
        where: { id: String(res.wallet_id), is_active: true },
      });
      const currentReserved = round8(Number(res.reserved_farm));
      const balance = round8(Number(wallet?.balance ?? 0));
      const locked = round8(Number(wallet?.locked_balance ?? 0));
      const available = round8(Math.max(0, balance - locked));

      if (!wallet || wallet.is_frozen || available < additional) {
        return {
          extended: false,
          reserved_farm: currentReserved,
          available_balance_farm: available,
          reason: LOW_BALANCE_MESSAGE,
        };
      }

      const limits = await txAny.mk_spending_limits.findUnique({
        where: { user_id: input.userId },
      });
      if (
        limits?.per_operation_limit_farm !== null &&
        limits?.per_operation_limit_farm !== undefined &&
        currentReserved + additional > Number(limits.per_operation_limit_farm)
      ) {
        return {
          extended: false,
          reserved_farm: currentReserved,
          available_balance_farm: available,
          reason: 'Session reached your per-operation spending limit.',
        };
      }

      const now = new Date();
      if (typeof txAny.$executeRaw === 'function') {
        const updatedRows = await txAny.$executeRaw`
          UPDATE wallets
          SET locked_balance = COALESCE(locked_balance, 0) + ${additional},
              updated_at = NOW()
          WHERE id = ${wallet.id}::uuid
            AND is_active = true
            AND COALESCE(is_frozen, false) = false
            AND (COALESCE(balance, 0) - COALESCE(locked_balance, 0)) >= ${additional}
        `;
        if (!updatedRows) {
          return {
            extended: false,
            reserved_farm: currentReserved,
            available_balance_farm: available,
            reason: LOW_BALANCE_MESSAGE,
          };
        }
      } else {
        await txAny.wallets.update({
          where: { id: wallet.id },
          data: {
            locked_balance: { increment: additional },
            updated_at: now,
          },
        });
      }

      const newReserved = round8(currentReserved + additional);
      await txAny.mk_wallet_reservations.update({
        where: { id: input.reservationId },
        data: {
          reserved_farm: newReserved,
          expires_at: new Date(now.getTime() + ttlMs),
          updated_at: now,
        },
      });

      return {
        extended: true,
        reserved_farm: newReserved,
        available_balance_farm: round8(Math.max(0, available - additional)),
      };
    });
  }
}
