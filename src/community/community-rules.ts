/** Community hub pure rules (no I/O). */
export const COMMUNITY_ALLOCATION_DEFAULT = 4_200_000;

/** Allocation cap in FAM (config only: tracks commitments, never mints or sends). */
export function communityAllocation(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const n = Number(env.COMMUNITY_FAM_ALLOCATION);
  return Number.isFinite(n) && n > 0 && n <= 21_000_000
    ? n
    : COMMUNITY_ALLOCATION_DEFAULT;
}

export function communityEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.COMMUNITY_ENABLED !== 'false';
}

/** Statuses that count against the allocation. */
export const COMMITTED = ['pending', 'approved', 'paid'] as const;

export function allocationView(
  total: number,
  byStatus: Record<string, number>,
) {
  const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const pending = r6(byStatus.pending ?? 0);
  const approved = r6(byStatus.approved ?? 0);
  const paid = r6(byStatus.paid ?? 0);
  const committed = r6(pending + approved + paid);
  return {
    total,
    pending,
    approved,
    paid,
    committed,
    remaining: r6(Math.max(0, total - committed)),
    used_pct: total > 0 ? Math.round((committed / total) * 10000) / 100 : 0,
  };
}

/** True when adding `amount` keeps committed within the cap. */
export function fitsAllocation(
  committed: number,
  amount: number,
  total: number,
): boolean {
  return amount > 0 && committed + amount <= total + 1e-9;
}

export function validActivityCode(code: string): boolean {
  return /^[a-z][a-z0-9_]{1,39}$/.test(code);
}

/** UTC day bucket for daily caps and idempotency keys. */
export const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export function claimKey(
  userId: string,
  code: string,
  d: Date,
  n: number,
): string {
  return `claim:${userId}:${code}:${dayKey(d)}:${n}`;
}

export function periodStart(
  period: string | undefined,
  now = new Date(),
): Date | null {
  const days = { '7d': 7, '30d': 30, '90d': 90 }[period ?? ''];
  return days ? new Date(now.getTime() - days * 86400000) : null;
}

export function campaignOk(c: {
  title?: string;
  starts_at?: string;
  ends_at?: string;
  reward_pool_fam?: number;
}) {
  if (!c.title?.trim()) return 'Enter a title.';
  const s = new Date(c.starts_at ?? '');
  const e = new Date(c.ends_at ?? '');
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()))
    return 'Enter valid dates.';
  if (e <= s) return 'End must be after start.';
  const p = Number(c.reward_pool_fam ?? 0);
  if (!Number.isFinite(p) || p < 0 || p > 4_200_000)
    return 'Reward pool must be 0 to 4,200,000 FAM.';
  return null;
}
