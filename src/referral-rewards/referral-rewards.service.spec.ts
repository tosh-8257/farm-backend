import { ReferralRewardsService } from './referral-rewards.service';

function prismaMock(existing: string[] = []) {
  const created: unknown[] = [];
  return {
    created,
    users: {
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === 'u2'
            ? {
                id: 'u2',
                phone: '0712000002',
                referred_by: 'u1',
                kyc_status: 'verified',
              }
            : { id: 'u1', phone: '0712000001' },
        ),
      ),
    },
    merchants: { findFirst: jest.fn().mockResolvedValue({ id: 'm' }) },
    businesses: { findFirst: jest.fn().mockResolvedValue(null) },
    trusted_devices: { findMany: jest.fn().mockResolvedValue([]) },
    referral_reward_config: { findUnique: jest.fn().mockResolvedValue(null) },
    referral_rewards: {
      findMany: jest
        .fn()
        .mockResolvedValue(existing.map((milestone) => ({ milestone }))),
      createMany: jest.fn((args: { data: unknown[] }) => {
        created.push(...args.data);
        return Promise.resolve({ count: args.data.length });
      }),
    },
  };
}

describe('ReferralRewardsService.evaluate', () => {
  const env = process.env.REFERRAL_REWARDS_ENABLED;
  afterEach(() => {
    process.env.REFERRAL_REWARDS_ENABLED = env;
  });

  it('does nothing while the flag is off', async () => {
    delete process.env.REFERRAL_REWARDS_ENABLED;
    const p = prismaMock();
    const svc = new ReferralRewardsService(p as never);
    expect(await svc.evaluate('u2')).toEqual({ recorded: [] });
    expect(p.referral_rewards.createMany).not.toHaveBeenCalled();
  });

  it('records reached milestones once with skipDuplicates', async () => {
    process.env.REFERRAL_REWARDS_ENABLED = 'true';
    const p = prismaMock(['personal']);
    const svc = new ReferralRewardsService(p as never);
    const out = await svc.evaluate('u2');
    expect(out.recorded).toEqual(['merchant']);
    expect(p.referral_rewards.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(p.created).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          milestone: 'merchant',
          amount: 50,
          status: 'accrued',
          asset: 'FAM',
        }),
      ]),
    );
  });
});
