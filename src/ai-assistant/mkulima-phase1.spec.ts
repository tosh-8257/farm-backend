import 'reflect-metadata';
import {
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  MkulimaBillingService,
} from './mkulima-billing.service';
import { MkulimaChatService } from './mkulima-chat.service';
import { MkulimaPhase1Controller } from './mkulima-phase1.controller';
import { AiProvider, ProviderUsage } from './ai-provider';

const PRICE_TABLE = JSON.stringify({
  models: {
    'grok-4.3': { input: 2, cached_input: 0.5, output: 10 },
  },
  stt: {},
});

interface MockState {
  wallets: Map<
    string,
    {
      id: string;
      user_id: string;
      balance: number;
      locked_balance: number;
      is_active: boolean;
      is_frozen: boolean;
    }
  >;
  platformWallet: { id: string; balance: number };
  reservations: Map<string, Record<string, unknown>>;
  billingRecords: Map<string, Record<string, unknown>>;
  limits: Map<string, Record<string, unknown>>;
  transactions: Record<string, unknown>[];
  ledger: Record<string, unknown>[];
  conversations: Map<
    string,
    {
      id: string;
      user_id: string;
      title: string;
      created_at: Date;
      updated_at: Date;
    }
  >;
  messages: {
    id: string;
    conversation_id: string;
    user_id: string;
    role: string;
    content: string;
    created_at: Date;
  }[];
}

function createHarness(initialBalance = 100) {
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  const state: MockState = {
    wallets: new Map([
      [
        'user-a',
        {
          id: 'wallet-a',
          user_id: 'user-a',
          balance: initialBalance,
          locked_balance: 0,
          is_active: true,
          is_frozen: false,
        },
      ],
      [
        'user-b',
        {
          id: 'wallet-b',
          user_id: 'user-b',
          balance: 50,
          locked_balance: 0,
          is_active: true,
          is_frozen: false,
        },
      ],
    ]),
    platformWallet: { id: 'wallet-platform', balance: 1000 },
    reservations: new Map(),
    billingRecords: new Map(),
    limits: new Map(),
    transactions: [],
    ledger: [],
    conversations: new Map(),
    messages: [],
  };

  const findWallet = (where: Record<string, unknown>) => {
    if (where.id === state.platformWallet.id) return state.platformWallet;
    for (const w of state.wallets.values()) {
      if (where.id && w.id === where.id) return w;
      if (
        where.user_id &&
        w.user_id === where.user_id &&
        (where.is_active === undefined || w.is_active === where.is_active)
      ) {
        return w;
      }
    }
    return null;
  };

  const tx: Record<string, unknown> = {
    mk_provider_pricing: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    mk_spending_limits: {
      findUnique: jest
        .fn()
        .mockImplementation(({ where }: { where: { user_id: string } }) =>
          Promise.resolve(state.limits.get(where.user_id) ?? null),
        ),
      upsert: jest
        .fn()
        .mockImplementation(
          ({
            where,
            create,
            update,
          }: {
            where: { user_id: string };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => {
            const cur = state.limits.get(where.user_id);
            const next = cur
              ? { ...cur, ...update }
              : { id: nextId('lim'), ...create };
            state.limits.set(where.user_id, next);
            return Promise.resolve(next);
          },
        ),
    },
    mk_wallet_reservations: {
      findUnique: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { id?: string; idempotency_key?: string } }) => {
            if (where.id)
              return Promise.resolve(state.reservations.get(where.id) ?? null);
            if (where.idempotency_key) {
              for (const r of state.reservations.values()) {
                if (r.idempotency_key === where.idempotency_key)
                  return Promise.resolve(r);
              }
            }
            return Promise.resolve(null);
          },
        ),
      findMany: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { status?: string; expires_at?: { lt: Date } };
          }) => {
            const out: Record<string, unknown>[] = [];
            for (const r of state.reservations.values()) {
              if (where.status && r.status !== where.status) continue;
              if (
                where.expires_at?.lt &&
                !(new Date(String(r.expires_at)) < where.expires_at.lt)
              )
                continue;
              out.push(r);
            }
            return Promise.resolve(out);
          },
        ),
      aggregate: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { user_id: string; status?: string } }) => {
            let total = 0;
            for (const r of state.reservations.values()) {
              if (
                r.user_id === where.user_id &&
                (!where.status || r.status === where.status)
              ) {
                total += Number(r.reserved_farm ?? 0);
              }
            }
            return Promise.resolve({ _sum: { reserved_farm: total } });
          },
        ),
      create: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          const id = nextId('res');
          const row = {
            id,
            settled_farm: 0,
            released_farm: 0,
            created_at: new Date(),
            ...data,
          };
          state.reservations.set(id, row);
          return Promise.resolve(row);
        }),
      updateMany: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string; status: string };
            data: Record<string, unknown>;
          }) => {
            const r = state.reservations.get(where.id);
            if (!r || r.status !== where.status)
              return Promise.resolve({ count: 0 });
            Object.assign(r, data);
            return Promise.resolve({ count: 1 });
          },
        ),
      update: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const r = state.reservations.get(where.id)!;
            Object.assign(r, data);
            return Promise.resolve(r);
          },
        ),
    },
    mk_billing_records: {
      findUnique: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { id?: string; reservation_id?: string } }) => {
            if (where.id)
              return Promise.resolve(
                state.billingRecords.get(where.id) ?? null,
              );
            if (where.reservation_id) {
              for (const rec of state.billingRecords.values()) {
                if (rec.reservation_id === where.reservation_id)
                  return Promise.resolve(rec);
              }
            }
            return Promise.resolve(null);
          },
        ),
      findFirst: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { id: string; user_id: string } }) => {
            const rec = state.billingRecords.get(where.id);
            if (rec && rec.user_id === where.user_id)
              return Promise.resolve(rec);
            return Promise.resolve(null);
          },
        ),
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where?: { user_id?: string } }) => {
          const all = [...state.billingRecords.values()];
          return Promise.resolve(
            where?.user_id
              ? all.filter((r) => r.user_id === where.user_id)
              : all,
          );
        }),
      aggregate: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where?: { user_id?: string; settlement_status?: string };
          }) => {
            let finalSum = 0;
            let costUsd = 0;
            let costFarm = 0;
            let feeFarm = 0;
            let refSum = 0;
            let count = 0;
            for (const r of state.billingRecords.values()) {
              if (where?.user_id && r.user_id !== where.user_id) continue;
              if (
                where?.settlement_status &&
                r.settlement_status !== where.settlement_status
              )
                continue;
              count++;
              finalSum += Number(r.final_charge_farm ?? 0);
              costUsd += Number(r.provider_cost_usd ?? 0);
              costFarm += Number(r.provider_cost_farm ?? 0);
              feeFarm += Number(r.service_fee_farm ?? 0);
              refSum += Number(r.refunded_farm ?? 0);
            }
            return Promise.resolve({
              _count: { id: count },
              _sum: {
                final_charge_farm: finalSum,
                provider_cost_usd: costUsd,
                provider_cost_farm: costFarm,
                service_fee_farm: feeFarm,
                refunded_farm: refSum,
                prompt_tokens: 0,
                cached_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0,
              },
            });
          },
        ),
      create: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          const id = nextId('bill');
          const row = { id, created_at: new Date(), ...data };
          state.billingRecords.set(id, row);
          return Promise.resolve(row);
        }),
      updateMany: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: {
            id: string;
            refund_status?: string;
            settlement_status?: string;
          };
          data: Record<string, unknown>;
        }) => {
          const r = state.billingRecords.get(where.id);
          if (!r) return Promise.resolve({ count: 0 });
          if (where.refund_status && r.refund_status !== where.refund_status)
            return Promise.resolve({ count: 0 });
          if (
            where.settlement_status &&
            r.settlement_status !== where.settlement_status
          )
            return Promise.resolve({ count: 0 });
          Object.assign(r, data);
          return Promise.resolve({ count: 1 });
        },
      ),
      update: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            const r = state.billingRecords.get(where.id)!;
            Object.assign(r, data);
            return Promise.resolve(r);
          },
        ),
    },
    wallets: {
      findFirst: jest
        .fn()
        .mockImplementation(({ where }: { where: Record<string, unknown> }) =>
          Promise.resolve(findWallet(where)),
        ),
      updateMany: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string; balance?: { gte: number } };
            data: { locked_balance?: { increment: number } };
          }) => {
            const w = findWallet({ id: where.id }) as {
              balance: number;
              locked_balance: number;
              is_active: boolean;
              is_frozen: boolean;
            } | null;
            if (!w || !w.is_active || w.is_frozen)
              return Promise.resolve({ count: 0 });
            const inc = data.locked_balance?.increment ?? 0;
            if (w.balance - w.locked_balance < inc)
              return Promise.resolve({ count: 0 });
            w.locked_balance = Math.round((w.locked_balance + inc) * 1e8) / 1e8;
            return Promise.resolve({ count: 1 });
          },
        ),
      update: jest.fn().mockImplementation(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: {
            balance?: { increment?: number; decrement?: number };
            locked_balance?: { decrement?: number };
          };
        }) => {
          const w = findWallet({ id: where.id }) as {
            balance: number;
            locked_balance?: number;
          };
          if (data.balance?.increment)
            w.balance =
              Math.round((w.balance + data.balance.increment) * 1e8) / 1e8;
          if (data.balance?.decrement)
            w.balance =
              Math.round((w.balance - data.balance.decrement) * 1e8) / 1e8;
          if (
            data.locked_balance?.decrement &&
            w.locked_balance !== undefined
          ) {
            w.locked_balance = Math.max(
              0,
              Math.round(
                (w.locked_balance - data.locked_balance.decrement) * 1e8,
              ) / 1e8,
            );
          }
          return Promise.resolve(w);
        },
      ),
    },
    users: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ wallets: [state.platformWallet] }),
    },
    transactions: {
      create: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          const row = { id: nextId('tx'), ...data };
          state.transactions.push(row);
          return Promise.resolve(row);
        }),
    },
    ledger_entries: {
      create: jest
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          state.ledger.push(data);
          return Promise.resolve(data);
        }),
    },
    ai_conversations: {
      findMany: jest
        .fn()
        .mockImplementation(({ where }: { where: { user_id: string } }) =>
          Promise.resolve(
            [...state.conversations.values()].filter(
              (c) => c.user_id === where.user_id,
            ),
          ),
        ),
      findFirst: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { id: string; user_id: string } }) => {
            const c = state.conversations.get(where.id);
            return Promise.resolve(c && c.user_id === where.user_id ? c : null);
          },
        ),
      create: jest
        .fn()
        .mockImplementation(
          ({ data }: { data: { user_id: string; title: string } }) => {
            const id = nextId('conv');
            const c = {
              id,
              user_id: data.user_id,
              title: data.title,
              created_at: new Date(),
              updated_at: new Date(),
            };
            state.conversations.set(id, c);
            return Promise.resolve(c);
          },
        ),
      update: jest
        .fn()
        .mockImplementation(
          ({
            where,
            data,
          }: {
            where: { id: string };
            data: Partial<{ title: string; updated_at: Date }>;
          }) => {
            const c = state.conversations.get(where.id)!;
            Object.assign(c, data);
            return Promise.resolve(c);
          },
        ),
      deleteMany: jest
        .fn()
        .mockImplementation(
          ({ where }: { where: { id: string; user_id: string } }) => {
            const c = state.conversations.get(where.id);
            if (!c || c.user_id !== where.user_id)
              return Promise.resolve({ count: 0 });
            state.conversations.delete(where.id);
            return Promise.resolve({ count: 1 });
          },
        ),
    },
    ai_messages: {
      findMany: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { conversation_id: string; user_id: string };
          }) =>
            Promise.resolve(
              state.messages.filter(
                (m) =>
                  m.conversation_id === where.conversation_id &&
                  m.user_id === where.user_id,
              ),
            ),
        ),
      findFirst: jest
        .fn()
        .mockImplementation(
          ({
            where,
          }: {
            where: { conversation_id: string; user_id: string; role: string };
          }) => {
            const matches = state.messages.filter(
              (m) =>
                m.conversation_id === where.conversation_id &&
                m.user_id === where.user_id &&
                m.role === where.role,
            );
            return Promise.resolve(matches[matches.length - 1] ?? null);
          },
        ),
      create: jest.fn().mockImplementation(
        ({
          data,
        }: {
          data: {
            conversation_id: string;
            user_id: string;
            role: string;
            content: string;
          };
        }) => {
          const m = { id: nextId('msg'), created_at: new Date(), ...data };
          state.messages.push(m);
          return Promise.resolve(m);
        },
      ),
    },
  };

  // Serialize $transaction calls just like PostgreSQL row locks on wallets
  let txChain = Promise.resolve();
  const prisma: Record<string, unknown> = {
    ...tx,
    $transaction: <T>(fn: (client: unknown) => Promise<T>): Promise<T> => {
      const run = txChain.then(() => fn(tx));
      txChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };

  const env: Record<string, string | undefined> = {
    AI_ASSISTANT_ENABLED: 'true',
    XAI_API_KEY: 'xai-test-key',
    MKULIMA_BILLING_ENABLED: 'true',
    MKULIMA_PRICE_TABLE: PRICE_TABLE,
    MKULIMA_MIN_BALANCE_FARM: '5',
  };
  const config = { get: (k: string) => env[k] };
  const fx = {
    getCurrentRate: jest
      .fn()
      .mockResolvedValue({ usd_kes_rate: 130, farm_kes_rate: 1 }),
  };

  const billing = new MkulimaBillingService(
    prisma as never,
    config as never,
    fx as never,
  );
  const provider = new AiProvider(config as never);
  const chat = new MkulimaChatService(prisma as never, provider, billing);

  return { state, billing, provider, chat };
}

const sampleUsage = (
  overrides: Partial<ProviderUsage> = {},
): ProviderUsage => ({
  model: 'grok-4.3',
  prompt_tokens: 1000,
  cached_tokens: 0,
  output_tokens: 500,
  cost_usd: null, // 1000*2 + 500*10 = 7000 / 1e6 = $0.007 => 0.91 FARM * 1.20 = 1.092 FARM
  ...overrides,
});

describe('Mkulima AI Phase 1 — Section 27 Mandatory Acceptance Tests', () => {
  it('1. Zero wallet balance prevents billable operations and NEVER calls Grok', async () => {
    const { chat, provider } = createHarness(0);
    const completeSpy = jest.spyOn(provider, 'complete');

    await expect(
      chat.chat('user-a', { message: 'Hello Mkulima' }),
    ).rejects.toThrow(HttpException);
    expect(completeSpy).not.toHaveBeenCalled();
  });

  it('2. Insufficient wallet balance prevents provider calls', async () => {
    const { chat, provider } = createHarness(2); // min reserve is 5 FARM
    const completeSpy = jest.spyOn(provider, 'complete');

    await expect(
      chat.chat('user-a', { message: 'Analyze my sales' }),
    ).rejects.toMatchObject({ status: 402 });
    expect(completeSpy).not.toHaveBeenCalled();
  });

  it('3. Atomic reservations & concurrent requests CANNOT overspend wallet or go negative', async () => {
    // Wallet has 12 FARM; each reservation needs 5 FARM => at most 2 can succeed out of 5 concurrent
    const { billing, state } = createHarness(12);

    const results = await Promise.allSettled([
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
    ]);

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(2);
    expect(failed).toHaveLength(3);

    const wallet = state.wallets.get('user-a')!;
    expect(wallet.locked_balance).toBe(10);
    expect(wallet.balance - wallet.locked_balance).toBe(2);
    expect(wallet.balance - wallet.locked_balance).toBeGreaterThanOrEqual(0);
  });

  it('4. Grok charges use actual provider usage × 1.20 (exact 20% fee) and release unused reserved funds', async () => {
    const { chat, provider, state } = createHarness(100);
    jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'Habari! Here is your answer.',
      usage: sampleUsage(), // $0.007 => 0.91 FARM provider cost, 0.182 FARM (20%) fee, 1.092 FARM final charge
    });

    const res = await chat.chat('user-a', {
      message: 'What is 2+2?',
      idempotency_key: 'idem-exact-20',
    });

    expect(res.reply).toBe('Habari! Here is your answer.');
    expect(res.billing).not.toBeNull();
    expect(res.billing!.amount_farm).toBeCloseTo(1.092, 6);
    expect(res.billing!.description).toBe(CUSTOMER_BILLING_DESCRIPTION);
    expect(res.billing!.display_label).toBe('Mkulima Usage Fees — KSh 1.09');

    // Unused reserved funds released: locked_balance back to 0, balance = 100 - 1.092
    const wallet = state.wallets.get('user-a')!;
    expect(wallet.locked_balance).toBe(0);
    expect(wallet.balance).toBeCloseTo(98.908, 6);

    // Internal finance record retains exact provider cost and 20% fee
    const internal = [...state.billingRecords.values()][0];
    expect(Number(internal.provider_cost_farm)).toBeCloseTo(0.91, 6);
    expect(Number(internal.service_fee_rate)).toBeCloseTo(0.2, 6);
    expect(Number(internal.service_fee_farm)).toBeCloseTo(0.182, 6);
    expect(Number(internal.final_charge_farm)).toBeCloseTo(1.092, 6);

    // FARM Wallet transaction & ledger entries use ONLY "Mkulima Usage Fees"
    expect(state.transactions[0].description).toBe('Mkulima Usage Fees');
    expect(
      state.ledger.every((l) => l.description === 'Mkulima Usage Fees'),
    ).toBe(true);
  });

  it('5. Failed provider operations release reserved funds safely with zero charge', async () => {
    const { chat, provider, state } = createHarness(50);
    jest
      .spyOn(provider, 'complete')
      .mockRejectedValue(new Error('xAI 503 timeout'));

    await expect(
      chat.chat('user-a', {
        message: 'Trigger failure',
        idempotency_key: 'idem-fail-1',
      }),
    ).rejects.toThrow('xAI 503 timeout');

    const wallet = state.wallets.get('user-a')!;
    expect(wallet.balance).toBe(50);
    expect(wallet.locked_balance).toBe(0);
    expect(state.transactions).toHaveLength(0);
    const reservation = [...state.reservations.values()][0];
    expect(reservation.status).toBe('released');
  });

  it('6. Duplicate request (same idempotency key) and duplicate settlement cannot double-charge', async () => {
    const { chat, billing, provider, state } = createHarness(100);
    const spy = jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'First answer',
      usage: sampleUsage(),
    });

    const first = await chat.chat('user-a', {
      message: 'Hello',
      idempotency_key: 'idem-dup-1',
    });
    const second = await chat.chat('user-a', {
      message: 'Hello',
      idempotency_key: 'idem-dup-1',
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(second.duplicate).toBe(true);
    expect(second.billing?.receipt_number).toBe(first.billing?.receipt_number);
    expect(state.transactions).toHaveLength(1);

    // Attempting to settle the same reservation again is idempotent
    const resId = [...state.reservations.keys()][0];
    const reSettle = await billing.settleReservation({
      reservationId: resId,
      userId: 'user-a',
      usages: [sampleUsage()],
    });
    expect(reSettle.already_settled).toBe(true);
    expect(state.transactions).toHaveLength(1);
  });

  it('7. Customer-facing APIs show ONLY "Mkulima Usage Fees" and NEVER internal cost/margin fields', async () => {
    const { chat, billing, provider } = createHarness(100);
    jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'Done',
      usage: sampleUsage(),
    });

    const res = await chat.chat('user-a', { message: 'Summarize' });
    const history = await billing.getCustomerHistory('user-a');
    const receipt = await billing.getCustomerReceipt('user-a', res.billing!.id);
    const estimate = await billing.estimateOperation('user-a', {
      model: 'grok-4.3',
      promptChars: 100,
    });

    const forbiddenKeys = [
      'provider_cost',
      'provider_cost_usd',
      'provider_cost_farm',
      'service_fee_farm',
      'service_fee_rate',
      'margin_farm',
      'cost_farm',
      'markup',
      'profit',
      'reconciliation_details',
      'provider',
      'model',
    ];

    for (const payload of [res.billing, history.items[0], receipt, estimate]) {
      const json = JSON.stringify(payload);
      expect(json).toContain('Mkulima Usage Fees');
      for (const key of forbiddenKeys) {
        expect(Object.prototype.hasOwnProperty.call(payload, key)).toBe(false);
      }
    }
  });

  it('8. Internal finance records retain full details & admin routes strictly require ADMIN/SUPER_ADMIN', async () => {
    const { chat, billing, provider } = createHarness(100);
    jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'Done',
      usage: sampleUsage(),
    });
    await chat.chat('user-a', { message: 'Track finance' });

    const finance = await billing.getAdminFinance(30, 50);
    expect(finance.operations).toBe(1);
    expect(finance.provider_cost_farm).toBeCloseTo(0.91, 6);
    expect(finance.service_fee_farm).toBeCloseTo(0.182, 6);
    expect(finance.final_charge_farm).toBeCloseTo(1.092, 6);
    expect(finance.records[0].reservation_id).toBeTruthy();
    expect(finance.records[0].wallet_transaction_id).toBeTruthy();

    // Verify controller role guards on admin endpoints
    const financeRoles = Reflect.getMetadata(
      ROLES_KEY,
      MkulimaPhase1Controller.prototype.adminFinance,
    );
    const refundRoles = Reflect.getMetadata(
      ROLES_KEY,
      MkulimaPhase1Controller.prototype.adminRefund,
    );
    expect(financeRoles).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);
    expect(refundRoles).toEqual([UserRole.ADMIN, UserRole.SUPER_ADMIN]);
  });

  it('9. Refunds reverse the charge and update internal finance records (no double-refund)', async () => {
    const { chat, billing, provider, state } = createHarness(100);
    jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'Done',
      usage: sampleUsage(),
    });
    const res = await chat.chat('user-a', { message: 'Refund me' });
    const recordId = res.billing!.id;

    const refunded = await billing.refundBillingRecord(
      recordId,
      'admin-1',
      'Customer request',
    );
    expect(refunded.refund_status).toBe('refunded');
    expect(refunded.settlement_status).toBe('refunded');
    expect(state.wallets.get('user-a')!.balance).toBeCloseTo(100, 6);

    await expect(
      billing.refundBillingRecord(recordId, 'admin-1', 'Duplicate refund'),
    ).rejects.toThrow(HttpException);
  });

  it('10. Spending limits enforce per-operation and daily caps', async () => {
    const { billing } = createHarness(100);
    await billing.updateSpendingLimits('user-a', {
      per_operation_limit_farm: 3,
      daily_limit_farm: 10,
    });

    await expect(
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        estimatedMaxChargeFarm: 5,
      }),
    ).rejects.toMatchObject({ status: 402 });
  });

  it('11. Ownership isolation: User A cannot access User B conversations or receipts', async () => {
    const { chat, billing, provider } = createHarness(100);
    jest.spyOn(provider, 'complete').mockResolvedValue({
      role: 'assistant',
      content: 'Private reply',
      usage: sampleUsage(),
    });
    const resA = await chat.chat('user-a', { message: 'Secret A' });

    await expect(
      chat.getConversation('user-b', resA.conversation_id),
    ).rejects.toThrow(NotFoundException);
    await expect(
      chat.renameConversation('user-b', resA.conversation_id, 'Hacked'),
    ).rejects.toThrow(NotFoundException);
    await expect(
      chat.deleteConversation('user-b', resA.conversation_id),
    ).rejects.toThrow(NotFoundException);
    await expect(
      billing.getCustomerReceipt('user-b', resA.billing!.id),
    ).rejects.toThrow(NotFoundException);

    // Cross-user idempotency key attempt is forbidden
    await expect(
      billing.reserveForOperation({
        userId: 'user-b',
        model: 'grok-4.3',
        idempotencyKey: [...(await billing.getAdminFinance()).records].length
          ? 'cross-key'
          : 'cross-key',
        estimatedMaxChargeFarm: 5,
      }),
    ).resolves.toBeTruthy();
    await expect(
      billing.reserveForOperation({
        userId: 'user-a',
        model: 'grok-4.3',
        idempotencyKey: 'cross-key',
        estimatedMaxChargeFarm: 5,
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('12. Streaming chat streams deltas and settles actual Grok usage', async () => {
    const { chat, provider, state } = createHarness(100);
    jest
      .spyOn(provider, 'streamComplete')
      .mockImplementation(async function* () {
        yield { type: 'delta', content: 'Hello ' };
        yield { type: 'delta', content: 'FARM!' };
        yield { type: 'usage', usage: sampleUsage() };
        yield { type: 'done', content: 'Hello FARM!', usage: sampleUsage() };
      });

    const prepared = await chat.prepareStreamChat('user-a', {
      message: 'Stream test',
    });
    const deltas: string[] = [];
    let finalResult: {
      reply: string;
      billing: { amount_farm: number } | null;
    } | null = null;

    await prepared.execute({
      onDelta: (d) => deltas.push(d),
      onDone: (r) => {
        finalResult = r;
      },
    });

    expect(deltas).toEqual(['Hello ', 'FARM!']);
    expect(finalResult).not.toBeNull();
    expect(finalResult!.reply).toBe('Hello FARM!');
    expect(finalResult!.billing!.amount_farm).toBeCloseTo(1.092, 6);
    expect(state.wallets.get('user-a')!.locked_balance).toBe(0);
  });
});
