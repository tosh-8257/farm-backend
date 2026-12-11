import {
  tier2Amount,
  tier2BlockReason,
  tier2Enabled,
  tier2Milestone,
  tier2Pct,
} from './referral-rules';
import { ReferralRewardsService } from './referral-rewards.service';
import type { PrismaService } from '../database/prisma.service';

describe('tier-2 rules', () => {
  it('10% of 20/50/130', () => {
    expect([20, 50, 130].map((a) => tier2Amount(a, 10))).toEqual([2, 5, 13]);
    expect(tier2Pct({})).toBe(10);
    expect(tier2Milestone('personal')).toBe('t2_personal');
  });
  it('needs both flags', () => {
    expect(tier2Enabled({ REFERRAL_TIER2_ENABLED: 'true' })).toBe(false);
    expect(
      tier2Enabled({
        REFERRAL_TIER2_ENABLED: 'true',
        REFERRAL_REWARDS_ENABLED: 'true',
      }),
    ).toBe(true);
  });
  it('blocks cycles, self and shared phones', () => {
    const b = { id: 'b', phone: '+254700000002' };
    const c = { id: 'c', phone: '+254700000003' };
    expect(tier2BlockReason({ a: null, b, c })).toBe('no_grand_referrer');
    expect(tier2BlockReason({ a: { id: 'c', phone: null }, b, c })).toBe(
      'cycle',
    );
    expect(tier2BlockReason({ a: { id: 'b', phone: null }, b, c })).toBe(
      'cycle',
    );
    expect(
      tier2BlockReason({ a: { id: 'a', phone: '0700000003' }, b, c }),
    ).toBe('same_phone');
    expect(
      tier2BlockReason({ a: { id: 'a', phone: '+254700000001' }, b, c }),
    ).toBeNull();
  });
});

describe('recordTier2', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('creates one 10% reward per source for A', async () => {
    Object.assign(process.env, {
      REFERRAL_REWARDS_ENABLED: 'true',
      REFERRAL_TIER2_ENABLED: 'true',
      FAM_ASA_ID: '3808875871',
      REFERRAL_PAYOUT_SOURCE: 'farm_reserve',
    });
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      referral_rewards: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 's1', milestone: 'merchant', amount: 50, asset: 'FAM' },
          ]),
        createMany,
      },
      users: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'b', phone: '+254700000002', referred_by: 'a' },
          { id: 'c', phone: '+254700000003', referred_by: 'b' },
        ]),
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'a', phone: '+254700000001' }),
      },
    };
    const svc = new ReferralRewardsService(prisma as unknown as PrismaService);
    await svc.recordTier2('b', 'c');
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          referrer_user_id: 'a',
          referred_user_id: 'c',
          milestone: 't2_merchant',
          amount: 5,
          tier: 2,
          source_reward_id: 's1',
        }),
      ],
      skipDuplicates: true,
    });
  });

  it('does nothing when the tier-2 flag is off', async () => {
    process.env.REFERRAL_REWARDS_ENABLED = 'true';
    delete process.env.REFERRAL_TIER2_ENABLED;
    const svc = new ReferralRewardsService({} as PrismaService);
    expect(await svc.recordTier2('b', 'c')).toEqual([]);
  });
});
