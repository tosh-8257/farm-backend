import algosdk from 'algosdk';
import { randomBytes } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { WithdrawService } from '../withdraw.service';
import { OnchainWithdrawService } from './onchain-withdraw.service';
import {
  assetUnitsFor,
  hasAtMostDecimals,
  onchainWithdrawConfig,
  unitsToAmount,
} from './onchain-withdraw.config';
import { AlgorandWalletClient } from '../../chain-wallet/algorand-wallet.client';

jest.mock('../../business-ops/business-wallet', () => ({
  businessWalletEnabled: () => true,
  internalMove: jest.fn().mockResolvedValue({}),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { internalMove } = require('../../business-ops/business-wallet') as {
  internalMove: jest.Mock;
};

const addr = () => algosdk.generateAccount().addr.toString();
const RESERVE = addr();
const FUNDER = addr();
const USER_ADDR = addr();
const FARM_ASA = '3759208862';
const USDC_ASA = '10458941'; // testnet USDC

const ENV: Record<string, string> = {
  ONCHAIN_WITHDRAWALS_ENABLED: 'true',
  CHAIN_WALLETS_ENABLED: 'true',
  ALGORAND_NETWORK: 'testnet',
  ALGORAND_NODE_URL: 'https://node.example',
  ALGORAND_INDEXER_URL: 'https://indexer.example',
  ALGORAND_FUNDER_MNEMONIC: 'unused-in-tests',
  WALLET_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  USDC_ASA_ID: USDC_ASA,
  FARM_ASA_ID: FARM_ASA,
  FARM_RESERVE_ADDRESS: RESERVE,
  FARM_RESERVE_MNEMONIC: 'unused-in-tests',
  WITHDRAWAL_DAILY_MAX_COUNT: '0',
};

// ---------------------------------------------------------------- fake DB
type Row = Record<string, any>;
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond === null) return v === null || v === undefined;
    if (cond instanceof Date) return +v === +cond;
    if (typeof cond === 'object' && !Array.isArray(cond)) {
      if ('in' in cond) return cond.in.includes(v);
      if ('notIn' in cond) return !cond.notIn.includes(v);
      if ('not' in cond) return v !== cond.not;
      if ('gte' in cond) return +v >= +cond.gte;
      if ('lt' in cond) return +v < +cond.lt;
      if ('lte' in cond) return +v <= +cond.lte;
      return true;
    }
    return v === cond;
  });
}

function fakeDb(balance: number) {
  const wallet = {
    id: 'w-user',
    user_id: 'user-1',
    balance,
    locked_balance: 0,
    is_frozen: false,
    is_active: true,
    wallet_type: 'user',
  };
  const adminWallet = { id: 'w-admin', balance: 0 };
  const t = {
    onchain: [] as Row[],
    withdrawals: [] as Row[],
    transactions: [] as Row[],
    ledger: [] as Row[],
    audit: [] as Row[],
    chainTx: [] as Row[],
  };
  const tick = () => new Promise((r) => setImmediate(r));
  const client = (undo: Array<() => void>) => {
    const push = (arr: Row[], row: Row) => {
      arr.push(row);
      undo.push(() => arr.splice(arr.indexOf(row), 1));
      return row;
    };
    const patch = (row: Row, data: Row) => {
      const prev = { ...row };
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined) continue;
        row[k] =
          v && typeof v === 'object' && 'increment' in v
            ? Number(row[k] ?? 0) + Number(v.increment)
            : v;
      }
      row.updated_at = new Date();
      undo.push(() => Object.assign(row, prev));
    };
    const c: any = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
        await tick();
        const sql = strings.join('?');
        if (sql.includes('pg_advisory_xact_lock')) return 1;
        const [amount] = values;
        if (sql.includes('locked_balance = COALESCE(locked_balance, 0) +')) {
          if (
            wallet.is_frozen ||
            wallet.balance - wallet.locked_balance < amount
          )
            return 0;
          patch(wallet, { locked_balance: wallet.locked_balance + amount });
          return 1;
        }
        if (sql.includes('SET balance = COALESCE(balance, 0) -')) {
          if (wallet.balance < amount) return 0;
          patch(wallet, {
            balance: wallet.balance - amount,
            locked_balance: Math.max(wallet.locked_balance - amount, 0),
          });
          return 1;
        }
        patch(wallet, {
          locked_balance: Math.max(wallet.locked_balance - amount, 0),
        });
        return 1;
      },
      wallets: {
        findFirst: async () => ({ ...wallet }),
        update: async ({ where, data }: any) => {
          if (where.id === adminWallet.id) patch(adminWallet, data);
          return {};
        },
      },
      users: { findFirst: async () => ({ wallets: [adminWallet] }) },
      user_chain_wallets: {
        findUnique: async ({ where }: any) =>
          where.address === USER_ADDR ? { address: USER_ADDR } : null,
      },
      business_chain_wallets: { findUnique: async () => null },
      project_escrows: { findFirst: async () => null },
      onchain_withdrawals: {
        findUnique: async ({ where }: any) => {
          const k = where.user_id_idempotency_key;
          const row = k
            ? t.onchain.find(
                (r) =>
                  r.user_id === k.user_id &&
                  r.idempotency_key === k.idempotency_key,
              )
            : t.onchain.find((r) => r.reference === where.reference);
          return row ? { ...row } : null;
        },
        create: async ({ data }: any) => {
          await tick();
          if (
            t.onchain.some(
              (r) =>
                r.user_id === data.user_id &&
                r.idempotency_key === data.idempotency_key,
            )
          )
            throw Object.assign(new Error('unique'), { code: 'P2002' });
          return {
            ...push(t.onchain, {
              id: `oc-${t.onchain.length + 1}`,
              attempts: 0,
              tx_id: null,
              created_at: new Date(),
              updated_at: new Date(),
              next_attempt_at: new Date(),
              ...data,
            }),
          };
        },
        updateMany: async ({ where, data }: any) => {
          await tick();
          const rows = t.onchain.filter((r) => matches(r, where));
          rows.forEach((r) => patch(r, data));
          return { count: rows.length };
        },
        update: async ({ where, data }: any) => {
          const r = t.onchain.find((x) => x.reference === where.reference)!;
          patch(r, data);
          return r;
        },
        aggregate: async ({ where }: any) => {
          const rows = t.onchain.filter((r) => matches(r, where));
          return {
            _sum: {
              amount_farm: rows.reduce((a, r) => a + Number(r.amount_farm), 0),
              asset_units: rows.reduce((a, r) => a + BigInt(r.asset_units), 0n),
            },
          };
        },
        findMany: async ({ where }: any) =>
          t.onchain.filter((r) => matches(r, where)).map((r) => ({ ...r })),
        groupBy: async () => [],
      },
      withdrawal: {
        create: async ({ data }: any) =>
          push(t.withdrawals, {
            id: `wd-${t.withdrawals.length + 1}`,
            createdAt: new Date(),
            ...data,
          }),
        findUnique: async ({ where }: any) =>
          t.withdrawals.find((w) => w.reference === where.reference) ?? null,
        updateMany: async ({ where, data }: any) => {
          await tick();
          const rows = t.withdrawals.filter((w) => matches(w, where));
          rows.forEach((r) => patch(r, data));
          return { count: rows.length };
        },
        aggregate: async () => ({ _count: { _all: 0 }, _sum: { amount: 0 } }),
      },
      transactions: {
        create: async ({ data }: any) =>
          push(t.transactions, {
            id: `tx-${t.transactions.length + 1}`,
            ...data,
          }),
        findUnique: async ({ where }: any) =>
          t.transactions.find(
            (x) =>
              x.id === where.id ||
              x.transaction_reference === where.transaction_reference,
          ) ?? null,
        update: async ({ where, data }: any) => {
          const r = t.transactions.find((x) => x.id === where.id)!;
          patch(r, data);
          return r;
        },
      },
      ledger_entries: { create: async ({ data }: any) => push(t.ledger, data) },
      blockchain_transactions: {
        create: async ({ data }: any) => push(t.chainTx, data),
      },
      audit_logs: { create: async ({ data }: any) => push(t.audit, data) },
    };
    return c;
  };
  const root = client([]);
  root.$transaction = async (cb: any) => {
    const undo: Array<() => void> = [];
    try {
      return await cb(client(undo));
    } catch (e) {
      undo.reverse().forEach((f) => f());
      throw e;
    }
  };
  return { prisma: root, wallet, adminWallet, ...t };
}

// --------------------------------------------------------------- harness
describe('OnchainWithdrawService', () => {
  const saved = { ...process.env };
  let db: ReturnType<typeof fakeDb>;
  let chain: any;
  let auth: any;
  let security: any;
  let svc: OnchainWithdrawService;
  let broadcast: jest.Mock;
  let to: string;
  let n = 0;
  const key = () => `key-${++n}-abcdefgh`;
  const flush = async () => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };

  function build(balance = 10_000) {
    db = fakeDb(balance);
    broadcast = jest.fn().mockResolvedValue(undefined);
    const prepared = () => ({
      txId: `TX${String(++n).padStart(50, 'A')}`,
      lastValid: 1_000n,
      broadcast,
    });
    chain = {
      funderAddress: () => FUNDER,
      funder: () => ({ address: FUNDER, scheme: 'ed25519', wipe: jest.fn() }),
      hotSigner: () => null,
      optInStatus: jest.fn().mockResolvedValue('opted_in'),
      algoInfo: jest
        .fn()
        .mockResolvedValue({ amount: 100_000_000_000n, minBalance: 100_000n }),
      assetBalance: jest.fn().mockResolvedValue(10n ** 15n),
      prepareReservePayout: jest
        .fn()
        .mockImplementation(async () => prepared()),
      preparePayout: jest.fn().mockImplementation(async () => prepared()),
      waitConfirmed: jest.fn().mockResolvedValue(123n),
      txStatus: jest.fn().mockResolvedValue('unknown'),
      currentRound: jest.fn().mockResolvedValue(10n),
    };
    const rates = {
      algoKes: jest.fn().mockResolvedValue({
        rate: 39.8,
        mid: 40,
        spread_bps: 50,
        source: 'test',
        at: new Date(),
      }),
      usdcKes: jest.fn().mockResolvedValue({
        rate: 128.355,
        mid: 129,
        spread_bps: 50,
        source: 'test',
        at: new Date(),
      }),
    };
    const currency = {
      getCurrentRate: jest.fn().mockResolvedValue({ farm_kes_rate: 1 }),
    };
    auth = { verifyPin: jest.fn().mockResolvedValue(true) };
    security = { verifyDevice: jest.fn().mockResolvedValue({ trusted: true }) };
    const cache = {
      cacheInvalidatePattern: jest.fn().mockResolvedValue(undefined),
      cacheDelete: jest.fn().mockResolvedValue(undefined),
    };
    const websocket = { emitBalanceUpdate: jest.fn() };
    const notifications = {
      sendNotification: jest.fn().mockResolvedValue(true),
    };
    const withdraw = new WithdrawService(
      db.prisma,
      auth,
      security,
      {} as any,
      cache as any,
      notifications as any,
      currency as any,
      websocket as any,
      {} as any,
    );
    svc = new OnchainWithdrawService(
      db.prisma,
      withdraw,
      chain,
      rates as any,
      currency as any,
      auth,
      cache as any,
      websocket as any,
      security,
    );
  }

  const req = (over: Record<string, unknown> = {}) => ({
    asset: 'FARM',
    amount: 1_000,
    address: to,
    pin: '1234',
    idempotency_key: key(),
    ...over,
  });

  /** Create without the automatic background send, so tests drive it. */
  async function createQueued(over: Record<string, unknown> = {}) {
    const spy = jest.spyOn(svc, 'processOne').mockResolvedValue('skipped');
    const r = await svc.create('user-1', req(over));
    await flush();
    spy.mockRestore();
    return r;
  }

  beforeEach(() => {
    Object.assign(process.env, ENV);
    to = addr();
    build();
    internalMove.mockClear();
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  // ------------------------------------------------------------ pure maths
  it('rounds payouts down and formats base units', () => {
    expect(assetUnitsFor(985, 40.2, 6)).toBe(24502487n);
    expect(assetUnitsFor(0, 40, 6)).toBe(0n);
    expect(unitsToAmount(24502487n, 6)).toBe('24.502487');
    expect(unitsToAmount(98500n, 2)).toBe('985');
    expect(hasAtMostDecimals(10.25, 2)).toBe(true);
    expect(hasAtMostDecimals(10.255, 2)).toBe(false);
  });

  it('is off by default and refuses mainnet USDC other than ASA 31566704', () => {
    delete process.env.ONCHAIN_WITHDRAWALS_ENABLED;
    expect(onchainWithdrawConfig().enabled).toBe(false);
    const c = onchainWithdrawConfig({
      ...ENV,
      ALGORAND_NETWORK: 'mainnet',
      ALGORAND_ALLOW_MAINNET: 'true',
      USDC_ASA_ID: '12345',
    });
    expect(c.assets.map((a) => a.asset)).not.toContain('USDC');
    expect(c.problems.join(' ')).toMatch(/31566704/);
    expect(c.enabled).toBe(false);
  });

  it('flag off: create is refused and nothing is held', async () => {
    process.env.ONCHAIN_WITHDRAWALS_ENABLED = 'false';
    await expect(svc.create('user-1', req() as any)).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(db.wallet.locked_balance).toBe(0);
  });

  // ------------------------------------------------------------ validation
  it('validates the Algorand address checksum before any hold', async () => {
    // change a data character (the last one carries padding bits)
    const bad = to.slice(0, 10) + (to[10] === 'A' ? 'B' : 'A') + to.slice(11);
    expect(AlgorandWalletClient.isValidAddress(to)).toBe(true);
    expect(AlgorandWalletClient.isValidAddress(bad)).toBe(false);
    await expect(
      svc.create('user-1', req({ address: bad }) as any),
    ).rejects.toThrow(/not a valid Algorand address/);
    await expect(
      svc.create('user-1', req({ address: '0xabc' }) as any),
    ).rejects.toThrow(/not a valid Algorand address/);
    expect(db.wallet.locked_balance).toBe(0);
    expect(db.onchain).toHaveLength(0);
  });

  it('refuses FARM-internal addresses (reserve, funder, custodial)', async () => {
    for (const a of [RESERVE, FUNDER, USER_ADDR])
      await expect(
        svc.create('user-1', req({ address: a }) as any),
      ).rejects.toThrow(/belongs to a FARM account/);
    expect(db.wallet.locked_balance).toBe(0);
  });

  it('rejects amounts below the minimum, above the maximum or with >2 decimals', async () => {
    await expect(
      svc.create('user-1', req({ amount: 50 }) as any),
    ).rejects.toThrow(/Minimum on-chain withdrawal is 100 FARM/);
    await expect(
      svc.create('user-1', req({ amount: 300_000 }) as any),
    ).rejects.toThrow(/Maximum on-chain withdrawal/);
    await expect(
      svc.create('user-1', req({ amount: 100.123 }) as any),
    ).rejects.toThrow(/2 decimal/);
  });

  it('requires a PIN or a trusted biometric device', async () => {
    await expect(
      svc.create('user-1', req({ pin: undefined }) as any),
    ).rejects.toThrow(/PIN is required/);
    security.verifyDevice.mockResolvedValue({ trusted: false });
    await expect(
      svc.create(
        'user-1',
        req({
          pin: undefined,
          biometric_auth: true,
          device_fingerprint: 'fp',
        }) as any,
      ),
    ).rejects.toThrow(ForbiddenException);
    auth.verifyPin.mockRejectedValue(new BadRequestException('Invalid PIN'));
    await expect(svc.create('user-1', req() as any)).rejects.toThrow(
      /Invalid PIN/,
    );
    expect(db.wallet.locked_balance).toBe(0);
  });

  it('requires an idempotency key', async () => {
    await expect(
      svc.create('user-1', req({ idempotency_key: undefined }) as any),
    ).rejects.toThrow(/idempotency key/);
  });

  // --------------------------------------------------------------- opt-in
  it('ASA: a receiver that has not opted in gets a clear error and nothing is held', async () => {
    chain.optInStatus.mockResolvedValue('not_opted_in');
    await expect(
      svc.create('user-1', req({ asset: 'USDC' }) as any),
    ).rejects.toThrow(/has not opted in to USDC \(ASA 10458941\)/);
    await expect(
      svc.create('user-1', req({ asset: 'FARM' }) as any),
    ).rejects.toThrow(/has not opted in to FARM/);
    chain.optInStatus.mockResolvedValue('unknown');
    await expect(
      svc.create('user-1', req({ asset: 'USDC' }) as any),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(db.wallet.locked_balance).toBe(0);
  });

  it('ALGO: no opt-in needed, but an empty receiver must get at least 0.1 ALGO', async () => {
    chain.algoInfo.mockImplementation(async (a: string) =>
      a === to
        ? { amount: 0n, minBalance: 0n }
        : { amount: 100_000_000_000n, minBalance: 100_000n },
    );
    process.env.ONCHAIN_WITHDRAW_MIN_FARM = '1';
    await expect(
      svc.create('user-1', req({ asset: 'ALGO', amount: 3 }) as any),
    ).rejects.toThrow(/at least 0.1 ALGO/);
    expect(chain.optInStatus).not.toHaveBeenCalled();
  });

  it('quote previews fee, settlement, asset amount and the opt-in state', async () => {
    chain.optInStatus.mockResolvedValue('not_opted_in');
    const { data } = await svc.quote({
      asset: 'USDC',
      amount: 1_000,
      address: to,
    });
    expect(data.fee_farm).toBe(15);
    expect(data.settlement_farm).toBe(985);
    // 985 KSh / (129 * 1.005) = 7.59767... USDC, rounded down
    expect(data.asset_amount).toBe('7.59767');
    expect(data.opt_in).toBe('not_opted_in');
    expect(data.warnings.join(' ')).toMatch(/opted in to USDC/);
    expect(db.wallet.locked_balance).toBe(0);
  });

  // ------------------------------------------------------------ fee + hold
  it('applies the 1.5% withdrawal fee and holds the full amount on create', async () => {
    const r = await createQueued({ asset: 'ALGO' });
    expect(r.status).toBe('queued');
    expect(r.fee_farm).toBe(15);
    expect(r.settlement_farm).toBe(985);
    // 985 / (40 * 1.005) ALGO
    expect(r.asset_amount).toBe('24.502487');
    expect(db.wallet.locked_balance).toBe(1_000);
    expect(db.wallet.balance).toBe(10_000);
    expect(db.withdrawals[0]).toMatchObject({
      method: 'ONCHAIN',
      status: 'PENDING',
      cryptoAsset: 'ALGO',
    });
    expect(db.onchain[0]).toMatchObject({
      source_role: 'funder',
      from_address: FUNDER,
    });
    expect(db.audit.map((a) => a.action)).toContain(
      'withdrawal.onchain_requested',
    );
  });

  it('FARM pays out 1:1 from the reserve; ALGO/USDC from the hot wallet', async () => {
    const r = await createQueued({ asset: 'FARM' });
    expect(r.asset_amount).toBe('985');
    expect(db.onchain[0]).toMatchObject({
      source_role: 'reserve',
      from_address: RESERVE,
      asset_units: 98_500n,
    });
    const hot = addr();
    process.env.ONCHAIN_WITHDRAW_HOT_MNEMONIC = 'set';
    process.env.ONCHAIN_WITHDRAW_HOT_ADDRESS = hot;
    await createQueued({ asset: 'USDC' });
    expect(db.onchain[1]).toMatchObject({
      source_role: 'hot',
      from_address: hot,
    });
  });

  it('insufficient balance holds nothing', async () => {
    build(500);
    await expect(svc.create('user-1', req() as any)).rejects.toThrow(
      /Insufficient balance/,
    );
    expect(db.onchain).toHaveLength(0);
    expect(db.withdrawals).toHaveLength(0);
  });

  it('refuses before holding when the payout wallet lacks liquidity', async () => {
    chain.assetBalance.mockResolvedValue(1_000n);
    await expect(svc.create('user-1', req() as any)).rejects.toThrow(
      /temporarily unavailable/,
    );
    expect(db.wallet.locked_balance).toBe(0);
  });

  it('enforces the per-user daily on-chain cap inside the hold transaction', async () => {
    process.env.ONCHAIN_WITHDRAW_USER_DAILY_MAX_FARM = '1500';
    await createQueued();
    await expect(svc.create('user-1', req() as any)).rejects.toThrow(
      /Daily on-chain withdrawal limit is 1,500 FARM/,
    );
    expect(db.wallet.locked_balance).toBe(1_000);
    expect(db.onchain).toHaveLength(1);
  });

  // ------------------------------------------------------------ idempotency
  it('the same idempotency key never creates a second withdrawal or hold', async () => {
    jest.spyOn(svc, 'processOne').mockResolvedValue('skipped');
    const body = req();
    const [a, b] = await Promise.all([
      svc.create('user-1', body as any),
      svc.create('user-1', body as any),
    ]);
    const c = await svc.create('user-1', body);
    expect(a.reference).toBe(b.reference);
    expect(c.reference).toBe(a.reference);
    expect(c.idempotent_replay).toBe(true);
    expect(db.onchain).toHaveLength(1);
    expect(db.withdrawals).toHaveLength(1);
    expect(db.wallet.locked_balance).toBe(1_000);
    await expect(
      svc.create('user-1', { ...body, amount: 2_000 } as any),
    ).rejects.toThrow(ConflictException);
  });

  // ---------------------------------------------------------- send + settle
  it('sends once, records the txId before broadcast and settles on confirmation', async () => {
    const r = await createQueued({ asset: 'USDC' });
    const order: string[] = [];
    broadcast.mockImplementation(async () => {
      order.push(db.onchain[0].tx_id ? 'txid-saved' : 'no-txid');
    });
    const [x, y] = await Promise.all([
      svc.processOne(r.reference),
      svc.processOne(r.reference),
    ]);
    expect([x, y].sort()).toEqual(['confirmed', 'skipped']);
    expect(chain.preparePayout).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['txid-saved']);
    expect(db.onchain[0]).toMatchObject({
      status: 'confirmed',
      confirmed_round: 123n,
    });
    expect(db.withdrawals[0].status).toBe('COMPLETED');
    expect(db.wallet.balance).toBe(9_000);
    expect(db.wallet.locked_balance).toBe(0);
    expect(db.adminWallet.balance).toBe(15);
    expect(db.chainTx[0]).toMatchObject({ tx_hash: db.onchain[0].tx_id });
    const s = await svc.status('user-1', r.reference);
    expect(s.data.explorer_url).toContain(db.onchain[0].tx_id);
  });

  it('FARM payouts are signed by the reserve path (fee pooled by the funder)', async () => {
    const r = await createQueued({ asset: 'FARM' });
    await svc.processOne(r.reference);
    expect(chain.prepareReservePayout).toHaveBeenCalledWith(
      expect.objectContaining({
        to,
        amount: 98_500n,
        assetId: BigInt(FARM_ASA),
      }),
    );
    expect(chain.preparePayout).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------- failure paths
  it('node rejection releases the hold (refund) exactly once', async () => {
    const r = await createQueued();
    broadcast.mockRejectedValue(
      Object.assign(new Error('overspend'), { status: 400 }),
    );
    expect(await svc.processOne(r.reference)).toBe('failed');
    expect(db.onchain[0].status).toBe('failed');
    expect(db.withdrawals[0].status).toBe('FAILED');
    expect(db.wallet.locked_balance).toBe(0);
    expect(db.wallet.balance).toBe(10_000);
    expect(await svc.failAndRefund(db.onchain[0], 'again')).toBe('failed');
    expect(db.wallet.balance).toBe(10_000);
    expect(db.audit.map((a) => a.action)).toContain(
      'withdrawal.onchain_refunded',
    );
  });

  it('an unclear broadcast keeps the hold until the txn confirms or expires', async () => {
    const r = await createQueued();
    broadcast.mockRejectedValue(new Error('socket hang up'));
    chain.waitConfirmed.mockResolvedValue(null);
    expect(await svc.processOne(r.reference)).toBe('submitted');
    expect(db.wallet.locked_balance).toBe(1_000);

    // still inside lastValid: wait, never re-send, never refund
    chain.txStatus.mockResolvedValue('unknown');
    chain.currentRound.mockResolvedValue(999n);
    await svc.reconcile();
    expect(db.onchain[0].status).toBe('submitted');
    expect(broadcast).toHaveBeenCalledTimes(1);
    await expect(svc.adminCancel(r.reference, 'admin-1')).rejects.toThrow(
      ConflictException,
    );

    // past lastValid and unknown: refund
    chain.currentRound.mockResolvedValue(1_001n);
    await svc.reconcile();
    expect(db.onchain[0].status).toBe('failed');
    expect(db.wallet.locked_balance).toBe(0);
    expect(db.wallet.balance).toBe(10_000);
  });

  it('reconcile settles a submitted payout once the chain confirms it', async () => {
    const r = await createQueued();
    chain.waitConfirmed.mockResolvedValue(null);
    await svc.processOne(r.reference);
    chain.txStatus.mockResolvedValue('confirmed');
    await svc.reconcile();
    expect(db.onchain[0].status).toBe('confirmed');
    expect(db.withdrawals[0].status).toBe('COMPLETED');
    expect(db.wallet.balance).toBe(9_000);
    // a confirmed payout can never be refunded
    await expect(svc.adminCancel(r.reference, 'admin-1')).rejects.toThrow(
      ForbiddenException,
    );
    expect(db.wallet.balance).toBe(9_000);
  });

  it('re-checks opt-in before sending and refunds if the receiver opted out', async () => {
    const r = await createQueued({ asset: 'USDC' });
    chain.optInStatus.mockResolvedValue('not_opted_in');
    expect(await svc.processOne(r.reference)).toBe('failed');
    expect(broadcast).not.toHaveBeenCalled();
    expect(db.wallet.locked_balance).toBe(0);
  });

  it('a signing error before broadcast requeues without sending or refunding', async () => {
    const r = await createQueued({ asset: 'USDC' });
    chain.preparePayout.mockRejectedValueOnce(new Error('node down'));
    expect(await svc.processOne(r.reference)).toBe('queued');
    expect(db.onchain[0]).toMatchObject({ status: 'queued', tx_id: null });
    expect(db.wallet.locked_balance).toBe(1_000);
  });

  it('admin cancel of a never-sent payout refunds; business payouts go back to the business wallet', async () => {
    const r = await createQueued();
    db.onchain[0].business_wallet_id = 'w-biz';
    db.onchain[0].business_id = 'biz-1';
    await expect(
      svc.adminCancel(r.reference, 'admin-1', 'wrong address'),
    ).resolves.toEqual({
      data: { status: 'failed' },
    });
    expect(db.wallet.locked_balance).toBe(0);
    expect(internalMove).toHaveBeenCalledWith(
      db.prisma,
      expect.objectContaining({
        fromId: 'w-user',
        toId: 'w-biz',
        amount: 1_000,
        kind: 'business_payout_funding_reversal',
      }),
    );
  });

  it('turning the flag off stops new sends but still settles in-flight payouts', async () => {
    const r = await createQueued();
    chain.waitConfirmed.mockResolvedValue(null);
    await svc.processOne(r.reference);
    const q = await createQueued();
    process.env.ONCHAIN_WITHDRAWALS_ENABLED = 'false';
    chain.txStatus.mockResolvedValue('confirmed');
    await svc.reconcile();
    expect(db.onchain.find((x) => x.reference === r.reference)?.status).toBe(
      'confirmed',
    );
    expect(db.onchain.find((x) => x.reference === q.reference)?.status).toBe(
      'queued',
    );
    expect(await svc.processOne(q.reference)).toBe('disabled');
  });
});
