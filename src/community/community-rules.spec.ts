import {
  allocationView,
  campaignOk,
  claimKey,
  communityAllocation,
  fitsAllocation,
  periodStart,
  validActivityCode,
} from './community-rules';

describe('community rules', () => {
  it('allocation defaults to 4.2M and never exceeds supply', () => {
    expect(communityAllocation({})).toBe(4_200_000);
    expect(communityAllocation({ COMMUNITY_FAM_ALLOCATION: '30000000' })).toBe(
      4_200_000,
    );
    expect(communityAllocation({ COMMUNITY_FAM_ALLOCATION: '1000' })).toBe(
      1000,
    );
  });
  it('tracks commitments and the cap', () => {
    const v = allocationView(4_200_000, {
      pending: 10,
      approved: 20,
      paid: 5,
      rejected: 99,
    });
    expect(v.committed).toBe(35);
    expect(v.remaining).toBe(4_199_965);
    expect(fitsAllocation(4_199_990, 10, 4_200_000)).toBe(true);
    expect(fitsAllocation(4_199_990, 11, 4_200_000)).toBe(false);
    expect(fitsAllocation(0, 0, 10)).toBe(false);
  });
  it('validates inputs', () => {
    expect(validActivityCode('daily_checkin')).toBe(true);
    expect(validActivityCode('Bad Code')).toBe(false);
    expect(claimKey('u', 'x', new Date('2026-12-11T10:00:00Z'), 1)).toBe(
      'claim:u:x:2026-12-11:1',
    );
    expect(periodStart('all')).toBeNull();
    expect(
      campaignOk({
        title: 'A',
        starts_at: '2026-12-12',
        ends_at: '2026-12-11',
      }),
    ).toMatch('End');
    expect(
      campaignOk({
        title: 'A',
        starts_at: '2026-12-11',
        ends_at: '2026-12-31',
        reward_pool_fam: 1000,
      }),
    ).toBeNull();
  });
});
