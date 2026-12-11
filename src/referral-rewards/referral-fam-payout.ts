/** Pure helpers for paying referral rewards in FAM (no I/O). */
export const FAM_DECIMALS = 6;

export function famPayoutEnabled(env: NodeJS.ProcessEnv): boolean {
  return (
    (env.REFERRAL_REWARDS_ENABLED ?? '').toLowerCase() === 'true' &&
    (env.REFERRAL_FAM_PAYOUT_ENABLED ?? '').toLowerCase() === 'true'
  );
}

export interface FamPayoutLimits {
  /** Max rewards paid per run. */
  perRun: number;
  /** Max FAM in one reward (guards against a bad admin amount). */
  maxPerReward: number;
  /** Max FAM paid per UTC day across all rewards. */
  dailyMax: number;
  /** Max new FAM opt-ins (0.1 ALGO each from the funder) per UTC day. */
  dailyOptIns: number;
}

function num(raw: string | undefined, dflt: number): number {
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

export function famPayoutLimits(env: NodeJS.ProcessEnv): FamPayoutLimits {
  return {
    perRun: Math.min(num(env.REFERRAL_FAM_PAYOUT_PER_RUN, 10), 50),
    maxPerReward: num(env.REFERRAL_FAM_MAX_PER_REWARD, 130),
    dailyMax: num(env.REFERRAL_FAM_DAILY_MAX, 2000),
    dailyOptIns: num(env.REFERRAL_FAM_DAILY_OPTINS, 20),
  };
}

/** Whole FAM (up to 6 dp) to base units, exact. */
export function famToBaseUnits(amount: number | string): bigint {
  const s = typeof amount === 'number' ? amount.toFixed(FAM_DECIMALS) : amount;
  const [w, f = ''] = s.split('.');
  if (!/^\d+$/.test(w) || !/^\d*$/.test(f)) throw new Error('Bad FAM amount');
  return BigInt(w) * 10n ** 6n + BigInt((f + '000000').slice(0, 6));
}

export type PayDecision = { pay: true } | { pay: false; reason: string };

export function decidePayout(p: {
  amount: number;
  paidToday: number;
  limits: FamPayoutLimits;
}): PayDecision {
  if (!(p.amount > 0)) return { pay: false, reason: 'zero_amount' };
  if (p.amount > p.limits.maxPerReward)
    return { pay: false, reason: 'over_max_per_reward' };
  if (p.paidToday + p.amount > p.limits.dailyMax)
    return { pay: false, reason: 'daily_cap' };
  return { pay: true };
}
