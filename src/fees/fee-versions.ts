/** Fee engine v2 pure rules (no I/O). */
import { FEE_KEYS, FeeKey } from './fee-defaults';

export interface ScopedFeeRule {
  key: FeeKey;
  percent: number;
  flat?: number;
  min?: number;
  max?: number;
  /** Optional scope. Empty = applies to all. Matching is case-insensitive. */
  provider?: string;
  country?: string;
  currency?: string;
}

export interface FeeContext {
  provider?: string | null;
  country?: string | null;
  currency?: string | null;
}

export interface VersionLike {
  id: string;
  kind: string;
  status: string;
  effective_from: Date;
  effective_to: Date | null;
  rules: unknown;
}

export const VERSION_KINDS = ['standard', 'promo'] as const;

const norm = (v?: string | null) => (v ?? '').trim().toLowerCase();

/** Validates and normalises an admin-entered rule list. Throws plain-language errors. */
export function parseRules(raw: unknown): ScopedFeeRule[] {
  if (!Array.isArray(raw)) throw new Error('Rules must be a list.');
  if (raw.length === 0) throw new Error('Add at least one rule.');
  if (raw.length > 200) throw new Error('Too many rules (max 200).');
  const out: ScopedFeeRule[] = [];
  const seen = new Set<string>();
  for (const r of raw as Array<Record<string, unknown>>) {
    const key = typeof r?.key === 'string' ? r.key : '';
    if (!(FEE_KEYS as readonly string[]).includes(key))
      throw new Error(`Unknown fee type "${key}".`);
    const num = (v: unknown, name: string, hi: number) => {
      if (v == null || v === '') return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > hi)
        throw new Error(`${name} for ${key} must be between 0 and ${hi}.`);
      return n;
    };
    const percent = num(r.percent, 'Percent', 100);
    if (percent == null) throw new Error(`Percent is required for ${key}.`);
    const rule: ScopedFeeRule = {
      key: key as FeeKey,
      percent,
      flat: num(r.flat, 'Flat fee', 1e9),
      min: num(r.min, 'Minimum', 1e9),
      max: num(r.max, 'Maximum', 1e12),
    };
    for (const f of ['provider', 'country', 'currency'] as const) {
      const v = norm(r[f] as string);
      if (v) {
        if (!/^[a-z0-9_-]{1,32}$/.test(v))
          throw new Error(`Invalid ${f} "${v}".`);
        rule[f] = v;
      }
    }
    if (rule.max && rule.min && rule.max < rule.min)
      throw new Error(`Maximum below minimum for ${key}.`);
    const sig = [rule.key, rule.provider, rule.country, rule.currency].join(
      '|',
    );
    if (seen.has(sig))
      throw new Error(`Duplicate rule for ${key} with the same scope.`);
    seen.add(sig);
    out.push(rule);
  }
  return out;
}

/** The approved version in force at `at`: promo wins over standard, newest start wins. */
export function activeVersion<T extends VersionLike>(
  versions: T[],
  at: Date,
): T | null {
  const live = versions.filter(
    (v) =>
      v.status === 'approved' &&
      v.effective_from <= at &&
      (v.effective_to == null || v.effective_to > at),
  );
  live.sort((a, b) => {
    const p = Number(b.kind === 'promo') - Number(a.kind === 'promo');
    return p !== 0
      ? p
      : b.effective_from.getTime() - a.effective_from.getTime();
  });
  return live[0] ?? null;
}

/** Most specific matching rule for a key + context (provider, country, currency). */
export function matchRule(
  rules: ScopedFeeRule[],
  key: FeeKey,
  ctx: FeeContext = {},
): ScopedFeeRule | null {
  let best: ScopedFeeRule | null = null;
  let bestScore = -1;
  for (const r of rules) {
    if (r.key !== key) continue;
    let score = 0;
    let ok = true;
    for (const f of ['provider', 'country', 'currency'] as const) {
      if (!r[f]) continue;
      if (r[f] !== norm(ctx[f])) {
        ok = false;
        break;
      }
      score += 1;
    }
    if (ok && score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}

/** Allowed status moves. Approving makes a version eligible on its dates. */
export function canTransition(from: string, to: string): boolean {
  const ok: Record<string, string[]> = {
    draft: ['approved', 'cancelled'],
    approved: ['retired'],
    retired: [],
    cancelled: [],
  };
  return (ok[from] ?? []).includes(to);
}

/** Revenue row maths: gross platform fee, provider cost, net revenue. */
export function revenueSplit(fee: number, providerCost: number) {
  const g = Math.max(0, Number(fee) || 0);
  const c = Math.max(0, Number(providerCost) || 0);
  return { gross: round2(g), provider_cost: round2(c), net: round2(g - c) };
}

export const round2 = (n: number) =>
  Math.round((n + Number.EPSILON) * 100) / 100;
