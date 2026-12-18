import { randomUUID } from 'crypto';
import {
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../database/prisma.service';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { UserRole } from '../common/enums';
import { AiProvider } from './ai-provider';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  LOW_BALANCE_MESSAGE,
  MkulimaBillingService,
} from './mkulima-billing.service';
import {
  computeNextRunAt,
  MkulimaAutomationService,
  PAUSED_LOW_BALANCE_LABEL,
} from './mkulima-automation.service';
import { MkulimaAdminDashboardService } from './mkulima-admin-dashboard.service';
import { MkulimaPhase6AdminController } from './mkulima-phase6.controller';

function makeConfig(env: Record<string, string | undefined>): ConfigService {
  return {
    get: <T = string>(key: string) => env[key] as unknown as T,
  } as unknown as ConfigService;
}

function makeInMemoryPrisma() {
  const automations = new Map<string, Record<string, unknown>>();
  const runs = new Map<string, Record<string, unknown>>();
  const alerts = new Map<string, Record<string, unknown>>();
  const pricing = new Map<string, Record<string, unknown>>();
  const billingRecords: Record<string, unknown>[] = [];
  const agents = new Map<string, Record<string, unknown>>();
  const computers: Record<string, unknown>[] = [];
  const reservations: Record<string, unknown>[] = [];

  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
    users: {
      count: jest.fn().mockResolvedValue(42),
    },
    mk_agents: {
      count: jest.fn(async () => agents.size || 15),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        return agents.get(where.id) ?? null;
      }),
    },
    mk_computers: {
      count: jest.fn(
        async ({ where }: { where?: { status?: string } } = {}) => {
          if (!where?.status) return computers.length;
          return computers.filter((c) => c.status === where.status).length;
        },
      ),
    },
    mk_wallet_reservations: {
      count: jest.fn(
        async ({ where }: { where?: { status?: string } } = {}) => {
          if (!where?.status) return reservations.length;
          return reservations.filter((r) => r.status === where.status).length;
        },
      ),
    },
    mk_billing_records: {
      findMany: jest.fn(async () => [...billingRecords]),
    },
    mk_provider_pricing: {
      findMany: jest.fn(async () => Array.from(pricing.values())),
      findUnique: jest.fn(
        async ({
          where,
        }: {
          where: { provider_model?: { provider: string; model: string } };
        }) => {
          if (where.provider_model) {
            return (
              pricing.get(
                `${where.provider_model.provider}:${where.provider_model.model}`,
              ) ?? null
            );
          }
          return null;
        },
      ),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row = {
          id: randomUUID(),
          ...data,
          created_at: now,
          updated_at: now,
        };
        pricing.set(`${String(data.provider)}:${String(data.model)}`, row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          for (const [k, v] of pricing.entries()) {
            if (v.id === where.id) {
              const updated = { ...v, ...data, updated_at: new Date() };
              pricing.set(k, updated);
              return updated;
            }
          }
          throw new Error('Not found');
        },
      ),
    },
    mk_automations: {
      count: jest.fn(
        async ({ where }: { where?: { status?: string } } = {}) => {
          const all = Array.from(automations.values());
          if (!where?.status) return all.length;
          return all.filter((a) => a.status === where.status).length;
        },
      ),
      findMany: jest.fn(
        async ({
          where,
        }: {
          where?: {
            user_id?: string;
            status?: string;
            trigger_type?: string;
            event_type?: string;
            next_run_at?: { lte?: Date };
          };
        } = {}) => {
          return Array.from(automations.values()).filter((a) => {
            if (where?.user_id && a.user_id !== where.user_id) return false;
            if (where?.status && a.status !== where.status) return false;
            if (where?.trigger_type && a.trigger_type !== where.trigger_type)
              return false;
            if (where?.event_type && a.event_type !== where.event_type)
              return false;
            if (where?.next_run_at?.lte) {
              const nextRun = a.next_run_at as Date | null;
              if (
                !nextRun ||
                nextRun.getTime() > where.next_run_at.lte.getTime()
              ) {
                return false;
              }
            }
            return true;
          });
        },
      ),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        return automations.get(where.id) ?? null;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row = {
          id: randomUUID(),
          description: null,
          agent_id: null,
          cron_expression: null,
          event_type: null,
          max_cost_per_run_farm: null,
          last_run_at: null,
          next_run_at: null,
          failure_count: 0,
          pause_reason: null,
          ...data,
          created_at: now,
          updated_at: now,
        };
        automations.set(String(row.id), row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const cur = automations.get(where.id);
          if (!cur) throw new Error('Not found');
          const merged = { ...cur };
          for (const [k, v] of Object.entries(data)) {
            if (v !== undefined) merged[k] = v;
          }
          automations.set(where.id, merged);
          return merged;
        },
      ),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => {
        const cur = automations.get(where.id);
        automations.delete(where.id);
        return cur;
      }),
    },
    mk_automation_runs: {
      findUnique: jest.fn(
        async ({
          where,
        }: {
          where: { id?: string; idempotency_key?: string };
        }) => {
          if (where.id) return runs.get(where.id) ?? null;
          if (where.idempotency_key) {
            return (
              Array.from(runs.values()).find(
                (r) => r.idempotency_key === where.idempotency_key,
              ) ?? null
            );
          }
          return null;
        },
      ),
      findMany: jest.fn(
        async ({
          where,
        }: {
          where?: { automation_id?: string; user_id?: string };
        } = {}) => {
          return Array.from(runs.values()).filter((r) => {
            if (where?.automation_id && r.automation_id !== where.automation_id)
              return false;
            if (where?.user_id && r.user_id !== where.user_id) return false;
            return true;
          });
        },
      ),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row = {
          id: randomUUID(),
          output_summary: null,
          error_message: null,
          reservation_id: null,
          customer_charge_farm: 0,
          billing_record_id: null,
          started_at: null,
          completed_at: null,
          ...data,
          created_at: now,
        };
        runs.set(String(row.id), row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const cur = runs.get(where.id);
          if (!cur) throw new Error('Not found');
          const merged = { ...cur, ...data };
          runs.set(where.id, merged);
          return merged;
        },
      ),
    },
    mk_system_alerts: {
      count: jest.fn(
        async ({
          where,
        }: {
          where?: { resolved_at?: null; severity?: string };
        } = {}) => {
          return Array.from(alerts.values()).filter((a) => {
            if (where?.resolved_at === null && a.resolved_at !== null)
              return false;
            if (where?.severity && a.severity !== where.severity) return false;
            return true;
          }).length;
        },
      ),
      findMany: jest.fn(
        async ({
          where,
        }: {
          where?: { resolved_at?: null };
        } = {}) => {
          return Array.from(alerts.values()).filter((a) => {
            if (where?.resolved_at === null && a.resolved_at !== null)
              return false;
            return true;
          });
        },
      ),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        return alerts.get(where.id) ?? null;
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const row = {
          id: randomUUID(),
          acknowledged_by: null,
          acknowledged_at: null,
          resolved_by: null,
          resolved_at: null,
          ...data,
          created_at: now,
        };
        alerts.set(String(row.id), row);
        return row;
      }),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const cur = alerts.get(where.id);
          if (!cur) throw new Error('Not found');
          const merged = { ...cur, ...data };
          alerts.set(where.id, merged);
          return merged;
        },
      ),
    },
  };

  return {
    prisma,
    automations,
    runs,
    alerts,
    pricing,
    billingRecords,
    agents,
    computers,
    reservations,
  };
}

describe('Mkulima AI Phase 6 — Automations, Admin Dashboard & Monitoring', () => {
  it('enforces prepaid FARM Wallet gate: insufficient balance skips run, auto-pauses automation, and NEVER calls Grok', async () => {
    const { prisma } = makeInMemoryPrisma();
    const billing = {
      reserveForOperation: jest
        .fn()
        .mockRejectedValue(
          new HttpException(LOW_BALANCE_MESSAGE, HttpStatus.PAYMENT_REQUIRED),
        ),
      settleReservation: jest.fn(),
      releaseReservation: jest.fn(),
    };
    const aiProvider = {
      model: jest.fn().mockReturnValue('grok-4.3'),
      complete: jest.fn(),
    };

    const svc = new MkulimaAutomationService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      aiProvider as unknown as AiProvider,
    );

    const auto = await svc.createAutomation('user-1', {
      name: 'Morning Market Summary',
      trigger_type: 'schedule',
      cron_expression: 'daily',
      prompt: 'Summarize Kenyan agricultural commodity prices.',
    });

    const result = await svc.triggerRun('user-1', auto.id);

    expect(aiProvider.complete).not.toHaveBeenCalled();
    expect(billing.settleReservation).not.toHaveBeenCalled();
    expect(result.run.status).toBe('skipped_insufficient_funds');
    expect(result.run.amount_farm).toBe(0);
    expect(result.run.billing_description).toBe(CUSTOMER_BILLING_DESCRIPTION);
    expect(result.automation.status).toBe('paused_low_balance');
    expect(result.automation.status_label).toBe(PAUSED_LOW_BALANCE_LABEL);
    expect(result.automation.needs_top_up).toBe(true);
  });

  it('executes funded automation, settles strictly as "Mkulima Usage Fees", and never leaks provider cost or margin', async () => {
    const { prisma } = makeInMemoryPrisma();
    const resId = randomUUID();
    const receiptId = randomUUID();
    const billing = {
      reserveForOperation: jest.fn().mockResolvedValue({
        duplicate: false,
        reservation: {
          id: resId,
          user_id: 'user-1',
          wallet_id: 'w-1',
          idempotency_key: 'k-1',
          provider: 'xai',
          model: 'grok-4.3',
          reserved_farm: 15,
          status: 'reserved',
          expires_at: new Date(Date.now() + 300_000),
        },
      }),
      settleReservation: jest.fn().mockResolvedValue({
        already_settled: false,
        record: {
          id: receiptId,
          provider_cost_farm: 4,
          service_fee_farm: 0.8,
          final_charge_farm: 4.8,
        },
        customer_receipt: {
          id: receiptId,
          receipt_number: 'MK-REC-1',
          description: CUSTOMER_BILLING_DESCRIPTION,
          display_label: 'Mkulima Usage Fees — KSh 4.80',
          amount_farm: 4.8,
          currency: 'FARM',
          status: 'settled',
          refund_status: 'none',
          refunded_amount_farm: 0,
          conversation_id: null,
          created_at: new Date(),
        },
      }),
      releaseReservation: jest.fn(),
    };
    const aiProvider = {
      model: jest.fn().mockReturnValue('grok-4.3'),
      complete: jest.fn().mockResolvedValue({
        role: 'assistant',
        content: 'Maize prices in Nairobi averaged KES 3,400 per 90kg bag.',
        usage: {
          model: 'grok-4.3',
          prompt_tokens: 120,
          cached_tokens: 0,
          output_tokens: 80,
          cost_usd: 0.03,
        },
      }),
    };

    const svc = new MkulimaAutomationService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      aiProvider as unknown as AiProvider,
    );

    const auto = await svc.createAutomation('user-1', {
      name: 'Daily Maize Tracker',
      trigger_type: 'schedule',
      cron_expression: 'daily',
      prompt: 'Check maize prices.',
    });

    const result = await svc.triggerRun('user-1', auto.id, {
      idempotency_key: 'idem-run-1',
    });

    expect(billing.reserveForOperation).toHaveBeenCalledTimes(1);
    expect(aiProvider.complete).toHaveBeenCalledTimes(1);
    expect(billing.settleReservation).toHaveBeenCalledTimes(1);
    expect(result.run.status).toBe('completed');
    expect(result.run.amount_farm).toBe(4.8);
    expect(result.run.billing_description).toBe('Mkulima Usage Fees');
    expect(result.run.billing_display_label).toBe(
      'Mkulima Usage Fees — KSh 4.80',
    );

    // Ensure zero internal cost/margin leakage on customer run view
    const serialized = JSON.stringify(result.run);
    expect(serialized).not.toContain('provider_cost');
    expect(serialized).not.toContain('service_fee');
    expect(serialized).not.toContain('margin');

    // Duplicate idempotency key does NOT re-execute or double-charge
    const dup = await svc.triggerRun('user-1', auto.id, {
      idempotency_key: 'idem-run-1',
    });
    expect(dup.run.id).toBe(result.run.id);
    expect(aiProvider.complete).toHaveBeenCalledTimes(1);
  });

  it('releases reservation on provider failure and trips circuit breaker + mk_system_alerts after 3 consecutive failures', async () => {
    const { prisma, alerts } = makeInMemoryPrisma();
    const billing = {
      reserveForOperation: jest.fn().mockImplementation(async () => ({
        duplicate: false,
        reservation: {
          id: randomUUID(),
          user_id: 'user-1',
          wallet_id: 'w-1',
          idempotency_key: randomUUID(),
          provider: 'xai',
          model: 'grok-4.3',
          reserved_farm: 10,
          status: 'reserved',
          expires_at: new Date(Date.now() + 300_000),
        },
      })),
      settleReservation: jest.fn(),
      releaseReservation: jest
        .fn()
        .mockResolvedValue({ released: true, released_farm: 10 }),
    };
    const aiProvider = {
      model: jest.fn().mockReturnValue('grok-4.3'),
      complete: jest.fn().mockRejectedValue(new Error('Upstream Grok timeout')),
    };

    const svc = new MkulimaAutomationService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      aiProvider as unknown as AiProvider,
    );

    const auto = await svc.createAutomation('user-1', {
      name: 'Flaky Task',
      trigger_type: 'manual',
      prompt: 'Run report.',
    });

    await svc.triggerRun('user-1', auto.id);
    await svc.triggerRun('user-1', auto.id);
    const third = await svc.triggerRun('user-1', auto.id);

    expect(billing.releaseReservation).toHaveBeenCalledTimes(3);
    expect(third.run.status).toBe('failed');
    expect(third.automation.status).toBe('paused');
    expect(third.automation.failure_count).toBe(3);
    expect(alerts.size).toBe(1);
    const alert = Array.from(alerts.values())[0];
    expect(alert.severity).toBe('warning');
    expect(alert.category).toBe('automation');
  });

  it('enforces strict user isolation across all automation endpoints', async () => {
    const { prisma } = makeInMemoryPrisma();
    const svc = new MkulimaAutomationService(
      prisma as unknown as PrismaService,
      {} as unknown as MkulimaBillingService,
      { model: () => 'grok-4.3' } as unknown as AiProvider,
    );

    const aliceAuto = await svc.createAutomation('alice', {
      name: 'Alice Secret Bot',
      trigger_type: 'manual',
      prompt: 'Private workflow',
    });

    await expect(svc.getAutomation('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      svc.updateAutomation('bob', aliceAuto.id, { name: 'Hacked' }),
    ).rejects.toThrow(NotFoundException);
    await expect(svc.pauseAutomation('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.resumeAutomation('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.triggerRun('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.listRuns('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.deleteAutomation('bob', aliceAuto.id)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('computes next_run_at cleanly for schedule presets and cron expressions', () => {
    const base = new Date('2026-12-18T06:00:00.000Z');
    expect(computeNextRunAt('every_15m', base)?.toISOString()).toBe(
      '2026-12-18T06:15:00.000Z',
    );
    expect(computeNextRunAt('hourly', base)?.toISOString()).toBe(
      '2026-12-18T07:00:00.000Z',
    );
    expect(computeNextRunAt('daily', base)?.toISOString()).toBe(
      '2026-12-19T06:00:00.000Z',
    );
    expect(computeNextRunAt('*/30 * * * *', base)?.toISOString()).toBe(
      '2026-12-18T06:30:00.000Z',
    );
  });

  it('restricts all /api/mkulima/admin/* routes strictly to ADMIN & SUPER_ADMIN (rejects normal USER with 403)', async () => {
    const reflector = new Reflector();
    const roles = reflector.get<UserRole[]>(
      ROLES_KEY,
      MkulimaPhase6AdminController,
    );
    expect(roles).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);

    const guard = new RolesGuard(reflector);
    const makeCtx = (role: string) =>
      ({
        getHandler: () => MkulimaPhase6AdminController.prototype.overview,
        getClass: () => MkulimaPhase6AdminController,
        switchToHttp: () => ({
          getRequest: () => ({ user: { sub: 'u-1', role } }),
        }),
      }) as unknown as ExecutionContext;

    await expect(guard.canActivate(makeCtx('user'))).rejects.toThrow(
      ForbiddenException,
    );
    await expect(guard.canActivate(makeCtx('admin'))).resolves.toBe(true);
    await expect(guard.canActivate(makeCtx('super_admin'))).resolves.toBe(true);
  });

  it('returns accurate internal finance, margins, pricing updates, monitoring health, and alert lifecycle for ADMIN', async () => {
    const { prisma, billingRecords, computers } = makeInMemoryPrisma();
    billingRecords.push(
      {
        id: randomUUID(),
        receipt_number: 'MK-1',
        user_id: 'u-1',
        provider: 'xai',
        model: 'grok-4.3',
        prompt_tokens: 1000,
        completion_tokens: 500,
        provider_cost_usd: 0.1,
        provider_cost_farm: 13,
        service_fee_rate: 0.2,
        service_fee_farm: 2.6,
        final_charge_farm: 15.6,
        settlement_status: 'settled',
        refund_status: 'none',
        refunded_farm: 0,
        created_at: new Date(),
      },
      {
        id: randomUUID(),
        receipt_number: 'MK-2',
        user_id: 'u-2',
        provider: 'vultr',
        model: 'vultr-computer-runtime',
        prompt_tokens: 0,
        completion_tokens: 0,
        provider_cost_usd: 0.05,
        provider_cost_farm: 6.5,
        service_fee_rate: 0.2,
        service_fee_farm: 1.3,
        final_charge_farm: 7.8,
        settlement_status: 'settled',
        refund_status: 'none',
        refunded_farm: 0,
        created_at: new Date(),
      },
    );
    computers.push({ id: 'c-1', status: 'running' });

    const adminSvc = new MkulimaAdminDashboardService(
      prisma as unknown as PrismaService,
      makeConfig({
        AI_ASSISTANT_ENABLED: 'true',
        XAI_API_KEY: 'test-xai-key',
        VULTR_API_KEY: 'test-vultr-key',
        MKULIMA_OAUTH_GITHUB_CLIENT_ID: 'gh-id',
        MKULIMA_OAUTH_GITHUB_CLIENT_SECRET: 'gh-sec',
      }),
    );

    const overview = await adminSvc.getOverview(30);
    expect(overview.users.total_users).toBe(42);
    expect(overview.computers.active_computers).toBe(1);
    expect(overview.finance_internal.total_customer_usage_farm).toBe(23.4);
    expect(overview.finance_internal.internal_provider_cost_farm).toBe(19.5);
    expect(overview.finance_internal.internal_service_fee_farm).toBe(3.9);
    expect(overview.finance_internal.gross_margin_farm).toBe(3.9);

    const finance = await adminSvc.getFinance(30, 20);
    expect(finance.by_provider).toHaveLength(2);
    expect(finance.summary.gross_margin_farm).toBe(3.9);

    // Pricing upsert & list
    const saved = await adminSvc.updatePricing(
      'xai:grok-4.3',
      {
        input_per_million_usd: 3,
        output_per_million_usd: 15,
        service_fee_rate: 0.2,
        is_active: true,
      },
      'admin-1',
    );
    expect(saved.pricing.model_key).toBe('xai:grok-4.3');
    expect(saved.pricing.service_fee_rate).toBe(0.2);

    const pricingList = await adminSvc.listPricing();
    expect(pricingList.pricing).toHaveLength(1);

    // Monitoring health
    const monitoring = await adminSvc.getMonitoring();
    expect(monitoring.status).toBe('healthy');
    expect(monitoring.services.postgresql.status).toBe('up');
    expect(monitoring.services.grok_ai.status).toBe('ready');
    expect(monitoring.services.vultr_computers.status).toBe('ready');
    expect(monitoring.services.oauth_providers.github).toBe(true);
    expect(monitoring.services.oauth_providers.google).toBe(false);

    // Alert acknowledge & resolve
    const openAlert = await prisma.mk_system_alerts.create({
      data: {
        severity: 'critical',
        category: 'billing',
        title: 'Settlement retry needed',
        message: 'Check billing record MK-1',
      },
    });
    const ack = await adminSvc.acknowledgeAlert(
      String(openAlert.id),
      'admin-1',
    );
    expect(ack.alert.acknowledged_by).toBe('admin-1');
    const resolved = await adminSvc.resolveAlert(
      String(openAlert.id),
      'admin-1',
    );
    expect(resolved.alert.resolved_by).toBe('admin-1');
    expect(resolved.alert.resolved_at).toBeTruthy();
  });
});
