import {
  balanceSheet,
  buildLines,
  cashFlow,
  journalCsv,
  monthlyPnl,
  PostedLine,
} from './bi-ledger-rules';

const post = (
  kind: string,
  date: string,
  lines: ReturnType<typeof buildLines>,
): PostedLine[] =>
  lines.map((l) => ({ ...l, kind, date: new Date(`${date}T00:00:00Z`) }));

describe('BI books rules', () => {
  it('builds balanced lines for each kind', () => {
    expect(
      buildLines({
        kind: 'income',
        amount: 100,
        method: 'cash',
        category: '4000',
      }),
    ).toEqual([
      { account_code: '1000', debit: 100, credit: 0 },
      { account_code: '4000', debit: 0, credit: 100 },
    ]);
    expect(
      buildLines({ kind: 'loan_received', amount: 50, method: 'bank' })[1]
        .account_code,
    ).toBe('2100');
    expect(() =>
      buildLines({ kind: 'expense', amount: 5, category: '4000' }),
    ).toThrow('expense category');
    expect(() => buildLines({ kind: 'income', amount: 0 })).toThrow();
    expect(() =>
      buildLines({
        kind: 'custom',
        lines: [
          { account_code: '1000', debit: 10, credit: 0 },
          { account_code: '4000', debit: 0, credit: 9 },
        ],
      }),
    ).toThrow('Debits must equal credits');
  });

  it('balance sheet balances and cash flow splits activities', () => {
    const lines = [
      ...post(
        'capital',
        '2026-12-01',
        buildLines({ kind: 'capital', amount: 1000, method: 'bank' }),
      ),
      ...post(
        'loan_received',
        '2026-12-02',
        buildLines({ kind: 'loan_received', amount: 500, method: 'bank' }),
      ),
      ...post(
        'income',
        '2026-12-03',
        buildLines({
          kind: 'income',
          amount: 300,
          method: 'cash',
          category: '4000',
        }),
      ),
      ...post(
        'expense',
        '2026-12-04',
        buildLines({
          kind: 'expense',
          amount: 100,
          method: 'cash',
          category: '6200',
        }),
      ),
      ...post(
        'invoice',
        '2026-12-05',
        buildLines({ kind: 'invoice', amount: 200 }),
      ),
      ...post(
        'bill',
        '2026-12-05',
        buildLines({ kind: 'bill', amount: 80, category: '6400' }),
      ),
      ...post(
        'draw',
        '2026-12-06',
        buildLines({ kind: 'draw', amount: 50, method: 'cash' }),
      ),
    ];
    const bs = balanceSheet(lines, new Date('2026-12-31T00:00:00Z'));
    expect(bs.balanced).toBe(true);
    expect(bs.retained_earnings).toBe(320);
    expect(bs.total_assets).toBe(1850);
    const cf = cashFlow(
      lines,
      new Date('2026-12-01T00:00:00Z'),
      new Date('2026-12-31T00:00:00Z'),
    );
    expect(cf.operating).toBe(200);
    expect(cf.financing).toBe(1450);
    expect(cf.closing_cash).toBe(1650);
    expect(monthlyPnl(lines)).toEqual([
      { month: '2026-12', income: 500, expenses: 180, net: 320 },
    ]);
  });

  it('csv neutralises formulas', () => {
    const csv = journalCsv([
      {
        date: '2026-12-01',
        kind: 'income',
        memo: '=HYPERLINK("x")',
        counterparty: null,
        account_code: '1000',
        account_name: 'Cash',
        debit: 1,
        credit: 0,
      },
    ]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

import { farmIncomeLines, openItems, taxSummary } from './bi-ledger-rules';

describe('BI books extras', () => {
  it('farm income, refunds, transfer', () => {
    expect(farmIncomeLines(1000, 10)).toEqual([
      { account_code: '1020', debit: 990, credit: 0 },
      { account_code: '6100', debit: 10, credit: 0 },
      { account_code: '4000', debit: 0, credit: 1000 },
    ]);
    expect(
      buildLines({ kind: 'customer_refund', amount: 5, method: 'cash' })[0]
        .account_code,
    ).toBe('4000');
    expect(
      buildLines({
        kind: 'transfer',
        amount: 5,
        method: 'cash',
        to_method: 'bank',
      })[0].account_code,
    ).toBe('1010');
    expect(() =>
      buildLines({
        kind: 'transfer',
        amount: 5,
        method: 'cash',
        to_method: 'cash',
      }),
    ).toThrow();
  });
  it('open AR and tax summary', () => {
    const ar = openItems(
      [
        {
          counterparty: 'Wanjiku',
          lines: buildLines({ kind: 'invoice', amount: 300 }),
        },
        {
          counterparty: 'Wanjiku',
          lines: buildLines({ kind: 'invoice_payment', amount: 100 }),
        },
      ],
      '1100',
    );
    expect(ar).toEqual({
      total: 200,
      rows: [{ counterparty: 'Wanjiku', open: 200 }],
    });
    const lines = farmIncomeLines(1160, 0).map((l) => ({
      ...l,
      date: new Date(),
      kind: 'farm_income',
    }));
    expect(taxSummary(lines, 16).output_vat).toBe(160);
  });
});
