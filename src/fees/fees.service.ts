import {
  DEPOSIT_FEE_KEY,
  depositFeeEnabledFor,
  isDepositMethod,
  quoteDeposit,
} from './deposit-fee';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import {
  computeFee,
  creditPlatformInTx,
  creditWalletInTx,
  defaultPercent,
  FEE_KEYS,
  FeeKey,
  FeeRule,
} from './fee-defaults';

import {
  FeeContext,
  ScopedFeeRule,
  activeVersion,
  matchRule,
} from './fee-versions';

const TTL_MS = 30_000;

@Injectable()
export class FeesService {
  private readonly logger = new Logger(FeesService.name);
  private cache: {
    at: number;
    rules: Map<FeeKey, FeeRule>;
    version: { id: string; rules: ScopedFeeRule[] } | null;
  } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  invalidate() {
    this.cache = null;
  }

  async rules(): Promise<Map<FeeKey, FeeRule>> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS)
      return this.cache.rules;
    const map = new Map<FeeKey, FeeRule>();
    let rows: any[] = [];
    try {
      rows = await this.prisma.fee_configurations.findMany({
        where: { transaction_type: { in: [...FEE_KEYS] }, is_active: true },
        orderBy: { created_at: 'desc' },
      });
    } catch (e) {
      this.logger.warn(`Fee table unavailable, using defaults: ${String(e)}`);
    }
    for (const key of FEE_KEYS) {
      const row = rows.find((r) => r.transaction_type === key);
      if (row) {
        map.set(key, {
          key,
          percent: Number(row.percentage_fee ?? 0),
          flat: Number(row.flat_fee ?? 0),
          min: Number(row.minimum_fee ?? 0),
          max: Number(row.maximum_fee ?? 0),
          source: 'db',
          label: row.label,
          payer: row.payer,
          destination_wallet_id: row.destination_wallet_id,
        });
      } else {
        const d = defaultPercent(key);
        map.set(key, {
          key,
          percent: d.v,
          flat: 0,
          min: 0,
          max: 0,
          source: d.src,
          destination_wallet_id:
            key === 'project_listing'
              ? process.env.CONSOLIDATION_FUND_WALLET_ID || null
              : null,
        });
      }
    }
    // Fee engine v2: an approved version in force overrides the global
    // (unscoped) rules. No approved version = rates unchanged.
    const v = await this.currentVersion();
    if (v) {
      for (const r of v.rules) {
        if (r.provider || r.country || r.currency) continue;
        const base = map.get(r.key);
        map.set(r.key, {
          key: r.key,
          percent: r.percent,
          flat: r.flat ?? 0,
          min: r.min ?? 0,
          max: r.max ?? 0,
          source: 'version',
          version_id: v.id,
          label: base?.label,
          payer: base?.payer,
          destination_wallet_id: base?.destination_wallet_id ?? null,
        });
      }
    }
    this.cache = { at: Date.now(), rules: map, version: v };
    return map;
  }

  /** Approved fee version in force now (promo first), or null. */
  async currentVersion(): Promise<{
    id: string;
    rules: ScopedFeeRule[];
  } | null> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS)
      return this.cache.version;
    try {
      const now = new Date();
      const rows = await this.prisma.fee_config_versions.findMany({
        where: {
          status: 'approved',
          effective_from: { lte: now },
          OR: [{ effective_to: null }, { effective_to: { gt: now } }],
        },
        take: 20,
      });
      const v = activeVersion(rows, now);
      return v
        ? {
            id: v.id,
            rules: Array.isArray(v.rules)
              ? (v.rules as unknown as ScopedFeeRule[])
              : [],
          }
        : null;
    } catch (e) {
      this.logger.warn(`Fee versions unavailable: ${String(e)}`);
      return null;
    }
  }

  /** Fee with provider/country/currency rules from the version in force. */
  async feeFor(key: FeeKey, amount: number, ctx: FeeContext = {}, dp = 2) {
    await this.rules();
    const v = this.cache?.version ?? null;
    const scoped = v ? matchRule(v.rules, key, ctx) : null;
    const rule: FeeRule =
      scoped && (scoped.provider || scoped.country || scoped.currency)
        ? {
            key,
            percent: scoped.percent,
            flat: scoped.flat ?? 0,
            min: scoped.min ?? 0,
            max: scoped.max ?? 0,
            source: 'version',
            version_id: v?.id ?? null,
          }
        : await this.rule(key);
    return {
      fee: computeFee(rule, amount, dp),
      rule,
      version_id: v?.id ?? null,
    };
  }

  async rule(key: FeeKey): Promise<FeeRule> {
    return (await this.rules()).get(key)!;
  }

  async fee(key: FeeKey, amount: number, dp = 2): Promise<number> {
    return computeFee(await this.rule(key), amount, dp);
  }

  /** Public schedule for apps: rates only, no wallet ids. */
  /** Fee shown before a deposit; credit = net. Fee 0 while the flag is off. */
  async depositQuote(method: string, gross: number, dp = 2) {
    if (!isDepositMethod(method)) {
      throw new BadRequestException('Unknown deposit method.');
    }
    const key = DEPOSIT_FEE_KEY[method];
    const rule = await this.rule(key);
    return quoteDeposit(
      method,
      gross,
      depositFeeEnabledFor(method, process.env),
      (a) => computeFee(rule, a, dp),
      rule.percent,
    );
  }

  async publicSchedule() {
    const rules = await this.rules();
    return {
      data: [...rules.values()].map((r) => ({
        key: r.key,
        label: r.label ?? r.key,
        percent: r.percent,
        flat: r.flat,
        min: r.min,
        max: r.max,
        payer: r.payer ?? null,
      })),
    };
  }

  async quote(key: string, amount: number, ctx: FeeContext = {}) {
    if (!(FEE_KEYS as readonly string[]).includes(key))
      throw new BadRequestException('Unknown fee type');
    if (!Number.isFinite(amount) || amount <= 0)
      throw new BadRequestException('Amount must be positive');
    const {
      fee,
      rule: r,
      version_id,
    } = await this.feeFor(key as FeeKey, amount, ctx);
    return { data: { key, amount, percent: r.percent, fee, version_id } };
  }

  creditPlatformInTx(
    tx: any,
    amount: number,
    description: string,
    transactionId?: string,
  ) {
    return creditPlatformInTx(tx, amount, description, transactionId);
  }

  creditWalletInTx(
    tx: any,
    walletId: string,
    amount: number,
    description: string,
    transactionId?: string,
  ) {
    return creditWalletInTx(tx, walletId, amount, description, transactionId);
  }
}
