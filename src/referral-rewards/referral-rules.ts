/** Pure referral reward rules (no I/O) so they are easy to test. */
export type ReferralMilestone = 'personal' | 'merchant' | 'business';
export const MILESTONES: readonly ReferralMilestone[] = [
  'personal',
  'merchant',
  'business',
];

export const DEFAULT_AMOUNTS: Record<ReferralMilestone, number> = {
  personal: 20,
  merchant: 50,
  business: 130,
};

export interface ReferredState {
  referredUserId: string;
  referrerUserId: string | null;
  kycVerified: boolean;
  merchantApproved: boolean;
  businessApproved: boolean;
  referredPhone: string;
  referrerPhone: string | null;
  /** Device ids the referred user has used. */
  referredDeviceIds: string[];
  /** Device ids the referrer has used. */
  referrerDeviceIds: string[];
}

export type Eligibility =
  | { milestone: ReferralMilestone; eligible: true }
  | { milestone: ReferralMilestone; eligible: false; reason: string };

function normalisePhone(p: string): string {
  return p.replace(/[^0-9]/g, '').replace(/^0/, '254');
}

/** Why the pair is fraudulent, or null when it looks fine. */
export function abuseReason(s: ReferredState): string | null {
  if (!s.referrerUserId) return 'no_referrer';
  if (s.referrerUserId === s.referredUserId) return 'self_referral';
  if (
    s.referrerPhone &&
    normalisePhone(s.referrerPhone) === normalisePhone(s.referredPhone)
  ) {
    return 'same_phone';
  }
  const theirs = new Set(s.referrerDeviceIds);
  if (s.referredDeviceIds.some((d) => theirs.has(d))) return 'shared_device';
  return null;
}

/**
 * Milestones the referred user has reached. Every milestone needs verified
 * KYC; merchant needs an approved merchant record and business an approved
 * (KYB-reviewed) business.
 */
export function evaluateMilestones(s: ReferredState): Eligibility[] {
  const abuse = abuseReason(s);
  return MILESTONES.map((milestone): Eligibility => {
    if (abuse) return { milestone, eligible: false, reason: abuse };
    if (!s.kycVerified) {
      return { milestone, eligible: false, reason: 'kyc_not_verified' };
    }
    if (milestone === 'merchant' && !s.merchantApproved) {
      return { milestone, eligible: false, reason: 'merchant_not_approved' };
    }
    if (milestone === 'business' && !s.businessApproved) {
      return { milestone, eligible: false, reason: 'business_not_approved' };
    }
    return { milestone, eligible: true };
  });
}

export function referralRewardsEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.REFERRAL_REWARDS_ENABLED ?? '').toLowerCase() === 'true';
}

/**
 * Payout asset and source are configuration, not code. Until FAM exists
 * (FAM_ASA_ID set) rewards are only accrued.
 */
export function payoutConfig(env: NodeJS.ProcessEnv): {
  asset: string;
  source: string | null;
  ready: boolean;
  reason: string | null;
} {
  const asset = (env.REFERRAL_PAYOUT_ASSET || 'FAM').toUpperCase();
  const source = env.REFERRAL_PAYOUT_SOURCE?.trim() || null;
  if (asset === 'FAM' && !env.FAM_ASA_ID) {
    return { asset, source, ready: false, reason: 'fam_not_created' };
  }
  if (!source) {
    return { asset, source, ready: false, reason: 'payout_source_not_set' };
  }
  return { asset, source, ready: true, reason: null };
}

/** Secondary (tier-2) rewards: your referral's referrals earn you a share. */
export function tier2Enabled(env: NodeJS.ProcessEnv): boolean {
  return (
    referralRewardsEnabled(env) &&
    (env.REFERRAL_TIER2_ENABLED ?? '').toLowerCase() === 'true'
  );
}

export function tier2Pct(env: NodeJS.ProcessEnv): number {
  const n = Number(env.REFERRAL_TIER2_PCT ?? '');
  return Number.isFinite(n) && n > 0 && n <= 50 ? n : 10;
}

export const TIER2_PREFIX = 't2_';

export function tier2Milestone(m: string): string {
  return `${TIER2_PREFIX}${m}`;
}

/** Tier-2 amount, rounded down to FAM's 6 decimals. */
export function tier2Amount(primary: number, pct: number): number {
  return Math.floor(primary * pct * 1e4) / 1e6;
}

/**
 * Why a tier-2 reward must not be created, or null when it is fine.
 * a = grand-referrer (gets the tier-2), b = direct referrer, c = new user.
 */
export function tier2BlockReason(p: {
  a: { id: string; phone: string | null } | null;
  b: { id: string; phone: string | null };
  c: { id: string; phone: string | null };
}): string | null {
  if (!p.a) return 'no_grand_referrer';
  if (p.a.id === p.b.id || p.a.id === p.c.id || p.b.id === p.c.id)
    return 'cycle';
  const ph = (x: string | null) => (x ?? '').replace(/\D/g, '').slice(-9);
  if (
    ph(p.a.phone) &&
    (ph(p.a.phone) === ph(p.c.phone) || ph(p.a.phone) === ph(p.b.phone))
  )
    return 'same_phone';
  return null;
}
