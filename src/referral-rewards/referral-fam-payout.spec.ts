import {
  decidePayout,
  famPayoutEnabled,
  famPayoutLimits,
  famToBaseUnits,
} from './referral-fam-payout';
import { ReferralFamPayoutService } from './referral-fam-payout.service';
import type { PrismaService } from '../database/prisma.service';
import type { AlgorandWalletClient } from '../chain-wallet/algorand-wallet.client';
import type { ReferralRewardsService } from './referral-rewards.service';
import type { FeeTopupService } from '../chain-wallet/fee-topup.service';

jest.mock('../chain-wallet/key-vault', () => ({
  walletSigner: () => ({ wipe: jest.fn() }),
}));

describe('referral FAM payout helpers', () => {
  it('needs both flags', () => {
    expect(famPayoutEnabled({ REFERRAL_REWARDS_ENABLED: 'true' })).toBe(false);
    expect(
      famPayoutEnabled({
        REFERRAL_REWARDS_ENABLED: 'true',
        REFERRAL_FAM_PAYOUT_ENABLED: 'true',
      }),
    ).toBe(true);
  });
  it('converts FAM to base units exactly', () => {
    expect(famToBaseUnits(20)).toBe(20_000_000n);
    expect(famToBaseUnits('130.5')).toBe(130_500_000n);
  });
  it('applies caps', () => {
    const limits = famPayoutLimits({});
    expect(limits.maxPerReward).toBe(130);
    expect(decidePayout({ amount: 130, paidToday: 0, limits })).toEqual({
      pay: true,
    });
    expect(decidePayout({ amount: 131, paidToday: 0, limits })).toMatchObject({
      reason: 'over_max_per_reward',
    });
    expect(decidePayout({ amount: 50, paidToday: 1990, limits })).toMatchObject(
      {
        reason: 'daily_cap',
      },
    );
  });
});

describe('ReferralFamPayoutService.run', () => {
  const env = { ...process.env };
  beforeEach(() => {
    Object.assign(process.env, {
      REFERRAL_REWARDS_ENABLED: 'true',
      REFERRAL_FAM_PAYOUT_ENABLED: 'true',
      FAM_ASA_ID: '3808875871',
      REFERRAL_PAYOUT_SOURCE: 'farm_reserve',
    });
  });
  afterEach(() => {
    process.env = { ...env };
  });

  function setup(optIn: 'opted_in' | 'not_opted_in') {
    const updates: Array<Record<string, unknown>> = [];
    const prisma = {
      referral_rewards: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([]) // reconcile
          .mockResolvedValueOnce([
            {
              id: 'r1',
              amount: 20,
              referrer_user_id: 'u1',
              milestone: 'signup',
            },
          ]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn((a: { data: Record<string, unknown> }) => {
          updates.push(a.data);
          return Promise.resolve({});
        }),
      },
      audit_logs: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({}),
      },
      user_chain_wallets: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ address: 'ADDR', status: 'ready' }),
      },
    };
    const broadcast = jest.fn().mockResolvedValue(undefined);
    const chain = {
      optInStatus: jest.fn().mockResolvedValue(optIn),
      optIn: jest.fn().mockResolvedValue('tx-opt'),
      prepareReservePayout: jest
        .fn()
        .mockResolvedValue({ txId: 'TX1', lastValid: 100n, broadcast }),
      waitConfirmed: jest.fn().mockResolvedValue(5n),
    };
    const topup = { ensure: jest.fn().mockResolvedValue('enough') };
    const svc = new ReferralFamPayoutService(
      prisma as unknown as PrismaService,
      chain as unknown as AlgorandWalletClient,
      {} as ReferralRewardsService,
      topup as unknown as FeeTopupService,
    );
    return { svc, prisma, chain, updates, broadcast };
  }

  it('stores txId before broadcast and marks paid', async () => {
    const { svc, chain, updates, broadcast } = setup('opted_in');
    const r = await svc.run();
    expect(r.paid).toBe(1);
    expect(chain.optIn).not.toHaveBeenCalled();
    expect(chain.prepareReservePayout).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 20_000_000n, assetId: 3808875871n }),
    );
    expect(updates[0]).toMatchObject({ payout_reference: 'TX1' });
    expect(broadcast).toHaveBeenCalled();
    expect(updates[1]).toMatchObject({ status: 'paid' });
  });

  it('opts the wallet in first when needed', async () => {
    const { svc, chain } = setup('not_opted_in');
    const r = await svc.run();
    expect(chain.optIn).toHaveBeenCalled();
    expect(r.paid).toBe(1);
  });

  it('does nothing when the payout flag is off', async () => {
    delete process.env.REFERRAL_FAM_PAYOUT_ENABLED;
    const { svc, chain } = setup('opted_in');
    expect((await svc.run()).reason).toBe('disabled');
    expect(chain.prepareReservePayout).not.toHaveBeenCalled();
  });
});
