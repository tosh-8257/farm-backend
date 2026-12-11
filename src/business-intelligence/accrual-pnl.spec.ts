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
