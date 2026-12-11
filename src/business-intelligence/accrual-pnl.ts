/**
 * Accrual-basis P&L (pure). Revenue is recognised when earned (sale
 * completed / escrow released / fee charged), expenses when incurred,
 * regardless of when cash moves.
 *
 * Kenya tax is configurable and OFF until confirmed:
 *   BI_TAX_MODE = none | vat | turnover   (default: none)
 *   BI_VAT_RATE_PCT default 16, BI_TURNOVER_TAX_RATE_PCT default 1.5
 * When BI_TAX_MODE is unset the report shows VAT 16% as the suggested
 * default but applies nothing.
 */
export type TaxMode = 'none' | 'vat' | 'turnover';

export interface TaxConfig {
  mode: TaxMode;
  vatRatePct: number;
  turnoverRatePct: number;
  confirmed: boolean;
  suggested: 'vat';
}

function pct(raw: string | undefined, dflt: number): number {
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : dflt;
}

export function taxConfig(env: NodeJS.ProcessEnv): TaxConfig {
  const m = (env.BI_TAX_MODE ?? '').toLowerCase();
  const mode: TaxMode = m === 'vat' || m === 'turnover' ? m : 'none';
  return {
    mode,
    vatRatePct: pct(env.BI_VAT_RATE_PCT, 16),
    turnoverRatePct: pct(env.BI_TURNOVER_TAX_RATE_PCT, 1.5),
    confirmed: mode !== 'none',
    suggested: 'vat',
  };
}

export interface AccrualEntry {
  kind: 'revenue' | 'cogs' | 'expense' | 'fee_income';
  amount: number;
  /** When it was earned/incurred (not when paid). */
  recognisedAt: Date;
}

export interface PnL {
  basis: 'accrual';
  from: string;
  to: string;
  revenue: number;
  feeIncome: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  tax: { mode: TaxMode; ratePct: number; amount: number; note: string };
  netProfit: number;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function accrualPnl(
  entries: AccrualEntry[],
  from: Date,
  to: Date,
  cfg: TaxConfig,
): PnL {
  const inRange = entries.filter(
    (e) => e.recognisedAt >= from && e.recognisedAt < to,
  );
  const sum = (k: AccrualEntry['kind']) =>
    inRange.filter((e) => e.kind === k).reduce((a, e) => a + e.amount, 0);
  const revenue = sum('revenue');
  const feeIncome = sum('fee_income');
  const cogs = sum('cogs');
  const expenses = sum('expense');
  const grossProfit = revenue + feeIncome - cogs;
  let taxAmount = 0;
  let ratePct = 0;
  let note =
    'Tax not applied: Kenya tax setting not confirmed (suggested VAT 16%).';
  if (cfg.mode === 'vat') {
    ratePct = cfg.vatRatePct;
    // Revenue is VAT-inclusive; output VAT = gross * r / (100 + r).
    taxAmount = ((revenue + feeIncome) * ratePct) / (100 + ratePct);
    note = `Output VAT ${ratePct}% (VAT-inclusive revenue). Input VAT not netted.`;
  } else if (cfg.mode === 'turnover') {
    ratePct = cfg.turnoverRatePct;
    taxAmount = ((revenue + feeIncome) * ratePct) / 100;
    note = `Turnover tax ${ratePct}% of gross sales.`;
  }
  return {
    basis: 'accrual',
    from: from.toISOString(),
    to: to.toISOString(),
    revenue: r2(revenue),
    feeIncome: r2(feeIncome),
    cogs: r2(cogs),
    grossProfit: r2(grossProfit),
    expenses: r2(expenses),
    tax: { mode: cfg.mode, ratePct, amount: r2(taxAmount), note },
    netProfit: r2(grossProfit - expenses - taxAmount),
  };
}
