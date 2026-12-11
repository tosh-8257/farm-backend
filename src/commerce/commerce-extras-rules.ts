/** Commerce & Cargo extras: pure rules (no I/O). */

/** When true, imported dropship listings wait for admin approval before sale. */
export function listingApprovalRequired(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.DROPSHIP_LISTING_APPROVAL_REQUIRED === 'true';
}

export function listingStatusOnImport(
  env: NodeJS.ProcessEnv = process.env,
): 'active' | 'pending_review' {
  return listingApprovalRequired(env) ? 'pending_review' : 'active';
}

/** Plain-language checks shown in the margin preview before import. */
export function marginWarnings(
  retail: number,
  wholesale: number,
  net: number,
): string[] {
  const w: string[] = [];
  if (retail <= wholesale)
    w.push('Your price is not above the supplier price.');
  if (net < 0)
    w.push('You would lose money on each sale after the FΛЯM commission.');
  else if (retail > 0 && net / retail < 0.05)
    w.push('Your margin is under 5%.');
  return w;
}

export function docStatus(
  expires: Date | null,
  now = new Date(),
  soonDays = 30,
): 'missing_date' | 'expired' | 'expiring' | 'valid' {
  if (!expires) return 'missing_date';
  const t = expires.getTime();
  if (t < now.getTime()) return 'expired';
  if (t < now.getTime() + soonDays * 86400000) return 'expiring';
  return 'valid';
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface SettlementCheckInput {
  retail: number;
  supplier_payable: number;
  commission_farm: number;
  seller_net: number;
  order_retail_total: number | null;
  payment_status: string | null;
  payment_amount: number | null;
}

/** Reconciliation issues for one settlement (empty = matched). */
export function settlementIssues(s: SettlementCheckInput): string[] {
  const out: string[] = [];
  if (
    r2(s.supplier_payable + s.commission_farm + s.seller_net) !== r2(s.retail)
  )
    out.push('split_does_not_add_up');
  if (s.order_retail_total == null) out.push('order_missing');
  else if (r2(s.order_retail_total) !== r2(s.retail))
    out.push('order_total_mismatch');
  if (s.payment_status == null) out.push('payment_missing');
  else if (s.payment_status !== 'completed')
    out.push(`payment_${s.payment_status}`);
  else if (s.payment_amount != null && r2(s.payment_amount) !== r2(s.retail))
    out.push('payment_amount_mismatch');
  return out;
}
