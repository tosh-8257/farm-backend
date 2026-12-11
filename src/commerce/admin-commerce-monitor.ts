/** Read-only admin views for Commerce and Cargo. Pure helpers, unit tested. */
export const ADMIN_COMMERCE_SECTIONS = [
  'suppliers',
  'partners',
  'vehicles',
  'shipments',
  'orders',
  'listings',
  'settlements',
  'stores',
] as const;
export type AdminCommerceSection = (typeof ADMIN_COMMERCE_SECTIONS)[number];

export function parseSection(raw: unknown): AdminCommerceSection {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (ADMIN_COMMERCE_SECTIONS as readonly string[]).includes(s)
    ? (s as AdminCommerceSection)
    : 'suppliers';
}

export function parsePage(
  pageRaw: unknown,
  limitRaw: unknown,
): { page: number; limit: number; skip: number } {
  const page = Math.max(1, Math.floor(Number(pageRaw) || 1));
  const limit = Math.min(100, Math.max(1, Math.floor(Number(limitRaw) || 25)));
  return { page, limit, skip: (page - 1) * limit };
}

/** Optional status filter: letters, digits and underscores only. */
export function parseStatus(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  return /^[a-z0-9_]{1,40}$/.test(s) ? s : undefined;
}

export function statusCounts(
  groups: { status: string | null; _count: { _all: number } }[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const g of groups) out[g.status ?? 'unknown'] = g._count._all;
  return out;
}
