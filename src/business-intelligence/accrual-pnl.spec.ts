import * as pnlMod from './accrual-pnl';
const accrualPnlForVat = (e: pnlMod.AccrualEntry[]) =>
  pnlMod.accrualPnl(
    e,
    new Date('2026-12-01'),
    new Date('2026-12-31'),
    pnlMod.taxConfig({ BI_TAX_MODE: 'vat' }),
  );
import { accrualPnl, taxConfig } from './accrual-pnl';

const d = (s: string) => new Date(s);
const entries = [
  { kind: 'revenue' as const, amount: 1160, recognisedAt: d('2026-12-02') },
  { kind: 'fee_income' as const, amount: 0, recognisedAt: d('2026-12-02') },
  { kind: 'cogs' as const, amount: 500, recognisedAt: d('2026-12-03') },
  { kind: 'expense' as const, amount: 100, recognisedAt: d('2026-12-04') },
  { kind: 'revenue' as const, amount: 999, recognisedAt: d('2027-01-02') },
];
const from = d('2026-12-01');
const to = d('2027-01-01');

describe('accrual P&L', () => {
  it('tax is off by default, VAT 16% suggested', () => {
    const cfg = taxConfig({});
    expect(cfg).toMatchObject({
      mode: 'none',
      vatRatePct: 16,
      confirmed: false,
    });
    const p = accrualPnl(entries, from, to, cfg);
    expect(p).toMatchObject({
      revenue: 1160,
      grossProfit: 660,
      netProfit: 560,
    });
    expect(p.tax.amount).toBe(0);
  });
  it('VAT 16% on VAT-inclusive revenue', () => {
    const p = accrualPnl(entries, from, to, taxConfig({ BI_TAX_MODE: 'vat' }));
    expect(p.tax.amount).toBe(160);
    expect(p.netProfit).toBe(400);
  });
  it('turnover tax option', () => {
    const p = accrualPnl(
      entries,
      from,
      to,
      taxConfig({ BI_TAX_MODE: 'turnover' }),
    );
    expect(p.tax.amount).toBe(17.4);
  });
});

describe('entriesFromSales', () => {
  const { entriesFromSales, accrualPnl, taxConfig } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./accrual-pnl') as typeof import('./accrual-pnl');
  it('counts completed sales as revenue and fees as expenses', () => {
    const at = new Date('2026-12-01T10:00:00Z');
    const e = entriesFromSales(
      [
        { amount: 100, fee: 1.5, status: 'completed', created_at: at },
        { amount: 50, fee: 1, status: 'pending', created_at: at },
      ],
      [{ amount: 10, created_at: at }],
    );
    const p = accrualPnl(
      e,
      new Date('2026-11-01'),
      new Date('2026-12-31'),
      taxConfig({ BI_TAX_MODE: 'accrual' }),
    );
    expect(p.revenue).toBe(90);
    expect(p.expenses).toBe(1.5);
    expect(p.tax.amount).toBe(0);
  });
});

describe('Kenya VAT 16%', () => {
  it('extracts output VAT from VAT-inclusive sales', () => {
    const at = new Date('2026-12-05T00:00:00Z');
    const p = accrualPnlForVat([
      { kind: 'revenue', amount: 1160, recognisedAt: at },
    ]);
    expect(p.tax.amount).toBe(160);
    expect(p.revenueExVat).toBe(1000);
    expect(p.netProfit).toBe(1000);
    expect(p.tax.ratePct).toBe(16);
  });
});
