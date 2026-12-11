import { checkFamAmount, famTradeEnabled, famTradeLimits } from './fam-rules';
import { FamTradeService } from './fam-trade.service';
import type { PrismaService } from '../database/prisma.service';
import type { AlgorandWalletClient } from '../chain-wallet/algorand-wallet.client';
import type { FamWalletService } from './fam-wallet.service';

jest.mock('../chain-wallet/key-vault', () => ({
  walletSigner: () => ({ wipe: jest.fn() }),
}));

describe('fam trade rules', () => {
  const l = famTradeLimits({});
  it('caps', () => {
    expect(checkFamAmount(1, 0, l)).toBeNull();
    expect(checkFamAmount(0, 0, l)).toMatch(/above 0/);
    expect(checkFamAmount(1001, 0, l)).toMatch(/Maximum/);
    expect(checkFamAmount(10, 4995, l)).toMatch(/Daily/);
  });
  it('flags', () => {
    expect(famTradeEnabled({ FAM_TRADE_ENABLED: 'true' })).toBe(false);
    expect(
      famTradeEnabled({
        FAM_TRADE_ENABLED: 'true',
        FAM_WALLET_ENABLED: 'true',
      }),
    ).toBe(true);
  });
});

function setup(opts: { debit: number; broadcastFails?: boolean }) {
  const orders = new Map<string, Record<string, unknown>>();
  const txRec: Record<string, unknown>[] = [];
  const walletUpdates: unknown[] = [];
  const prisma: Record<string, unknown> = {
    user_chain_wallets: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ address: 'UADDR', status: 'ready' }),
    },
    wallets: {
      findFirst: jest.fn().mockResolvedValue({ id: 'w1' }),
      update: jest.fn((a: unknown) => {
        walletUpdates.push(a);
        return Promise.resolve({});
      }),
    },
    fam_orders: {
      findFirst: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      create: jest.fn((a: { data: Record<string, unknown> }) => {
        const o = { id: 'o1', tx_id: null, error: null, ...a.data };
        orders.set('o1', o);
        return Promise.resolve(o);
      }),
      update: jest.fn((a: { data: Record<string, unknown> }) => {
        Object.assign(orders.get('o1')!, a.data);
        return Promise.resolve(orders.get('o1'));
      }),
      updateMany: jest.fn(
        (a: { where: { status?: unknown }; data: Record<string, unknown> }) => {
          const o = orders.get('o1')!;
          const st = a.where.status;
          const ok =
            st === undefined ||
            st === o.status ||
            (typeof st === 'object' &&
              (st as { in: string[] }).in.includes(o.status as string));
          if (ok) Object.assign(o, a.data);
          return Promise.resolve({ count: ok ? 1 : 0 });
        },
      ),
      findUnique: jest.fn(() => Promise.resolve(orders.get('o1'))),
    },
    transactions: {
      create: jest.fn((a: { data: Record<string, unknown> }) => {
        txRec.push(a.data);
        return Promise.resolve({ id: 't1', ...a.data });
      }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 't1', sender_wallet_id: 'w1' }),
    },
    ledger_entries: { create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(opts.debit),
  };
  prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma));
  const broadcast = opts.broadcastFails
    ? jest.fn().mockRejectedValue({ status: 400 })
    : jest.fn().mockResolvedValue(undefined);
  const chain = {
    optInStatus: jest.fn().mockResolvedValue('opted_in'),
    prepareReservePayout: jest
      .fn()
      .mockResolvedValue({ txId: 'TX', lastValid: 9n, broadcast }),
    prepareFarmTransfer: jest
      .fn()
      .mockResolvedValue({ txId: 'TXS', lastValid: 9n, send: jest.fn() }),
    waitConfirmed: jest.fn().mockResolvedValue(3n),
    assetBalance: jest.fn().mockResolvedValue(5_000_000n),
  };
  const svc = new FamTradeService(
    prisma as unknown as PrismaService,
    chain as unknown as AlgorandWalletClient,
    {} as FamWalletService,
  );
  return { svc, orders, txRec, walletUpdates, chain };
}

describe('FamTradeService', () => {
  const env = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, {
      FAM_WALLET_ENABLED: 'true',
      FAM_TRADE_ENABLED: 'true',
      FAM_ASA_ID: '3808875871',
      FARM_RESERVE_ADDRESS: 'RESERVE',
    });
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it('buy: debits FARM, sends FAM 1:1, completes', async () => {
    const { svc, orders, chain } = setup({ debit: 1 });
    const r = await svc.buy('u1', 1);
    expect(chain.prepareReservePayout).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1_000_000n, to: 'UADDR' }),
    );
    expect(r.data.status).toBe('completed');
    expect(orders.get('o1')!.tx_id).toBe('TX');
  });

  it('buy: insufficient FARM never sends', async () => {
    const { svc, chain } = setup({ debit: 0 });
    await expect(svc.buy('u1', 1)).rejects.toThrow('Not enough FARM');
    expect(chain.prepareReservePayout).not.toHaveBeenCalled();
  });

  it('buy: rejected send refunds FARM', async () => {
    const { svc, orders, walletUpdates } = setup({
      debit: 1,
      broadcastFails: true,
    });
    await expect(svc.buy('u1', 1)).rejects.toThrow(/returned/);
    expect(orders.get('o1')!.status).toBe('refunded');
    expect(walletUpdates).toHaveLength(1);
  });

  it('sell: sends FAM to reserve, credits FARM once', async () => {
    const { svc, chain, txRec } = setup({ debit: 1 });
    const r = await svc.sell('u1', 1);
    expect(chain.prepareFarmTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'RESERVE', amount: 1_000_000n }),
    );
    expect(r.data.status).toBe('completed');
    expect(
      txRec.filter((t) => (t.metadata as { kind: string }).kind === 'fam_sell'),
    ).toHaveLength(1);
  });
});
