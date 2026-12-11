import {
  parsePage,
  parseSection,
  parseStatus,
  statusCounts,
} from './admin-commerce-monitor';

describe('admin commerce monitor helpers', () => {
  it('defaults and validates the section', () => {
    expect(parseSection('Stores')).toBe('stores');
    expect(parseSection('drop table')).toBe('suppliers');
    expect(parseSection(undefined)).toBe('suppliers');
  });
  it('clamps paging', () => {
    expect(parsePage(undefined, undefined)).toEqual({
      page: 1,
      limit: 25,
      skip: 0,
    });
    expect(parsePage('3', '500')).toEqual({ page: 3, limit: 100, skip: 200 });
    expect(parsePage('-2', '0')).toEqual({ page: 1, limit: 25, skip: 0 });
  });
  it('accepts only simple status words', () => {
    expect(parseStatus('Submitted')).toBe('submitted');
    expect(parseStatus("x' or 1=1")).toBeUndefined();
  });
  it('turns groupBy rows into counts', () => {
    expect(
      statusCounts([
        { status: 'approved', _count: { _all: 2 } },
        { status: null, _count: { _all: 1 } },
      ]),
    ).toEqual({ approved: 2, unknown: 1 });
  });
});
