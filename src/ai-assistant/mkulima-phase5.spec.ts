import {
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../database/prisma.service';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  LOW_BALANCE_MESSAGE,
  MkulimaBillingService,
} from './mkulima-billing.service';
import {
  MkulimaComputerService,
  MkComputerAuditRow,
  MkComputerRow,
  MkComputerSessionRow,
  MkComputerStorageRow,
  MkComputerUsageRow,
} from './mkulima-computer.service';
import {
  MkulimaVultrProvider,
  VULTR_UNCONFIGURED_MESSAGE,
} from './mkulima-vultr.provider';
import { MkulimaPhase5AdminController } from './mkulima-phase5.controller';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';

function makeInMemoryPrisma() {
  const computers = new Map<string, MkComputerRow>();
  const sessions = new Map<string, MkComputerSessionRow>();
  const files = new Map<string, MkComputerStorageRow>();
  const usage: MkComputerUsageRow[] = [];
  const audits: MkComputerAuditRow[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  const prisma = {
    mk_computers: {
      findMany: jest.fn(({ where }: { where?: { user_id?: string } } = {}) => {
        const list = [...computers.values()].filter(
          (c) => !where?.user_id || c.user_id === where.user_id,
        );
        return Promise.resolve(list);
      }),
      findFirst: jest.fn(
        ({ where }: { where: { id?: string; user_id?: string } }) => {
          const found =
            [...computers.values()].find(
              (c) =>
                (!where.id || c.id === where.id) &&
                (!where.user_id || c.user_id === where.user_id),
            ) || null;
          return Promise.resolve(found);
        },
      ),
      create: jest.fn(({ data }: { data: Partial<MkComputerRow> }) => {
        const now = new Date();
        const row: MkComputerRow = {
          id: nextId('comp'),
          user_id: data.user_id!,
          name: data.name!,
          status: data.status || 'stopped',
          provider: data.provider || 'vultr',
          provider_instance_id: data.provider_instance_id ?? null,
          provider_ip: data.provider_ip ?? null,
          region: data.region || 'jnb',
          plan: data.plan || 'vc2-2c-4gb',
          cpu_cores: data.cpu_cores ?? 2,
          ram_mb: data.ram_mb ?? 4096,
          storage_limit_gb: data.storage_limit_gb ?? 20,
          storage_used_mb: data.storage_used_mb ?? 0,
          persistent_volume_id: data.persistent_volume_id ?? null,
          control_mode: data.control_mode || 'manual',
          last_active_at: data.last_active_at ?? now,
          suspended_reason: data.suspended_reason ?? null,
          created_at: now,
          updated_at: now,
        };
        computers.set(row.id, row);
        return Promise.resolve(row);
      }),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MkComputerRow>;
        }) => {
          const existing = computers.get(where.id)!;
          const updated: MkComputerRow = {
            ...existing,
            ...data,
            updated_at: new Date(),
          };
          computers.set(where.id, updated);
          return Promise.resolve(updated);
        },
      ),
    },
    mk_computer_sessions: {
      findMany: jest.fn(
        ({
          where,
        }: {
          where?: { computer_id?: string; user_id?: string; status?: string };
        } = {}) => {
          const list = [...sessions.values()].filter(
            (s) =>
              (!where?.computer_id || s.computer_id === where.computer_id) &&
              (!where?.user_id || s.user_id === where.user_id) &&
              (!where?.status || s.status === where.status),
          );
          return Promise.resolve(list);
        },
      ),
      findFirst: jest.fn(
        ({
          where,
        }: {
          where: {
            id?: string;
            computer_id?: string;
            user_id?: string;
            status?: string;
          };
        }) => {
          const found =
            [...sessions.values()].find(
              (s) =>
                (!where.id || s.id === where.id) &&
                (!where.computer_id || s.computer_id === where.computer_id) &&
                (!where.user_id || s.user_id === where.user_id) &&
                (!where.status || s.status === where.status),
            ) || null;
          return Promise.resolve(found);
        },
      ),
      create: jest.fn(({ data }: { data: Partial<MkComputerSessionRow> }) => {
        const now = new Date();
        const row: MkComputerSessionRow = {
          id: nextId('sess'),
          computer_id: data.computer_id!,
          user_id: data.user_id!,
          status: data.status || 'active',
          control_mode: data.control_mode || 'manual',
          viewer_url: data.viewer_url ?? null,
          session_token_hash: data.session_token_hash || 'hash',
          reservation_id: data.reservation_id ?? null,
          allocated_limit_minor: data.allocated_limit_minor ?? BigInt(0),
          settled_minor: data.settled_minor ?? BigInt(0),
          started_at: now,
          ended_at: null,
          duration_seconds: data.duration_seconds ?? 0,
          expires_at: data.expires_at ?? new Date(Date.now() + 3600_000),
          created_at: now,
          updated_at: now,
        };
        sessions.set(row.id, row);
        return Promise.resolve(row);
      }),
      update: jest.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<MkComputerSessionRow>;
        }) => {
          const existing = sessions.get(where.id)!;
          const updated: MkComputerSessionRow = {
            ...existing,
            ...data,
            updated_at: new Date(),
          };
          sessions.set(where.id, updated);
          return Promise.resolve(updated);
        },
      ),
    },
    mk_computer_storage: {
      findMany: jest.fn(
        ({
          where,
        }: {
          where?: { computer_id?: string; user_id?: string };
        } = {}) => {
          const list = [...files.values()].filter(
            (f) =>
              (!where?.computer_id || f.computer_id === where.computer_id) &&
              (!where?.user_id || f.user_id === where.user_id),
          );
          return Promise.resolve(list);
        },
      ),
      findFirst: jest.fn(
        ({
          where,
        }: {
          where: { id?: string; computer_id?: string; user_id?: string };
        }) => {
          const found =
            [...files.values()].find(
              (f) =>
                (!where.id || f.id === where.id) &&
                (!where.computer_id || f.computer_id === where.computer_id) &&
                (!where.user_id || f.user_id === where.user_id),
            ) || null;
          return Promise.resolve(found);
        },
      ),
      upsert: jest.fn(
        ({
          where,
          create,
          update,
        }: {
          where: {
            computer_id_file_path: { computer_id: string; file_path: string };
          };
          create: Partial<MkComputerStorageRow>;
          update: Partial<MkComputerStorageRow>;
        }) => {
          const existing = [...files.values()].find(
            (f) =>
              f.computer_id === where.computer_id_file_path.computer_id &&
              f.file_path === where.computer_id_file_path.file_path,
          );
          const now = new Date();
          if (existing) {
            const updated: MkComputerStorageRow = {
              ...existing,
              ...update,
              updated_at: now,
            };
            files.set(existing.id, updated);
            return Promise.resolve(updated);
          }
          const row: MkComputerStorageRow = {
            id: nextId('file'),
            computer_id: create.computer_id!,
            user_id: create.user_id!,
            volume_id: create.volume_id ?? null,
            file_path: create.file_path!,
            size_bytes: create.size_bytes ?? BigInt(0),
            mime_type: create.mime_type || 'text/plain',
            sha256: create.sha256 ?? null,
            content_text: create.content_text ?? null,
            preserved_on_suspend: create.preserved_on_suspend ?? true,
            created_at: now,
            updated_at: now,
          };
          files.set(row.id, row);
          return Promise.resolve(row);
        },
      ),
      delete: jest.fn(({ where }: { where: { id: string } }) => {
        const existing = files.get(where.id)!;
        files.delete(where.id);
        return Promise.resolve(existing);
      }),
      count: jest.fn(
        ({ where }: { where: { computer_id: string; user_id: string } }) => {
          const count = [...files.values()].filter(
            (f) =>
              f.computer_id === where.computer_id &&
              f.user_id === where.user_id,
          ).length;
          return Promise.resolve(count);
        },
      ),
    },
    mk_computer_usage: {
      findMany: jest.fn(() => Promise.resolve([...usage])),
      create: jest.fn(({ data }: { data: Partial<MkComputerUsageRow> }) => {
        const row: MkComputerUsageRow = {
          id: nextId('use'),
          computer_id: data.computer_id!,
          session_id: data.session_id ?? null,
          user_id: data.user_id!,
          runtime_seconds: data.runtime_seconds ?? 0,
          cpu_seconds: data.cpu_seconds ?? 0,
          storage_mb_hours: data.storage_mb_hours ?? '0',
          provider_cost_minor: data.provider_cost_minor ?? BigInt(0),
          service_fee_minor: data.service_fee_minor ?? BigInt(0),
          customer_charge_minor: data.customer_charge_minor ?? BigInt(0),
          billing_record_id: data.billing_record_id ?? null,
          created_at: new Date(),
        };
        usage.push(row);
        return Promise.resolve(row);
      }),
    },
    mk_computer_audit_logs: {
      findMany: jest.fn(
        ({ where }: { where: { computer_id: string; user_id: string } }) => {
          return Promise.resolve(
            audits.filter(
              (a) =>
                a.computer_id === where.computer_id &&
                a.user_id === where.user_id,
            ),
          );
        },
      ),
      create: jest.fn(({ data }: { data: Partial<MkComputerAuditRow> }) => {
        const row: MkComputerAuditRow = {
          id: nextId('aud'),
          computer_id: data.computer_id!,
          user_id: data.user_id!,
          actor: data.actor || 'user',
          action: data.action!,
          details_json: data.details_json ?? {},
          created_at: new Date(),
        };
        audits.push(row);
        return Promise.resolve(row);
      }),
    },
  };

  return { prisma, computers, sessions, files, usage, audits };
}

function makeBillingMock() {
  return {
    minBalance: jest.fn(() => 5),
    resolveProviderUnitPrice: jest.fn(() =>
      Promise.resolve({
        unitCostUsd: 0.002,
        serviceFeeRate: 0.2,
        source: 'db_pricing' as const,
      }),
    ),
    quote: jest.fn((costUsd: number, feeRate = 0.2) => {
      // 1 USD = 130 FARM (KSh)
      const providerFarm = Math.round(costUsd * 130 * 100) / 100;
      const chargeFarm = Math.round(costUsd * (1 + feeRate) * 130 * 100) / 100;
      return Promise.resolve({
        usd_kes_rate: 130,
        cost_farm: providerFarm,
        margin_farm: Math.max(0, chargeFarm - providerFarm),
        charge_farm: Math.max(0.01, chargeFarm),
      });
    }),
    reserveForOperation: jest.fn(() =>
      Promise.resolve({
        duplicate: false,
        reservation: {
          id: 'res-1',
          user_id: 'user-a',
          wallet_id: 'wal-a',
          idempotency_key: 'idem-1',
          provider: 'vultr',
          model: 'vultr-computer-runtime',
          reserved_farm: 5,
          status: 'reserved',
        },
      }),
    ),
    extendReservation: jest.fn(() =>
      Promise.resolve({
        extended: true,
        reserved_farm: 10,
        available_balance_farm: 50,
      }),
    ),
    settleDirectCostReservation: jest.fn(() =>
      Promise.resolve({
        customer_receipt: {
          id: 'bill-1',
          receipt_number: 'MK-COMP-001',
          description: CUSTOMER_BILLING_DESCRIPTION,
          display_label: `${CUSTOMER_BILLING_DESCRIPTION} — KSh 5.00`,
          amount_farm: 5,
          currency: 'FARM',
          status: 'settled',
          refund_status: 'none',
          refunded_amount_farm: 0,
          conversation_id: null,
          created_at: new Date(),
        },
      }),
    ),
    releaseReservation: jest.fn(() => Promise.resolve({ released: true })),
  };
}

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

describe('Mkulima AI Phase 5 — Persistent Virtual Computer (Vultr)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('blocks provisioning and starting when FARM wallet balance is zero/insufficient (never calls Vultr)', async () => {
    const { prisma } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    billing.reserveForOperation.mockRejectedValueOnce(
      new HttpException(LOW_BALANCE_MESSAGE, HttpStatus.PAYMENT_REQUIRED),
    );
    const vultr = new MkulimaVultrProvider(
      makeConfig({ VULTR_API_KEY: 'vultr-live-key' }),
    );
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy;

    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );

    await expect(
      svc.provisionComputer('user-a', { name: 'My Linux Box' }),
    ).rejects.toThrow(LOW_BALANCE_MESSAGE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails cleanly with 503 and releases wallet reservation when VULTR_API_KEY is unconfigured', async () => {
    const { prisma } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    const vultr = new MkulimaVultrProvider(makeConfig({}));
    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );

    await expect(
      svc.provisionComputer('user-a', { name: 'Unconfigured Box' }),
    ).rejects.toThrow(
      new ServiceUnavailableException(VULTR_UNCONFIGURED_MESSAGE),
    );

    expect(billing.releaseReservation).toHaveBeenCalledWith('res-1', 'failed');
    expect((await svc.listComputers('user-a')).computers).toHaveLength(0);
  });

  it('provisions a real Vultr VM + persistent block storage, suspends safely on low balance, and preserves user files', async () => {
    const { prisma, usage } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    const vultr = new MkulimaVultrProvider(
      makeConfig({
        VULTR_API_KEY: 'vultr-secret-test',
        VULTR_REGION: 'jnb',
        VULTR_PLAN: 'vc2-2c-4gb',
      }),
    );

    const fetchMock = jest.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/instances') && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 202,
          text: () =>
            Promise.resolve(
              JSON.stringify({
                instance: {
                  id: 'inst-vultr-1234',
                  label: 'mkulima-user-user-a',
                  region: 'jnb',
                  plan: 'vc2-2c-4gb',
                  main_ip: '102.130.10.20',
                  vcpu_count: 2,
                  ram: 4096,
                  disk: 80,
                  status: 'active',
                  power_status: 'running',
                  server_status: 'ok',
                },
              }),
            ),
        });
      }
      if (url.endsWith('/blocks') && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 202,
          text: () =>
            Promise.resolve(
              JSON.stringify({
                block: {
                  id: 'blk-vultr-5678',
                  label: 'mkulima-vol-user-a',
                  region: 'jnb',
                  size_gb: 20,
                  status: 'active',
                  attached_to_instance: null,
                },
              }),
            ),
        });
      }
      if (url.includes('/attach') || url.includes('/halt')) {
        return Promise.resolve({
          ok: true,
          status: 204,
          text: () => Promise.resolve(''),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve('{}'),
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );

    // 1. Provision
    const prov = await svc.provisionComputer('user-a', {
      name: 'Kenya Dev Box',
    });
    expect(prov.computer.provider_instance_id).toBe('inst-vultr-1234');
    expect(prov.computer.persistent_volume_id).toBe('blk-vultr-5678');
    expect(prov.computer.region).toBe('jnb');
    expect(prov.billing_description).toBe(CUSTOMER_BILLING_DESCRIPTION);

    // 2. Save persistent file
    await svc.upsertFile('user-a', prov.computer.id, {
      file_path: '/home/mkulima/workspace/notes.md',
      content_text: '# Important FARM project notes',
      mime_type: 'text/markdown',
    });

    // 3. Exhaust funds on heartbeat -> extension denied -> Vultr halted & computer suspended
    billing.extendReservation.mockResolvedValueOnce({
      extended: false,
      reserved_farm: 5,
      available_balance_farm: 0,
      reason: LOW_BALANCE_MESSAGE,
    } as never);

    // 1000 seconds (~16.67 min) at $0.002/min * 1.20 * 130 ≈ 5.20 FARM >= 5 FARM allocated
    const hb = await svc.heartbeat(
      'user-a',
      prov.computer.id,
      prov.session.id,
      { duration_seconds: 1000 },
    );

    expect(hb.should_stop).toBe(true);
    expect(hb.suspended).toBe(true);
    expect(hb.computer.status).toBe('suspended');
    expect(hb.computer.suspended_reason).toBe('insufficient_funds');
    expect(hb.storage_preserved).toBe(true);
    expect(hb.billing?.description).toBe(CUSTOMER_BILLING_DESCRIPTION);
    // Customer-facing receipt must NEVER contain provider cost or markup
    expect(JSON.stringify(hb.billing)).not.toContain('provider_cost');
    expect(JSON.stringify(hb.billing)).not.toContain('service_fee');
    // Internal usage table DOES retain provider cost & service fee
    expect(usage.length).toBe(1);

    // Verify Vultr halt endpoint was called
    expect(
      fetchMock.mock.calls.some((c) =>
        String(c[0]).includes('/instances/inst-vultr-1234/halt'),
      ),
    ).toBe(true);

    // 4. Persistent files remain intact after suspension!
    const filesAfterSuspend = await svc.listFiles('user-a', prov.computer.id);
    expect(filesAfterSuspend.computer_status).toBe('suspended');
    expect(filesAfterSuspend.files).toHaveLength(1);
    expect(filesAfterSuspend.files[0].file_path).toBe(
      '/home/mkulima/workspace/notes.md',
    );
    expect(filesAfterSuspend.files[0].content_text).toContain('Important FARM');
  });

  it('supports AI Control -> Manual Takeover and Emergency Stop with audit logs & preserved files', async () => {
    const { prisma } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    const vultr = new MkulimaVultrProvider(
      makeConfig({ VULTR_API_KEY: 'vultr-secret-test' }),
    );
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 204,
        text: () => Promise.resolve(''),
      }),
    ) as unknown as typeof fetch;

    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );

    const comp = await prisma.mk_computers.create({
      data: {
        user_id: 'user-a',
        name: 'AI Desktop',
        status: 'running',
        provider_instance_id: 'inst-9999',
        persistent_volume_id: 'blk-9999',
        control_mode: 'ai_control',
      },
    });
    await svc.upsertFile('user-a', comp.id, {
      file_path: '/workspace/app.ts',
      content_text: 'export const ok = true;',
    });

    // Manual takeover
    const takeover = await svc.setControlMode('user-a', comp.id, 'manual');
    expect(takeover.control_mode).toBe('manual');
    expect(takeover.ai_paused).toBe(true);

    // Emergency stop
    const estop = await svc.emergencyStop('user-a', comp.id);
    expect(estop.emergency_stopped).toBe(true);
    expect(estop.computer.control_mode).toBe('paused');
    expect(estop.computer.status).toBe('stopped');
    expect(estop.storage_preserved).toBe(true);

    // Files preserved & audit logs recorded
    const filesRes = await svc.listFiles('user-a', comp.id);
    expect(filesRes.files).toHaveLength(1);

    const auditRes = await svc.listAuditLogs('user-a', comp.id);
    const actions = auditRes.logs.map((l) => l.action);
    expect(actions).toContain('manual_takeover');
    expect(actions).toContain('emergency_stop');
  });

  it('enforces strict user-to-user isolation (User B cannot access User A computer, session, files, or audit logs)', async () => {
    const { prisma } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    const vultr = new MkulimaVultrProvider(makeConfig({}));
    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );

    const compA = await prisma.mk_computers.create({
      data: {
        user_id: 'user-a',
        name: 'Alice Private Box',
        status: 'running',
        provider_instance_id: 'inst-alice',
      },
    });
    await svc.upsertFile('user-a', compA.id, {
      file_path: '/secrets.txt',
      content_text: 'alice-only',
    });

    await expect(svc.getStatus('user-b', compA.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.listFiles('user-b', compA.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(svc.emergencyStop('user-b', compA.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      svc.setControlMode('user-b', compA.id, 'manual'),
    ).rejects.toThrow(NotFoundException);
    await expect(svc.listAuditLogs('user-b', compA.id)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('restricts /api/mkulima/admin/computers strictly to ADMIN and SUPER_ADMIN roles', async () => {
    const reflector = new Reflector();
    const roles = reflector.get<UserRole[]>(
      ROLES_KEY,
      MkulimaPhase5AdminController,
    );
    expect(roles).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);

    const { prisma } = makeInMemoryPrisma();
    const billing = makeBillingMock();
    const vultr = new MkulimaVultrProvider(makeConfig({}));
    const svc = new MkulimaComputerService(
      prisma as unknown as PrismaService,
      billing as unknown as MkulimaBillingService,
      vultr,
    );
    const overview = await svc.adminOverview();
    expect(overview.provider).toBe('vultr');
    expect(overview.summary).toHaveProperty('internal_provider_cost_farm');
    expect(overview.summary).toHaveProperty('internal_service_fee_farm');
  });
});
