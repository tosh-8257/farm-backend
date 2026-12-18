import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';

export interface UpdatePricingRuleInput {
  provider?: string;
  input_per_million_usd?: number;
  cached_input_per_million_usd?: number | null;
  output_per_million_usd?: number;
  service_fee_rate?: number;
  is_active?: boolean;
}

const OAUTH_PROVIDERS = [
  'GOOGLE',
  'GITHUB',
  'SHOPIFY',
  'NOTION',
  'SLACK',
] as const;

const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

@Injectable()
export class MkulimaAdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Admin-only overview combining user adoption, agents, automations,
   * Vultr virtual computers, internal finance & gross margins, and alerts.
   */
  async getOverview(days = 30) {
    const safeDays = Math.min(Math.max(Number(days) || 30, 1), 365);
    const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      activeAgents,
      activeAutomations,
      pausedLowBalanceAutomations,
      activeComputers,
      totalComputers,
      openAlerts,
      criticalAlerts,
      billingRecords,
      recentRuns,
    ] = await Promise.all([
      this.prisma.users.count(),
      this.prisma.mk_agents.count({ where: { is_available: true } }),
      this.prisma.mk_automations.count({ where: { status: 'active' } }),
      this.prisma.mk_automations.count({
        where: { status: 'paused_low_balance' },
      }),
      this.prisma.mk_computers.count({ where: { status: 'running' } }),
      this.prisma.mk_computers.count(),
      this.prisma.mk_system_alerts.count({ where: { resolved_at: null } }),
      this.prisma.mk_system_alerts.count({
        where: { resolved_at: null, severity: 'critical' },
      }),
      this.prisma.mk_billing_records.findMany({
        where: { created_at: { gte: since } },
        select: {
          provider: true,
          provider_cost_farm: true,
          service_fee_farm: true,
          final_charge_farm: true,
          refunded_farm: true,
          settlement_status: true,
        },
      }),
      this.prisma.mk_automation_runs.findMany({
        where: { created_at: { gte: since } },
        select: { status: true },
      }),
    ]);

    let totalCustomerUsageFarm = 0;
    let totalProviderCostFarm = 0;
    let totalServiceFeeFarm = 0;
    let totalRefundedFarm = 0;
    let failedSettlements = 0;

    for (const r of billingRecords) {
      totalCustomerUsageFarm += Number(r.final_charge_farm ?? 0);
      totalProviderCostFarm += Number(r.provider_cost_farm ?? 0);
      totalServiceFeeFarm += Number(r.service_fee_farm ?? 0);
      totalRefundedFarm += Number(r.refunded_farm ?? 0);
      if (r.settlement_status === 'failed') failedSettlements += 1;
    }

    const netRevenueFarm = round8(totalCustomerUsageFarm - totalRefundedFarm);
    const grossMarginFarm = round8(netRevenueFarm - totalProviderCostFarm);
    const grossMarginPct =
      netRevenueFarm > 0
        ? Math.round((grossMarginFarm / netRevenueFarm) * 10000) / 100
        : 0;

    const totalRuns = recentRuns.length;
    const failedRuns = recentRuns.filter((r) => r.status === 'failed').length;
    const skippedLowBalanceRuns = recentRuns.filter(
      (r) => r.status === 'skipped_insufficient_funds',
    ).length;
    const failureRatePct =
      totalRuns > 0 ? Math.round((failedRuns / totalRuns) * 10000) / 100 : 0;

    return {
      window_days: safeDays,
      users: {
        total_users: totalUsers,
      },
      agents: {
        active_agents: activeAgents,
      },
      automations: {
        active_automations: activeAutomations,
        paused_low_balance: pausedLowBalanceAutomations,
        total_runs: totalRuns,
        failed_runs: failedRuns,
        skipped_insufficient_funds: skippedLowBalanceRuns,
        failure_rate_pct: failureRatePct,
      },
      computers: {
        active_computers: activeComputers,
        total_computers: totalComputers,
      },
      finance_internal: {
        currency: 'FARM',
        total_customer_usage_farm: round8(totalCustomerUsageFarm),
        internal_provider_cost_farm: round8(totalProviderCostFarm),
        internal_service_fee_farm: round8(totalServiceFeeFarm),
        total_refunded_farm: round8(totalRefundedFarm),
        gross_margin_farm: grossMarginFarm,
        gross_margin_pct: grossMarginPct,
        failed_settlements: failedSettlements,
        billing_record_count: billingRecords.length,
      },
      alerts: {
        open_alerts: openAlerts,
        critical_alerts: criticalAlerts,
      },
    };
  }

  /**
   * Admin-only internal finance & margin breakdown (Grok, Vultr, etc.).
   * NEVER exposed on customer endpoints.
   */
  async getFinance(days = 30, limit = 50) {
    const safeDays = Math.min(Math.max(Number(days) || 30, 1), 365);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

    const records = await this.prisma.mk_billing_records.findMany({
      where: { created_at: { gte: since } },
      orderBy: { created_at: 'desc' },
    });

    const byProvider = new Map<
      string,
      {
        provider: string;
        count: number;
        provider_cost_usd: number;
        provider_cost_farm: number;
        service_fee_farm: number;
        customer_charge_farm: number;
        refunded_farm: number;
      }
    >();

    let totalProviderCostUsd = 0;
    let totalProviderCostFarm = 0;
    let totalServiceFeeFarm = 0;
    let totalCustomerChargeFarm = 0;
    let totalRefundedFarm = 0;
    let failedSettlements = 0;

    for (const r of records) {
      const pCostUsd = Number(r.provider_cost_usd ?? 0);
      const pCostFarm = Number(r.provider_cost_farm ?? 0);
      const feeFarm = Number(r.service_fee_farm ?? 0);
      const chargeFarm = Number(r.final_charge_farm ?? 0);
      const refundedFarm = Number(r.refunded_farm ?? 0);

      totalProviderCostUsd += pCostUsd;
      totalProviderCostFarm += pCostFarm;
      totalServiceFeeFarm += feeFarm;
      totalCustomerChargeFarm += chargeFarm;
      totalRefundedFarm += refundedFarm;
      if (r.settlement_status === 'failed') failedSettlements += 1;

      const cur = byProvider.get(r.provider) ?? {
        provider: r.provider,
        count: 0,
        provider_cost_usd: 0,
        provider_cost_farm: 0,
        service_fee_farm: 0,
        customer_charge_farm: 0,
        refunded_farm: 0,
      };
      cur.count += 1;
      cur.provider_cost_usd = round8(cur.provider_cost_usd + pCostUsd);
      cur.provider_cost_farm = round8(cur.provider_cost_farm + pCostFarm);
      cur.service_fee_farm = round8(cur.service_fee_farm + feeFarm);
      cur.customer_charge_farm = round8(cur.customer_charge_farm + chargeFarm);
      cur.refunded_farm = round8(cur.refunded_farm + refundedFarm);
      byProvider.set(r.provider, cur);
    }

    const netRevenueFarm = round8(totalCustomerChargeFarm - totalRefundedFarm);
    const grossMarginFarm = round8(netRevenueFarm - totalProviderCostFarm);

    return {
      window_days: safeDays,
      currency: 'FARM',
      summary: {
        total_provider_cost_usd: round8(totalProviderCostUsd),
        total_provider_cost_farm: round8(totalProviderCostFarm),
        total_service_fee_farm: round8(totalServiceFeeFarm),
        total_customer_charge_farm: round8(totalCustomerChargeFarm),
        total_refunded_farm: round8(totalRefundedFarm),
        net_revenue_farm: netRevenueFarm,
        gross_margin_farm: grossMarginFarm,
        gross_margin_pct:
          netRevenueFarm > 0
            ? Math.round((grossMarginFarm / netRevenueFarm) * 10000) / 100
            : 0,
        failed_settlements: failedSettlements,
        record_count: records.length,
      },
      by_provider: Array.from(byProvider.values()),
      recent_records: records.slice(0, safeLimit).map((r) => ({
        id: r.id,
        receipt_number: r.receipt_number,
        user_id: r.user_id,
        provider: r.provider,
        model: r.model,
        prompt_tokens: r.prompt_tokens,
        completion_tokens: r.completion_tokens,
        provider_cost_usd: Number(r.provider_cost_usd),
        provider_cost_farm: Number(r.provider_cost_farm),
        service_fee_rate: Number(r.service_fee_rate),
        service_fee_farm: Number(r.service_fee_farm),
        final_charge_farm: Number(r.final_charge_farm),
        settlement_status: r.settlement_status,
        refund_status: r.refund_status,
        refunded_farm: Number(r.refunded_farm),
        created_at: r.created_at,
      })),
    };
  }

  async listPricing() {
    const rows = await this.prisma.mk_provider_pricing.findMany({
      orderBy: [{ provider: 'asc' }, { model: 'asc' }],
    });
    return {
      pricing: rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        model: r.model,
        model_key: `${r.provider}:${r.model}`,
        input_per_million_usd: Number(r.input_per_million_usd),
        cached_input_per_million_usd:
          r.cached_input_per_million_usd !== null
            ? Number(r.cached_input_per_million_usd)
            : null,
        output_per_million_usd: Number(r.output_per_million_usd),
        service_fee_rate: Number(r.service_fee_rate),
        is_active: r.is_active,
        updated_at: r.updated_at,
      })),
    };
  }

  async updatePricing(
    modelKey: string,
    input: UpdatePricingRuleInput,
    adminUserId: string,
  ) {
    const rawKey = decodeURIComponent(modelKey).trim();
    if (!rawKey) {
      throw new BadRequestException('modelKey is required');
    }

    const colonIdx = rawKey.indexOf(':');
    const provider =
      input.provider?.trim() ||
      (colonIdx > 0 ? rawKey.slice(0, colonIdx) : 'xai');
    const model = colonIdx > 0 ? rawKey.slice(colonIdx + 1) : rawKey;

    if (!provider || !model || provider.length > 50 || model.length > 100) {
      throw new BadRequestException('Invalid provider/model key');
    }

    const validateNonNeg = (v: unknown, field: string) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        throw new BadRequestException(`${field} must be a non-negative number`);
      }
      return n;
    };

    const existing = await this.prisma.mk_provider_pricing.findUnique({
      where: { provider_model: { provider, model } },
    });

    const inputPerMillion =
      input.input_per_million_usd !== undefined
        ? validateNonNeg(input.input_per_million_usd, 'input_per_million_usd')
        : existing
          ? Number(existing.input_per_million_usd)
          : 0;

    const outputPerMillion =
      input.output_per_million_usd !== undefined
        ? validateNonNeg(input.output_per_million_usd, 'output_per_million_usd')
        : existing
          ? Number(existing.output_per_million_usd)
          : 0;

    const cachedPerMillion =
      input.cached_input_per_million_usd !== undefined
        ? input.cached_input_per_million_usd === null
          ? null
          : validateNonNeg(
              input.cached_input_per_million_usd,
              'cached_input_per_million_usd',
            )
        : existing?.cached_input_per_million_usd !== null &&
            existing?.cached_input_per_million_usd !== undefined
          ? Number(existing.cached_input_per_million_usd)
          : null;

    const serviceFeeRate =
      input.service_fee_rate !== undefined
        ? validateNonNeg(input.service_fee_rate, 'service_fee_rate')
        : existing
          ? Number(existing.service_fee_rate)
          : 0.2;

    if (serviceFeeRate > 1) {
      throw new BadRequestException(
        'service_fee_rate must be a decimal between 0 and 1 (e.g. 0.20)',
      );
    }

    const isActive =
      input.is_active !== undefined
        ? Boolean(input.is_active)
        : existing
          ? existing.is_active
          : true;

    const saved = existing
      ? await this.prisma.mk_provider_pricing.update({
          where: { id: existing.id },
          data: {
            input_per_million_usd: inputPerMillion,
            cached_input_per_million_usd: cachedPerMillion,
            output_per_million_usd: outputPerMillion,
            service_fee_rate: serviceFeeRate,
            is_active: isActive,
            updated_at: new Date(),
          },
        })
      : await this.prisma.mk_provider_pricing.create({
          data: {
            provider,
            model,
            input_per_million_usd: inputPerMillion,
            cached_input_per_million_usd: cachedPerMillion,
            output_per_million_usd: outputPerMillion,
            service_fee_rate: serviceFeeRate,
            is_active: isActive,
          },
        });

    await this.prisma.mk_system_alerts.create({
      data: {
        severity: 'info',
        category: 'billing',
        title: `Pricing rule updated: ${provider}:${model}`,
        message: `Admin updated pricing for ${provider}:${model} (service_fee_rate=${serviceFeeRate}, active=${isActive}).`,
        metadata_json: {
          admin_user_id: adminUserId,
          provider,
          model,
          input_per_million_usd: inputPerMillion,
          output_per_million_usd: outputPerMillion,
          service_fee_rate: serviceFeeRate,
        },
        acknowledged_by: adminUserId,
        acknowledged_at: new Date(),
        resolved_by: adminUserId,
        resolved_at: new Date(),
      },
    });

    return {
      pricing: {
        id: saved.id,
        provider: saved.provider,
        model: saved.model,
        model_key: `${saved.provider}:${saved.model}`,
        input_per_million_usd: Number(saved.input_per_million_usd),
        cached_input_per_million_usd:
          saved.cached_input_per_million_usd !== null
            ? Number(saved.cached_input_per_million_usd)
            : null,
        output_per_million_usd: Number(saved.output_per_million_usd),
        service_fee_rate: Number(saved.service_fee_rate),
        is_active: saved.is_active,
        updated_at: saved.updated_at,
      },
    };
  }

  async getMonitoring() {
    let dbHealthy: boolean;
    let dbLatencyMs: number;
    const dbStart = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbHealthy = true;
    } catch {
      dbHealthy = false;
    } finally {
      dbLatencyMs = Date.now() - dbStart;
    }

    const grokEnabled =
      this.config.get<string>('AI_ASSISTANT_ENABLED') === 'true';
    const grokKeyConfigured = Boolean(
      this.config.get<string>('AI_API_KEY') ||
      this.config.get<string>('XAI_API_KEY'),
    );
    const vultrConfigured = Boolean(this.config.get<string>('VULTR_API_KEY'));

    const oauthReadiness: Record<string, boolean> = {};
    for (const p of OAUTH_PROVIDERS) {
      const cid = this.config.get<string>(`MKULIMA_OAUTH_${p}_CLIENT_ID`);
      const sec = this.config.get<string>(`MKULIMA_OAUTH_${p}_CLIENT_SECRET`);
      oauthReadiness[p.toLowerCase()] = Boolean(cid && sec);
    }

    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [runs24h, activeReservations, openAlerts] = await Promise.all([
      this.prisma.mk_automation_runs.findMany({
        where: { created_at: { gte: since24h } },
        select: { status: true },
      }),
      this.prisma.mk_wallet_reservations.count({
        where: { status: 'reserved' },
      }),
      this.prisma.mk_system_alerts.findMany({
        where: { resolved_at: null },
        select: { severity: true },
      }),
    ]);

    const totalRuns24h = runs24h.length;
    const failedRuns24h = runs24h.filter((r) => r.status === 'failed').length;
    const failureRate24hPct =
      totalRuns24h > 0
        ? Math.round((failedRuns24h / totalRuns24h) * 10000) / 100
        : 0;

    const alertCounts = {
      total_open: openAlerts.length,
      critical: openAlerts.filter((a) => a.severity === 'critical').length,
      warning: openAlerts.filter((a) => a.severity === 'warning').length,
      info: openAlerts.filter((a) => a.severity === 'info').length,
    };

    const overallStatus = !dbHealthy
      ? 'degraded'
      : alertCounts.critical > 0
        ? 'attention_required'
        : 'healthy';

    return {
      status: overallStatus,
      checked_at: new Date().toISOString(),
      services: {
        postgresql: {
          status: dbHealthy ? 'up' : 'down',
          latency_ms: dbLatencyMs,
        },
        grok_ai: {
          enabled: grokEnabled,
          api_key_configured: grokKeyConfigured,
          status: grokEnabled && grokKeyConfigured ? 'ready' : 'unconfigured',
        },
        vultr_computers: {
          api_key_configured: vultrConfigured,
          region: this.config.get<string>('VULTR_REGION') || 'jnb',
          status: vultrConfigured ? 'ready' : 'unconfigured',
        },
        oauth_providers: oauthReadiness,
      },
      automations_24h: {
        total_runs: totalRuns24h,
        failed_runs: failedRuns24h,
        failure_rate_pct: failureRate24hPct,
      },
      wallet_reservations: {
        active_reserved: activeReservations,
      },
      alerts: alertCounts,
    };
  }

  async listAlerts(includeResolved = false, limit = 50) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = await this.prisma.mk_system_alerts.findMany({
      where: includeResolved ? {} : { resolved_at: null },
      orderBy: { created_at: 'desc' },
      take: safeLimit,
    });
    return { alerts: rows };
  }

  async acknowledgeAlert(alertId: string, adminUserId: string) {
    const existing = await this.prisma.mk_system_alerts.findUnique({
      where: { id: alertId },
    });
    if (!existing) {
      throw new NotFoundException('System alert not found');
    }
    const updated = await this.prisma.mk_system_alerts.update({
      where: { id: alertId },
      data: {
        acknowledged_by: adminUserId,
        acknowledged_at: existing.acknowledged_at ?? new Date(),
      },
    });
    return { alert: updated };
  }

  async resolveAlert(alertId: string, adminUserId: string) {
    const existing = await this.prisma.mk_system_alerts.findUnique({
      where: { id: alertId },
    });
    if (!existing) {
      throw new NotFoundException('System alert not found');
    }
    const now = new Date();
    const updated = await this.prisma.mk_system_alerts.update({
      where: { id: alertId },
      data: {
        acknowledged_by: existing.acknowledged_by ?? adminUserId,
        acknowledged_at: existing.acknowledged_at ?? now,
        resolved_by: adminUserId,
        resolved_at: now,
      },
    });
    return { alert: updated };
  }
}
