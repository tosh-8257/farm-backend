/**
 * Business Intelligence classification. Pure and unit tested.
 * Only completed FARM sales count as income. Pending payments are shown
 * apart and never counted. Failed and cancelled payments are ignored.
 */
export const BI_RANGES: Record<string, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
};

export type BiChannel = 'qr' | 'payment_link' | 'invoice' | 'nfc' | 'other';

export const BI_CHANNEL_LABELS: Record<BiChannel, string> = {
  qr: 'QR collections',
  payment_link: 'Payment links',
  invoice: 'Invoices',
  nfc: 'Tap to pay',
  other: 'Other FARM sales',
};

export interface BiTxRow {
  amount: unknown;
  fee: unknown;
  net_amount: unknown;
  status: string | null;
  payment_channel: string | null;
  metadata: unknown;
  created_at: Date | null;
}

const COMPLETED = new Set(['completed', 'success', 'succeeded']);
const PENDING = new Set(['pending', 'processing', 'held']);

function n(v: unknown): number {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
}

export function channelOf(row: BiTxRow): BiChannel {
  const meta =
    row.metadata &&
    typeof row.metadata === 'object' &&
    !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {};
  const pick = [row.payment_channel, meta.channel, meta.business_document].find(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  const raw = (pick ?? '').toLowerCase();
  if (raw === 'qr' || meta.isQrSale === true) return 'qr';
  if (raw === 'payment_link') return 'payment_link';
  if (raw === 'invoice') return 'invoice';
  if (raw === 'nfc') return 'nfc';
  return 'other';
}

export function stateOf(
  status: string | null,
): 'completed' | 'pending' | 'ignored' {
  const s = String(status ?? '').toLowerCase();
  if (COMPLETED.has(s)) return 'completed';
  if (PENDING.has(s)) return 'pending';
  return 'ignored';
}

export interface BiLine {
  key: BiChannel;
  label: string;
  gross: number;
  fees: number;
  net: number;
  count: number;
}

export interface BiSummary {
  income: {
    by_channel: BiLine[];
    gross: number;
    fees: number;
    net: number;
    count: number;
  };
  pending: { count: number; gross: number };
  series: { period: string; net: number }[];
}

const r2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** Sales received: gross is what the customer paid for the sale, fees are FARM's sale fee, net is what was credited. */
export function summarize(rows: BiTxRow[], bucket: 'day' | 'month'): BiSummary {
  const lines = new Map<BiChannel, BiLine>();
  const series = new Map<string, number>();
  let pendingCount = 0;
  let pendingGross = 0;
  for (const row of rows) {
    const state = stateOf(row.status);
    const gross = n(row.amount);
    if (state === 'pending') {
      pendingCount += 1;
      pendingGross += gross;
      continue;
    }
    if (state !== 'completed') continue;
    const fee = Math.max(0, n(row.fee));
    const net = row.net_amount == null ? gross - fee : n(row.net_amount);
    const key = channelOf(row);
    const line = lines.get(key) ?? {
      key,
      label: BI_CHANNEL_LABELS[key],
      gross: 0,
      fees: 0,
      net: 0,
      count: 0,
    };
    line.gross += gross;
    line.fees += fee;
    line.net += net;
    line.count += 1;
    lines.set(key, line);
    if (row.created_at) {
      const iso = row.created_at.toISOString();
      const period = bucket === 'month' ? iso.slice(0, 7) : iso.slice(0, 10);
      series.set(period, (series.get(period) ?? 0) + net);
    }
  }
  const byChannel = [...lines.values()]
    .map((l) => ({
      ...l,
      gross: r2(l.gross),
      fees: r2(l.fees),
      net: r2(l.net),
    }))
    .sort((a, b) => b.net - a.net);
  return {
    income: {
      by_channel: byChannel,
      gross: r2(byChannel.reduce((s, l) => s + l.gross, 0)),
      fees: r2(byChannel.reduce((s, l) => s + l.fees, 0)),
      net: r2(byChannel.reduce((s, l) => s + l.net, 0)),
      count: byChannel.reduce((s, l) => s + l.count, 0),
    },
    pending: { count: pendingCount, gross: r2(pendingGross) },
    series: [...series.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, net]) => ({ period, net: r2(net) })),
  };
}

export const BI_NOT_YET_INCLUDED = [
  'Manual cash, bank and external income',
  'Expenses (rent, salaries, stock and others)',
  'Loans, owner capital and owner withdrawals',
  'Profit and loss, cash flow and balance sheet reports',
];
