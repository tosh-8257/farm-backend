import {
  ReferredState,
  abuseReason,
  evaluateMilestones,
  payoutConfig,
  referralRewardsEnabled,
} from './referral-rules';

const base: ReferredState = {
  referredUserId: 'u2',
  referrerUserId: 'u1',
  kycVerified: true,
  merchantApproved: false,
  businessApproved: false,
  referredPhone: '0712000002',
  referrerPhone: '+254712000001',
  referredDeviceIds: ['d2'],
  referrerDeviceIds: ['d1'],
};
const eligible = (s: ReferredState) =>
  evaluateMilestones(s)
    .filter((e) => e.eligible)
    .map((e) => e.milestone);

describe('referral rules', () => {
  it('personal only after KYC is verified', () => {
    expect(eligible({ ...base, kycVerified: false })).toEqual([]);
    expect(eligible(base)).toEqual(['personal']);
  });
  it('merchant and business need approval', () => {
    expect(eligible({ ...base, merchantApproved: true })).toEqual([
      'personal',
      'merchant',
    ]);
    expect(
      eligible({ ...base, merchantApproved: true, businessApproved: true }),
    ).toEqual(['personal', 'merchant', 'business']);
  });
  it('blocks self-referral, same phone and shared device', () => {
    expect(abuseReason({ ...base, referrerUserId: 'u2' })).toBe(
      'self_referral',
    );
    expect(abuseReason({ ...base, referrerPhone: '254712000002' })).toBe(
      'same_phone',
    );
    expect(abuseReason({ ...base, referrerDeviceIds: ['d2'] })).toBe(
      'shared_device',
    );
    expect(eligible({ ...base, referrerDeviceIds: ['d2'] })).toEqual([]);
  });
  it('flag is off by default', () => {
    expect(referralRewardsEnabled({})).toBe(false);
    expect(referralRewardsEnabled({ REFERRAL_REWARDS_ENABLED: 'true' })).toBe(
      true,
    );
  });
  it('payout waits for FAM and a configured source', () => {
    expect(payoutConfig({})).toMatchObject({
      asset: 'FAM',
      ready: false,
      reason: 'fam_not_created',
    });
    expect(payoutConfig({ FAM_ASA_ID: '1' })).toMatchObject({
      ready: false,
      reason: 'payout_source_not_set',
    });
    expect(
      payoutConfig({ FAM_ASA_ID: '1', REFERRAL_PAYOUT_SOURCE: 'fam_treasury' }),
    ).toMatchObject({ ready: true, source: 'fam_treasury' });
  });
});
