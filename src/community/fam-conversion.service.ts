import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { randomUUID } from 'crypto';

const num = (v: unknown) => Number(v ?? 0);

@Injectable()
export class FamConversionService {
  private readonly logger = new Logger(FamConversionService.name);

  constructor(private readonly prisma: PrismaService) {}

  private async audit(
    actorUserId: string,
    action: string,
    entityType: string,
    entityId: string | null,
    before: unknown,
    after: unknown,
  ) {
    const j = (v: unknown) =>
      v == null
        ? Prisma.JsonNull
        : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue);
    const uuid = /^[0-9a-f-]{36}$/i;
    await this.prisma.audit_logs.create({
      data: {
        user_id: actorUserId,
        action: `fam_conversion.${action}`,
        entity_type: entityType,
        entity_id: entityId && uuid.test(entityId) ? entityId : null,
        old_values: j(before),
        new_values: j(after),
      },
    });
  }

  private async notify(
    userId: string,
    title: string,
    message: string,
    metadata?: Record<string, unknown>,
  ) {
    try {
      await this.prisma.notifications.create({
        data: {
          user_id: userId,
          type: 'transaction',
          title: title.slice(0, 200),
          body: message.slice(0, 1000),
          metadata: (metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    } catch (e) {
      this.logger.warn(`Conversion notification skipped: ${String(e)}`);
    }
  }

  async getAuthoritativeAllocation() {
    const row = await this.prisma.community_fam_allocations.findUnique({
      where: { code: 'default' },
    });
    if (!row) {
      const grouped = await this.prisma.community_rewards.groupBy({
        by: ['status'],
        _sum: { amount_fam: true },
      });
      const distributed = grouped
        .filter((g) => g.status === 'approved' || g.status === 'paid')
        .reduce((s, g) => s + num(g._sum.amount_fam), 0);
      const pending = grouped
        .filter((g) => g.status === 'pending')
        .reduce((s, g) => s + num(g._sum.amount_fam), 0);
      return {
        configured: false,
        total_fam: 0,
        reserved_fam: pending,
        distributed_fam: distributed,
        remaining_fam: 0,
      };
    }
    const total = num(row.total_fam);
    const reserved = num(row.reserved_fam);
    const distributed = num(row.distributed_fam);
    const remaining = Math.max(
      0,
      Number((total - reserved - distributed).toFixed(6)),
    );
    return {
      configured: true,
      total_fam: total,
      reserved_fam: reserved,
      distributed_fam: distributed,
      remaining_fam: remaining,
      updated_at: row.updated_at,
    };
  }

  async getCurrentLiquidityBalance(
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    const latest = await client.fam_conversion_liquidity_records.findFirst({
      orderBy: { created_at: 'desc' },
      select: { balance_after_farm: true },
    });
    return Math.max(0, num(latest?.balance_after_farm));
  }

  async getConversionConfig() {
    const config = await this.prisma.fam_conversion_config.findUnique({
      where: { code: 'default' },
    });
    const activeRate = await this.prisma.fam_conversion_rate_versions.findFirst(
      {
        where: { is_active: true },
        orderBy: { version_number: 'desc' },
      },
    );
    const liquidity = await this.getCurrentLiquidityBalance();
    return {
      conversion_enabled: Boolean(config?.conversion_enabled),
      min_fam: num(config?.min_fam ?? 10),
      max_fam: num(config?.max_fam ?? 50000),
      daily_user_cap_fam: num(config?.daily_user_cap_fam ?? 100000),
      fee_bps: config?.fee_bps ?? activeRate?.fee_bps ?? 0,
      quote_ttl_seconds: config?.quote_ttl_seconds ?? 300,
      settlement_mode: config?.settlement_mode ?? 'ledger_internal',
      paused_reason: config?.paused_reason ?? null,
      active_rate: activeRate
        ? {
            id: activeRate.id,
            version_number: activeRate.version_number,
            fam_to_farm_rate: num(activeRate.fam_to_farm_rate),
            fee_bps: activeRate.fee_bps,
            effective_from: activeRate.effective_from,
          }
        : null,
      liquidity_available_farm: liquidity,
    };
  }

  async getUserEligibleFam(
    userId: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const [rewards, converted] = await Promise.all([
      client.community_rewards.groupBy({
        by: ['status'],
        where: { user_id: userId },
        _sum: { amount_fam: true },
      }),
      client.fam_conversion_transactions.aggregate({
        where: { user_id: userId, status: { in: ['pending', 'completed'] } },
        _sum: { fam_amount: true },
      }),
    ]);

    const byStatus: Record<string, number> = {
      pending: 0,
      approved: 0,
      paid: 0,
      rejected: 0,
      disputed: 0,
    };
    for (const r of rewards) byStatus[r.status] = num(r._sum.amount_fam);

    const earnedApproved = byStatus.approved;
    const waitingForReview = byStatus.pending + byStatus.disputed;
    const creditedTotal = Number(
      (byStatus.approved + byStatus.paid).toFixed(6),
    );
    const convertedTotal = num(converted._sum.fam_amount);
    const availableToConvert = Math.max(
      0,
      Number((creditedTotal - convertedTotal).toFixed(6)),
    );

    return {
      earned_approved_fam: earnedApproved,
      waiting_for_review_fam: waitingForReview,
      fam_rewards_credited: creditedTotal,
      fam_converted_to_farm_coin: convertedTotal,
      available_to_convert_fam: availableToConvert,
    };
  }

  async getMemberRewardsSummary(userId: string) {
    const [balances, referrals, history, allocation, conversionStatus] =
      await Promise.all([
        this.getUserEligibleFam(userId),
        this.prisma.users.count({ where: { referred_by: userId } }),
        this.prisma.community_rewards.findMany({
          where: { user_id: userId },
          orderBy: { created_at: 'desc' },
          take: 100,
        }),
        this.getAuthoritativeAllocation(),
        this.getConversionConfig(),
      ]);

    return {
      data: {
        ...balances,
        people_referred: referrals,
        reward_history: history.map((r) => ({
          id: r.id,
          activity_code: r.activity_code,
          campaign_id: r.campaign_id,
          amount_fam: num(r.amount_fam),
          status: r.status,
          note: r.note,
          created_at: r.created_at,
        })),
        allocation,
        conversion: {
          enabled: conversionStatus.conversion_enabled,
          paused_reason: conversionStatus.paused_reason,
          min_fam: conversionStatus.min_fam,
          max_fam: conversionStatus.max_fam,
          daily_user_cap_fam: conversionStatus.daily_user_cap_fam,
          fee_bps: conversionStatus.fee_bps,
          rate_fam_to_farm:
            conversionStatus.active_rate?.fam_to_farm_rate ?? null,
          liquidity_ready: conversionStatus.liquidity_available_farm > 0,
        },
      },
    };
  }

  async createQuote(userId: string, famAmountRaw: number) {
    const famAmount = Number(famAmountRaw);
    if (!Number.isFinite(famAmount) || famAmount <= 0) {
      throw new BadRequestException('FAM amount must be greater than 0.');
    }

    const cfg = await this.getConversionConfig();
    if (!cfg.conversion_enabled) {
      throw new BadRequestException(
        cfg.paused_reason ||
          'FAM to FARM Coin conversion is currently disabled or temporarily unavailable.',
      );
    }
    if (!cfg.active_rate || cfg.active_rate.fam_to_farm_rate <= 0) {
      throw new BadRequestException(
        'No authorised FAM conversion rate is currently active.',
      );
    }
    if (famAmount < cfg.min_fam) {
      throw new BadRequestException(
        `Minimum conversion amount is ${cfg.min_fam} FAM.`,
      );
    }
    if (famAmount > cfg.max_fam) {
      throw new BadRequestException(
        `Maximum single conversion amount is ${cfg.max_fam} FAM.`,
      );
    }

    // Check daily user cap
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const dailyUsed = await this.prisma.fam_conversion_transactions.aggregate({
      where: {
        user_id: userId,
        status: { in: ['pending', 'completed'] },
        created_at: { gte: since24h },
      },
      _sum: { fam_amount: true },
    });
    if (num(dailyUsed._sum.fam_amount) + famAmount > cfg.daily_user_cap_fam) {
      throw new BadRequestException(
        `Daily conversion cap of ${cfg.daily_user_cap_fam} FAM would be exceeded.`,
      );
    }

    // Verify approved & unconverted FAM (pending rewards are excluded!)
    const balances = await this.getUserEligibleFam(userId);
    if (famAmount > balances.available_to_convert_fam) {
      throw new BadRequestException(
        'Insufficient eligible approved FAM balance. Pending rewards cannot be converted.',
      );
    }

    const rate = cfg.active_rate.fam_to_farm_rate;
    const feeBps = cfg.fee_bps ?? cfg.active_rate.fee_bps ?? 0;
    const grossFarm = Number((famAmount * rate).toFixed(8));
    const feeFarm = Number(((grossFarm * feeBps) / 10000).toFixed(8));
    const netFarm = Number((grossFarm - feeFarm).toFixed(8));

    if (netFarm <= 0) {
      throw new BadRequestException(
        'Calculated FARM Coin output must be greater than 0.',
      );
    }

    if (cfg.liquidity_available_farm < netFarm) {
      throw new BadRequestException(
        'FARM Coin conversion liquidity is temporarily unavailable. Please try again later.',
      );
    }

    const expiresAt = new Date(Date.now() + cfg.quote_ttl_seconds * 1000);
    const quote = await this.prisma.fam_conversion_quotes.create({
      data: {
        user_id: userId,
        rate_version_id: cfg.active_rate.id,
        fam_amount: famAmount,
        rate_fam_to_farm: rate,
        gross_farm_amount: grossFarm,
        fee_bps: feeBps,
        fee_farm_amount: feeFarm,
        net_farm_amount: netFarm,
        status: 'active',
        expires_at: expiresAt,
      },
    });

    return {
      data: {
        quote_id: quote.id,
        rate_version_id: quote.rate_version_id,
        fam_amount: num(quote.fam_amount),
        rate_fam_to_farm: num(quote.rate_fam_to_farm),
        gross_farm_amount: num(quote.gross_farm_amount),
        fee_bps: quote.fee_bps,
        fee_farm_amount: num(quote.fee_farm_amount),
        net_farm_amount: num(quote.net_farm_amount),
        expires_at: quote.expires_at,
        settlement_mode: cfg.settlement_mode,
        disclosed_summary: `Convert ${num(quote.fam_amount)} FAM at ${num(quote.rate_fam_to_farm)} FARM/FAM (fee ${num(quote.fee_farm_amount)} FARM) to receive ${num(quote.net_farm_amount)} FARM Coin.`,
      },
    };
  }

  async executeConversion(
    userId: string,
    input: {
      quote_id: string;
      idempotency_key: string;
      confirmed: boolean;
    },
  ) {
    if (input.confirmed !== true) {
      throw new BadRequestException(
        'Explicit confirmation (confirmed: true) is required before executing conversion.',
      );
    }
    const idemKey = input.idempotency_key?.trim().slice(0, 128);
    if (!idemKey) {
      throw new BadRequestException('idempotency_key is required.');
    }

    // Idempotency protection: duplicate request returns existing transaction without double-converting
    const existing = await this.prisma.fam_conversion_transactions.findUnique({
      where: { idempotency_key: idemKey },
    });
    if (existing) {
      if (existing.user_id !== userId) {
        throw new ForbiddenException(
          'Idempotency key belongs to another user.',
        );
      }
      return {
        data: {
          ...existing,
          fam_amount: num(existing.fam_amount),
          rate_fam_to_farm: num(existing.rate_fam_to_farm),
          fee_farm_amount: num(existing.fee_farm_amount),
          net_farm_amount: num(existing.net_farm_amount),
          deduplicated: true,
        },
      };
    }

    const famDebitRef = `FAM-DEB-${randomUUID().slice(0, 12).toUpperCase()}`;
    const farmCreditRef = `FARM-CRD-${randomUUID().slice(0, 12).toUpperCase()}`;

    const txResult = await this.prisma.$transaction(async (tx) => {
      const cfg = await tx.fam_conversion_config.findUnique({
        where: { code: 'default' },
      });
      if (!cfg?.conversion_enabled) {
        throw new BadRequestException(
          'FAM to FARM Coin conversion is currently disabled.',
        );
      }

      const quote = await tx.fam_conversion_quotes.findUnique({
        where: { id: input.quote_id },
      });
      if (!quote || quote.user_id !== userId) {
        throw new NotFoundException('Conversion quote not found.');
      }
      if (quote.status !== 'active') {
        throw new BadRequestException(
          'Conversion quote has already been used or cancelled.',
        );
      }
      if (quote.expires_at <= new Date()) {
        await tx.fam_conversion_quotes.update({
          where: { id: quote.id },
          data: { status: 'expired' },
        });
        throw new BadRequestException(
          'Conversion quote has expired. Please request a fresh quote.',
        );
      }

      // Re-verify user eligible FAM inside the transaction
      const balances = await this.getUserEligibleFam(userId, tx);
      const famAmount = num(quote.fam_amount);
      if (famAmount > balances.available_to_convert_fam) {
        throw new BadRequestException(
          'Insufficient eligible approved FAM balance.',
        );
      }

      // Re-verify treasury liquidity inside the transaction (never allow negative balance)
      const currentLiquidity = await this.getCurrentLiquidityBalance(tx);
      const netFarm = num(quote.net_farm_amount);
      if (currentLiquidity < netFarm) {
        throw new BadRequestException(
          'Insufficient treasury liquidity for this conversion.',
        );
      }

      // Consume quote
      const consumed = await tx.fam_conversion_quotes.updateMany({
        where: { id: quote.id, status: 'active' },
        data: { status: 'consumed' },
      });
      if (consumed.count !== 1) {
        throw new BadRequestException('Conversion quote was already consumed.');
      }

      // Find user's FARM Wallet
      const wallet = await tx.wallets.findFirst({
        where: { user_id: userId },
        orderBy: { created_at: 'asc' },
      });
      if (!wallet) {
        throw new BadRequestException(
          'No FARM Wallet found for this user to receive FARM Coin.',
        );
      }

      // 1. Debit treasury liquidity (verified non-negative)
      const newLiquidity = Number((currentLiquidity - netFarm).toFixed(8));
      await tx.fam_conversion_liquidity_records.create({
        data: {
          entry_type: 'conversion_debit',
          amount_farm: -netFarm,
          balance_after_farm: newLiquidity,
          reference: famDebitRef,
          note: `FAM conversion debit for user ${userId}`,
          actor_user_id: userId,
        },
      });

      // 2. Credit FARM Coin to user's existing FARM Wallet & transactions ledger
      const walletTx = await tx.transactions.create({
        data: {
          transaction_reference: farmCreditRef,
          receiver_wallet_id: wallet.id,
          transaction_type: 'conversion',
          status:
            cfg.settlement_mode === 'ledger_internal' ? 'completed' : 'pending',
          amount: netFarm,
          fee: num(quote.fee_farm_amount),
          net_amount: netFarm,
          currency: 'FARM',
          exchange_rate: num(quote.rate_fam_to_farm),
          description: `FAM to FARM Coin conversion (${famAmount} FAM)`,
        },
      });

      if (cfg.settlement_mode === 'ledger_internal') {
        await tx.wallets.update({
          where: { id: wallet.id },
          data: {
            balance: { increment: netFarm },
          },
        });
      }

      // 3. Record authoritative conversion transaction tying FAM debit & FARM Coin credit
      const convTx = await tx.fam_conversion_transactions.create({
        data: {
          user_id: userId,
          quote_id: quote.id,
          idempotency_key: idemKey,
          fam_amount: famAmount,
          rate_fam_to_farm: num(quote.rate_fam_to_farm),
          fee_farm_amount: num(quote.fee_farm_amount),
          net_farm_amount: netFarm,
          fam_debit_reference: famDebitRef,
          farm_credit_reference: farmCreditRef,
          wallet_transaction_id: walletTx.id,
          status:
            cfg.settlement_mode === 'ledger_internal' ? 'completed' : 'pending',
          settlement_status:
            cfg.settlement_mode === 'ledger_internal' ? 'confirmed' : 'pending',
        },
      });

      return convTx;
    });

    await this.audit(
      userId,
      'conversion_executed',
      'fam_conversion_transaction',
      txResult.id,
      null,
      {
        fam_amount: num(txResult.fam_amount),
        net_farm_amount: num(txResult.net_farm_amount),
        fam_debit_reference: txResult.fam_debit_reference,
        farm_credit_reference: txResult.farm_credit_reference,
        status: txResult.status,
      },
    );

    await this.notify(
      userId,
      'FAM Conversion Complete',
      `Converted ${num(txResult.fam_amount)} FAM to ${num(txResult.net_farm_amount)} FARM Coin (Ref: ${txResult.farm_credit_reference}).`,
      {
        conversion_id: txResult.id,
        farm_credit_reference: txResult.farm_credit_reference,
      },
    );

    return {
      data: {
        ...txResult,
        fam_amount: num(txResult.fam_amount),
        rate_fam_to_farm: num(txResult.rate_fam_to_farm),
        fee_farm_amount: num(txResult.fee_farm_amount),
        net_farm_amount: num(txResult.net_farm_amount),
        deduplicated: false,
      },
    };
  }

  async listUserConversions(userId: string) {
    const rows = await this.prisma.fam_conversion_transactions.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    return {
      data: rows.map((r) => ({
        ...r,
        fam_amount: num(r.fam_amount),
        rate_fam_to_farm: num(r.rate_fam_to_farm),
        fee_farm_amount: num(r.fee_farm_amount),
        net_farm_amount: num(r.net_farm_amount),
      })),
    };
  }

  // ==========================================================================
  // Admin Finance Controls (Authoritative Allocation, Rates, Liquidity, Toggle)
  // ==========================================================================

  async adminUpdateAllocation(
    adminUserId: string,
    input: { total_fam: number; note?: string },
  ) {
    const total = Number(input.total_fam);
    if (!Number.isFinite(total) || total < 0) {
      throw new BadRequestException('total_fam must be a non-negative number.');
    }
    const before = await this.prisma.community_fam_allocations.findUnique({
      where: { code: 'default' },
    });
    const updated = await this.prisma.community_fam_allocations.upsert({
      where: { code: 'default' },
      create: {
        code: 'default',
        total_fam: total,
        updated_by: adminUserId,
      },
      update: {
        total_fam: total,
        updated_by: adminUserId,
      },
    });
    await this.audit(
      adminUserId,
      'allocation_updated',
      'community_fam_allocation',
      updated.id,
      before,
      updated,
    );
    return { data: updated };
  }

  async adminCreateRateVersion(
    adminUserId: string,
    input: {
      fam_to_farm_rate: number;
      fee_bps?: number;
      activate?: boolean;
      approved_by?: string;
      note?: string;
    },
  ) {
    const rate = Number(input.fam_to_farm_rate);
    const feeBps = Math.floor(Number(input.fee_bps ?? 0));
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new BadRequestException('fam_to_farm_rate must be greater than 0.');
    }
    if (!Number.isFinite(feeBps) || feeBps < 0 || feeBps > 5000) {
      throw new BadRequestException('fee_bps must be between 0 and 5000.');
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const latest = await tx.fam_conversion_rate_versions.findFirst({
        orderBy: { version_number: 'desc' },
      });
      const nextVersion = (latest?.version_number ?? 0) + 1;
      if (input.activate) {
        await tx.fam_conversion_rate_versions.updateMany({
          where: { is_active: true },
          data: { is_active: false, effective_until: new Date() },
        });
      }
      return tx.fam_conversion_rate_versions.create({
        data: {
          version_number: nextVersion,
          fam_to_farm_rate: rate,
          fee_bps: feeBps,
          is_active: Boolean(input.activate),
          created_by: adminUserId,
          approved_by: input.approved_by ?? null,
          note: input.note?.trim().slice(0, 500) ?? null,
        },
      });
    });

    await this.audit(
      adminUserId,
      'rate_version_created',
      'fam_conversion_rate_version',
      created.id,
      null,
      created,
    );
    return { data: created };
  }

  async adminRecordLiquidity(
    adminUserId: string,
    input: {
      entry_type: 'deposit' | 'withdrawal' | 'adjustment';
      amount_farm: number;
      reference?: string;
      note?: string;
      second_approver_id?: string;
    },
  ) {
    const amount = Number(input.amount_farm);
    if (!Number.isFinite(amount) || amount === 0) {
      throw new BadRequestException('amount_farm must be non-zero.');
    }
    const delta =
      input.entry_type === 'withdrawal' ? -Math.abs(amount) : amount;
    const reference =
      input.reference?.trim().slice(0, 128) ||
      `LIQ-${randomUUID().slice(0, 12).toUpperCase()}`;

    const created = await this.prisma.$transaction(async (tx) => {
      const current = await this.getCurrentLiquidityBalance(tx);
      const next = Number((current + delta).toFixed(8));
      if (next < 0) {
        throw new BadRequestException(
          'Treasury liquidity balance cannot become negative.',
        );
      }
      return tx.fam_conversion_liquidity_records.create({
        data: {
          entry_type: input.entry_type,
          amount_farm: delta,
          balance_after_farm: next,
          reference,
          note: input.note?.trim().slice(0, 500) ?? null,
          actor_user_id: adminUserId,
          second_approver_id: input.second_approver_id ?? null,
        },
      });
    });

    await this.audit(
      adminUserId,
      'liquidity_recorded',
      'fam_conversion_liquidity',
      created.id,
      null,
      created,
    );
    return { data: created };
  }

  async adminUpdateConversionConfig(
    adminUserId: string,
    input: {
      conversion_enabled?: boolean;
      min_fam?: number;
      max_fam?: number;
      daily_user_cap_fam?: number;
      fee_bps?: number;
      quote_ttl_seconds?: number;
      settlement_mode?: string;
      paused_reason?: string | null;
      second_approver_id?: string;
    },
  ) {
    if (input.conversion_enabled === true) {
      const activeRate =
        await this.prisma.fam_conversion_rate_versions.findFirst({
          where: { is_active: true },
        });
      const liquidity = await this.getCurrentLiquidityBalance();
      if (!activeRate) {
        throw new BadRequestException(
          'Cannot enable conversion without an active authorised rate version.',
        );
      }
      if (liquidity <= 0) {
        throw new BadRequestException(
          'Cannot enable conversion with zero treasury liquidity.',
        );
      }
    }

    const before = await this.prisma.fam_conversion_config.findUnique({
      where: { code: 'default' },
    });
    const updated = await this.prisma.fam_conversion_config.upsert({
      where: { code: 'default' },
      create: {
        code: 'default',
        conversion_enabled: Boolean(input.conversion_enabled),
        min_fam: input.min_fam ?? 10,
        max_fam: input.max_fam ?? 50000,
        daily_user_cap_fam: input.daily_user_cap_fam ?? 100000,
        fee_bps: input.fee_bps ?? 0,
        quote_ttl_seconds: input.quote_ttl_seconds ?? 300,
        settlement_mode: input.settlement_mode ?? 'ledger_internal',
        paused_reason: input.paused_reason ?? null,
        updated_by: adminUserId,
        second_approver_id: input.second_approver_id ?? null,
      },
      update: {
        conversion_enabled: input.conversion_enabled,
        min_fam: input.min_fam,
        max_fam: input.max_fam,
        daily_user_cap_fam: input.daily_user_cap_fam,
        fee_bps: input.fee_bps,
        quote_ttl_seconds: input.quote_ttl_seconds,
        settlement_mode: input.settlement_mode,
        paused_reason: input.paused_reason,
        updated_by: adminUserId,
        second_approver_id: input.second_approver_id,
      },
    });
    await this.audit(
      adminUserId,
      'conversion_config_updated',
      'fam_conversion_config',
      updated.id,
      before,
      updated,
    );
    return { data: updated };
  }

  async adminReverseConversion(
    adminUserId: string,
    conversionId: string,
    reason: string,
  ) {
    const conv = await this.prisma.fam_conversion_transactions.findUnique({
      where: { id: conversionId },
    });
    if (!conv) throw new NotFoundException('Conversion transaction not found.');
    if (conv.status === 'reversed') return { data: conv };

    const reversalRef = `FAM-REV-${randomUUID().slice(0, 12).toUpperCase()}`;
    const updated = await this.prisma.$transaction(async (tx) => {
      const currentLiquidity = await this.getCurrentLiquidityBalance(tx);
      const restoreFarm = num(conv.net_farm_amount);
      await tx.fam_conversion_liquidity_records.create({
        data: {
          entry_type: 'reversal_credit',
          amount_farm: restoreFarm,
          balance_after_farm: Number(
            (currentLiquidity + restoreFarm).toFixed(8),
          ),
          reference: reversalRef,
          note: `Reversal of ${conv.id}: ${reason.slice(0, 300)}`,
          actor_user_id: adminUserId,
        },
      });
      return tx.fam_conversion_transactions.update({
        where: { id: conversionId },
        data: {
          status: 'reversed',
          settlement_status: 'failed',
          failure_reason: reason.slice(0, 500),
          reversed_at: new Date(),
          reversal_reference: reversalRef,
        },
      });
    });

    await this.audit(
      adminUserId,
      'conversion_reversed',
      'fam_conversion_transaction',
      conversionId,
      conv,
      updated,
    );
    return { data: updated };
  }

  async adminReconciliationSummary() {
    const [allocation, config, txGroups] = await Promise.all([
      this.getAuthoritativeAllocation(),
      this.getConversionConfig(),
      this.prisma.fam_conversion_transactions.groupBy({
        by: ['status'],
        _count: { id: true },
        _sum: {
          fam_amount: true,
          net_farm_amount: true,
          fee_farm_amount: true,
        },
      }),
    ]);

    return {
      data: {
        allocation,
        conversion_config: config,
        conversions_by_status: txGroups.map((g) => ({
          status: g.status,
          count: g._count.id,
          fam_amount: num(g._sum.fam_amount),
          net_farm_amount: num(g._sum.net_farm_amount),
          fee_farm_amount: num(g._sum.fee_farm_amount),
        })),
      },
    };
  }
}
