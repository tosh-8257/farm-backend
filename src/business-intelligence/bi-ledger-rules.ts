/** Pure double-entry rules for the BI books (no I/O). Amounts in FARM (= KSh). */
export type AccountType =
  | 'asset'
  | 'liability'
  | 'equity'
  | 'income'
  | 'expense';

export interface Account {
  code: string;
  name: string;
  type: AccountType;
}

export const DEFAULT_CHART: Account[] = [
  { code: '1000', name: 'Cash', type: 'asset' },
  { code: '1010', name: 'Bank', type: 'asset' },
  { code: '1020', name: 'FΛЯM wallet', type: 'asset' },
  { code: '1100', name: 'Accounts receivable', type: 'asset' },
  { code: '1200', name: 'Inventory', type: 'asset' },
  { code: '2000', name: 'Accounts payable', type: 'liability' },
  { code: '2100', name: 'Loans payable', type: 'liability' },
  { code: '3000', name: 'Owner capital', type: 'equity' },
  { code: '3100', name: 'Owner draws', type: 'equity' },
  { code: '4000', name: 'Sales', type: 'income' },
  { code: '4100', name: 'Other income', type: 'income' },
  { code: '5000', name: 'Cost of goods sold', type: 'expense' },
  { code: '6000', name: 'Operating expenses', type: 'expense' },
  { code: '6100', name: 'FΛЯM and payment fees', type: 'expense' },
  { code: '6200', name: 'Rent', type: 'expense' },
  { code: '6300', name: 'Salaries and wages', type: 'expense' },
  { code: '6400', name: 'Transport and delivery', type: 'expense' },
  { code: '6500', name: 'Utilities', type: 'expense' },
  { code: '6600', name: 'Marketing', type: 'expense' },
  { code: '6700', name: 'Loan interest', type: 'expense' },
  { code: '6510', name: 'Internet and phone', type: 'expense' },
  { code: '6800', name: 'Taxes and licences', type: 'expense' },
  { code: '6900', name: 'Equipment and repairs', type: 'expense' },
  { code: '6990', name: 'Other expenses', type: 'expense' },
];

export const CASH_ACCOUNTS = new Set(['1000', '1010', '1020']);

export interface Line {
  account_code: string;
  debit: number;
  credit: number;
}

export type EntryKind =
  | 'income'
  | 'expense'
  | 'loan_received'
  | 'loan_repayment'
  | 'capital'
  | 'draw'
  | 'invoice'
  | 'invoice_payment'
  | 'bill'
  | 'bill_payment'
  | 'customer_refund'
  | 'supplier_refund'
  | 'transfer'
  | 'farm_income'
  | 'custom';

export const ENTRY_KINDS: EntryKind[] = [
  'income',
  'expense',
  'loan_received',
  'loan_repayment',
  'capital',
  'draw',
  'invoice',
  'invoice_payment',
  'bill',
  'bill_payment',
  'customer_refund',
  'supplier_refund',
  'transfer',
  'custom',
];

export interface EntryInput {
  kind: EntryKind;
  amount?: number;
  /** cash 1000 | bank 1010 | wallet 1020 */
  method?: 'cash' | 'bank' | 'wallet';
  /** Destination for an internal transfer. */
  to_method?: 'cash' | 'bank' | 'wallet';
  /** Income or expense account code for income/expense/invoice/bill. */
  category?: string;
  lines?: Line[];
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const METHOD: Record<string, string> = {
  cash: '1000',
  bank: '1010',
  wallet: '1020',
};

function pair(dr: string, cr: string, a: number): Line[] {
  return [
    { account_code: dr, debit: a, credit: 0 },
    { account_code: cr, debit: 0, credit: a },
  ];
}

/** Builds balanced lines for an entry or throws a plain-language Error. */
export function buildLines(
  e: EntryInput,
  chart: Account[] = DEFAULT_CHART,
): Line[] {
  const byCode = new Map(chart.map((a) => [a.code, a]));
  const typeOf = (c?: string) => (c ? byCode.get(c)?.type : undefined);
  if (e.kind === 'custom') {
    const lines = (e.lines ?? []).map((l) => ({
      account_code: String(l.account_code),
      debit: r2(Number(l.debit) || 0),
      credit: r2(Number(l.credit) || 0),
    }));
    if (lines.length < 2)
      throw new Error('A custom entry needs at least two lines.');
    for (const l of lines) {
      if (!byCode.has(l.account_code))
        throw new Error(`Unknown account ${l.account_code}.`);
      if (l.debit < 0 || l.credit < 0 || (l.debit > 0 && l.credit > 0))
        throw new Error(
          'Each line is either a debit or a credit, not negative.',
        );
    }
    const d = r2(lines.reduce((s, l) => s + l.debit, 0));
    const c = r2(lines.reduce((s, l) => s + l.credit, 0));
    if (d <= 0 || d !== c) throw new Error('Debits must equal credits.');
    return lines;
  }
  const a = r2(Number(e.amount));
  if (!Number.isFinite(a) || a <= 0)
    throw new Error('Enter an amount above 0.');
  if (a > 1e12) throw new Error('Amount too large.');
  const money = METHOD[e.method ?? 'cash'];
  if (!money) throw new Error('Method must be cash, bank or wallet.');
  switch (e.kind) {
    case 'income': {
      const cat = e.category ?? '4100';
      if (typeOf(cat) !== 'income') throw new Error('Pick an income category.');
      return pair(money, cat, a);
    }
    case 'expense': {
      const cat = e.category ?? '6000';
      if (typeOf(cat) !== 'expense')
        throw new Error('Pick an expense category.');
      return pair(cat, money, a);
    }
    case 'loan_received':
      return pair(money, '2100', a);
    case 'loan_repayment':
      return pair('2100', money, a);
    case 'capital':
      return pair(money, '3000', a);
    case 'draw':
      return pair('3100', money, a);
    case 'invoice': {
      const cat = e.category ?? '4000';
      if (typeOf(cat) !== 'income') throw new Error('Pick an income category.');
      return pair('1100', cat, a);
    }
    case 'invoice_payment':
      return pair(money, '1100', a);
    case 'bill': {
      const cat = e.category ?? '6000';
      if (typeOf(cat) !== 'expense')
        throw new Error('Pick an expense category.');
      return pair(cat, '2000', a);
    }
    case 'bill_payment':
      return pair('2000', money, a);
    case 'customer_refund':
      return pair('4000', money, a);
    case 'supplier_refund':
      return pair(money, '5000', a);
    case 'transfer': {
      const to = METHOD[e.to_method ?? ''];
      if (!to || to === money)
        throw new Error('Pick a different account to move money to.');
      return pair(to, money, a);
    }
    default:
      throw new Error('Unknown entry type.');
  }
}

export interface PostedLine extends Line {
  date: Date;
  kind: string;
}

/** Signed balance per account (debit-positive for assets/expenses). */
export function balances(
  lines: PostedLine[],
  chart: Account[] = DEFAULT_CHART,
) {
  const byCode = new Map(chart.map((a) => [a.code, a]));
  const out = new Map<string, number>();
  for (const l of lines) {
    const t = byCode.get(l.account_code)?.type;
    const sign = t === 'asset' || t === 'expense' ? 1 : -1;
    out.set(
      l.account_code,
      r2((out.get(l.account_code) ?? 0) + sign * (l.debit - l.credit)),
    );
  }
  return out;
}

export function balanceSheet(
  lines: PostedLine[],
  asOf: Date,
  chart: Account[] = DEFAULT_CHART,
) {
  const upto = lines.filter((l) => l.date <= asOf);
  const b = balances(upto, chart);
  const group = (t: AccountType) =>
    chart
      .filter((a) => a.type === t)
      .map((a) => ({ code: a.code, name: a.name, amount: b.get(a.code) ?? 0 }))
      .filter((x) => x.amount !== 0);
  const sum = (xs: { amount: number }[]) =>
    r2(xs.reduce((s, x) => s + x.amount, 0));
  const assets = group('asset');
  const liabilities = group('liability');
  const equity = group('equity');
  const income = sum(group('income'));
  const expenses = sum(group('expense'));
  const retained = r2(income - expenses);
  const totalEquity = r2(sum(equity) + retained);
  return {
    as_of: asOf.toISOString().slice(0, 10),
    assets,
    total_assets: sum(assets),
    liabilities,
    total_liabilities: sum(liabilities),
    equity,
    retained_earnings: retained,
    total_equity: totalEquity,
    balanced: sum(assets) === r2(sum(liabilities) + totalEquity),
  };
}

const ACTIVITY: Record<string, 'operating' | 'financing' | 'investing'> = {
  income: 'operating',
  expense: 'operating',
  invoice_payment: 'operating',
  bill_payment: 'operating',
  loan_received: 'financing',
  loan_repayment: 'financing',
  capital: 'financing',
  draw: 'financing',
  customer_refund: 'operating',
  supplier_refund: 'operating',
  farm_income: 'operating',
  transfer: 'operating',
  custom: 'operating',
};

export function cashFlow(lines: PostedLine[], from: Date, to: Date) {
  const inRange = lines.filter(
    (l) => l.date >= from && l.date <= to && CASH_ACCOUNTS.has(l.account_code),
  );
  const sums = { operating: 0, investing: 0, financing: 0 };
  for (const l of inRange) {
    const act = ACTIVITY[l.kind] ?? 'operating';
    sums[act] = r2(sums[act] + l.debit - l.credit);
  }
  const opening = r2(
    lines
      .filter((l) => l.date < from && CASH_ACCOUNTS.has(l.account_code))
      .reduce((s, l) => s + l.debit - l.credit, 0),
  );
  const net = r2(sums.operating + sums.investing + sums.financing);
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    opening_cash: opening,
    ...sums,
    net_change: net,
    closing_cash: r2(opening + net),
  };
}

export function monthlyPnl(
  lines: PostedLine[],
  chart: Account[] = DEFAULT_CHART,
) {
  const byCode = new Map(chart.map((a) => [a.code, a]));
  const months = new Map<string, { income: number; expenses: number }>();
  for (const l of lines) {
    const t = byCode.get(l.account_code)?.type;
    if (t !== 'income' && t !== 'expense') continue;
    const m = l.date.toISOString().slice(0, 7);
    const cur = months.get(m) ?? { income: 0, expenses: 0 };
    if (t === 'income') cur.income = r2(cur.income + l.credit - l.debit);
    else cur.expenses = r2(cur.expenses + l.debit - l.credit);
    months.set(m, cur);
  }
  return [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({ month, ...v, net: r2(v.income - v.expenses) }));
}

function csvCell(v: string | number | null | undefined): string {
  const s = v == null ? '' : String(v);
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s; // no spreadsheet formulas
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function journalCsv(
  rows: Array<{
    date: string;
    kind: string;
    memo: string | null;
    counterparty: string | null;
    account_code: string;
    account_name: string;
    debit: number;
    credit: number;
  }>,
): string {
  const head = [
    'date',
    'type',
    'memo',
    'counterparty',
    'account',
    'account_name',
    'debit',
    'credit',
  ];
  return [
    head.join(','),
    ...rows.map((r) =>
      [
        r.date,
        r.kind,
        r.memo,
        r.counterparty,
        r.account_code,
        r.account_name,
        r.debit.toFixed(2),
        r.credit.toFixed(2),
      ]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n');
}

/** Journal lines for a completed FΛЯM sale: Dr wallet (net) + Dr fees, Cr sales (gross). */
export function farmIncomeLines(gross: number, fee: number): Line[] {
  const g = r2(gross);
  const f = r2(Math.max(0, Math.min(fee, g)));
  if (!(g > 0)) return [];
  const lines: Line[] = [{ account_code: '1020', debit: r2(g - f), credit: 0 }];
  if (f > 0) lines.push({ account_code: '6100', debit: f, credit: 0 });
  lines.push({ account_code: '4000', debit: 0, credit: g });
  return lines;
}

/** Open receivables / payables by counterparty (positive = still open). */
export function openItems(
  entries: Array<{ counterparty: string | null; lines: Line[] }>,
  account: '1100' | '2000',
) {
  const m = new Map<string, number>();
  for (const e of entries) {
    for (const l of e.lines) {
      if (l.account_code !== account) continue;
      const k = e.counterparty?.trim() || 'Unnamed';
      const delta =
        account === '1100' ? l.debit - l.credit : l.credit - l.debit;
      m.set(k, r2((m.get(k) ?? 0) + delta));
    }
  }
  const rows = [...m.entries()]
    .filter(([, v]) => v !== 0)
    .map(([counterparty, open]) => ({ counterparty, open }));
  rows.sort((a, b) => b.open - a.open);
  return { total: r2(rows.reduce((s, r) => s + r.open, 0)), rows };
}

/** Tax summary: output VAT from VAT-inclusive sales plus taxes paid (6800). */
export function taxSummary(lines: PostedLine[], vatPct: number) {
  const sales = r2(
    lines
      .filter((l) => l.account_code === '4000')
      .reduce((s, l) => s + l.credit - l.debit, 0),
  );
  const taxesPaid = r2(
    lines
      .filter((l) => l.account_code === '6800')
      .reduce((s, l) => s + l.debit - l.credit, 0),
  );
  const outputVat = vatPct > 0 ? r2((sales * vatPct) / (100 + vatPct)) : 0;
  return {
    vat_rate_pct: vatPct,
    sales_incl_vat: sales,
    sales_excl_vat: r2(sales - outputVat),
    output_vat: outputVat,
    taxes_paid: taxesPaid,
    note: 'Estimate for planning. Sales are treated as VAT-inclusive. Check with your tax adviser before filing.',
  };
}
