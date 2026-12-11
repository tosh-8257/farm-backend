import { channelOf, stateOf, summarize, BiTxRow } from './bi-rules';

const row = (o: Partial<BiTxRow>): BiTxRow => ({
  amount: 100,
  fee: 1,
  net_amount: 99,
  status: 'completed',
  payment_channel: 'qr',
  metadata: {},
  created_at: new Date('2026-12-01T10:00:00Z'),
  ...o,
});

describe('Business Intelligence rules', () => {
  it('maps channels from the column or metadata', () => {
    expect(channelOf(row({ payment_channel: 'qr' }))).toBe('qr');
    expect(
      channelOf(
        row({
          payment_channel: null,
          metadata: { business_document: 'invoice' },
        }),
      ),
    ).toBe('invoice');
    expect(
      channelOf(
        row({ payment_channel: null, metadata: { channel: 'payment_link' } }),
      ),
    ).toBe('payment_link');
    expect(channelOf(row({ payment_channel: null, metadata: null }))).toBe(
      'other',
    );
  });

  it('only counts completed sales; pending is apart; failed ignored', () => {
    expect(stateOf('completed')).toBe('completed');
    expect(stateOf('pending')).toBe('pending');
    expect(stateOf('failed')).toBe('ignored');
    const s = summarize(
      [
        row({}),
        row({ status: 'pending', amount: 50 }),
        row({ status: 'failed', amount: 70 }),
        row({
          payment_channel: 'invoice',
          amount: 200,
          fee: 2,
          net_amount: null,
        }),
      ],
      'day',
    );
    expect(s.income.gross).toBe(300);
    expect(s.income.fees).toBe(3);
    expect(s.income.net).toBe(297);
    expect(s.income.count).toBe(2);
    expect(s.pending).toEqual({ count: 1, gross: 50 });
    expect(s.income.by_channel.map((l) => l.key)).toEqual(['invoice', 'qr']);
    expect(s.series).toEqual([{ period: '2026-12-01', net: 297 }]);
  });

  it('buckets by month for a year and returns empty totals with no data', () => {
    expect(summarize([row({})], 'month').series[0].period).toBe('2026-12');
    const empty = summarize([], 'day');
    expect(empty.income).toEqual({
      by_channel: [],
      gross: 0,
      fees: 0,
      net: 0,
      count: 0,
    });
  });
});
