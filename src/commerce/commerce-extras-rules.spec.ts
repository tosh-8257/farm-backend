import {
  docStatus,
  listingStatusOnImport,
  marginWarnings,
  settlementIssues,
} from './commerce-extras-rules';

describe('commerce extras rules', () => {
  it('listing approval flag', () => {
    expect(listingStatusOnImport({})).toBe('active');
    expect(
      listingStatusOnImport({ DROPSHIP_LISTING_APPROVAL_REQUIRED: 'true' }),
    ).toBe('pending_review');
  });
  it('margin warnings', () => {
    expect(marginWarnings(100, 120, -30)).toHaveLength(2);
    expect(marginWarnings(100, 90, 2)).toEqual(['Your margin is under 5%.']);
    expect(marginWarnings(200, 100, 80)).toEqual([]);
  });
  it('document status', () => {
    const now = new Date('2026-12-11T00:00:00Z');
    expect(docStatus(null, now)).toBe('missing_date');
    expect(docStatus(new Date('2026-12-01'), now)).toBe('expired');
    expect(docStatus(new Date('2026-12-20'), now)).toBe('expiring');
    expect(docStatus(new Date('2027-06-01'), now)).toBe('valid');
  });
  it('settlement reconciliation', () => {
    const base = {
      retail: 100,
      supplier_payable: 70,
      commission_farm: 7,
      seller_net: 23,
      order_retail_total: 100,
      payment_status: 'completed',
      payment_amount: 100,
    };
    expect(settlementIssues(base)).toEqual([]);
    expect(settlementIssues({ ...base, seller_net: 20 })).toContain(
      'split_does_not_add_up',
    );
    expect(settlementIssues({ ...base, payment_status: 'pending' })).toContain(
      'payment_pending',
    );
    expect(
      settlementIssues({
        ...base,
        order_retail_total: null,
        payment_status: null,
        payment_amount: null,
      }),
    ).toEqual(['order_missing', 'payment_missing']);
  });
});
