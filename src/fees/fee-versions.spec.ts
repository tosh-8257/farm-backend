import {
  activeVersion,
  canTransition,
  matchRule,
  parseRules,
  revenueSplit,
} from './fee-versions';

const d = (s: string) => new Date(s);

describe('fee engine v2 rules', () => {
  it('validates rules', () => {
    expect(
      parseRules([{ key: 'withdrawal', percent: 1.2, provider: 'Paystack' }])[0]
        .provider,
    ).toBe('paystack');
    expect(() => parseRules([])).toThrow();
    expect(() => parseRules([{ key: 'nope', percent: 1 }])).toThrow(
      'Unknown fee type',
    );
    expect(() => parseRules([{ key: 'withdrawal', percent: 101 }])).toThrow();
    expect(() =>
      parseRules([
        { key: 'withdrawal', percent: 1 },
        { key: 'withdrawal', percent: 2 },
      ]),
    ).toThrow('Duplicate');
  });

  it('picks the approved version in force, promo first', () => {
    const vs = [
      {
        id: 'std',
        kind: 'standard',
        status: 'approved',
        effective_from: d('2026-12-01'),
        effective_to: null,
        rules: [],
      },
      {
        id: 'promo',
        kind: 'promo',
        status: 'approved',
        effective_from: d('2026-12-10'),
        effective_to: d('2026-12-20'),
        rules: [],
      },
      {
        id: 'draft',
        kind: 'promo',
        status: 'draft',
        effective_from: d('2026-12-01'),
        effective_to: null,
        rules: [],
      },
    ];
    expect(activeVersion(vs, d('2026-12-11'))?.id).toBe('promo');
    expect(activeVersion(vs, d('2026-12-21'))?.id).toBe('std');
    expect(activeVersion(vs, d('2026-11-01'))).toBeNull();
  });

  it('matches the most specific scoped rule', () => {
    const rules = parseRules([
      { key: 'deposit_card', percent: 2.9 },
      { key: 'deposit_card', percent: 3.5, country: 'ng' },
      { key: 'deposit_card', percent: 3.9, country: 'ng', currency: 'usd' },
    ]);
    expect(matchRule(rules, 'deposit_card', {})?.percent).toBe(2.9);
    expect(matchRule(rules, 'deposit_card', { country: 'NG' })?.percent).toBe(
      3.5,
    );
    expect(
      matchRule(rules, 'deposit_card', { country: 'ng', currency: 'USD' })
        ?.percent,
    ).toBe(3.9);
    expect(matchRule(rules, 'withdrawal', {})).toBeNull();
  });

  it('status moves and revenue split', () => {
    expect(canTransition('draft', 'approved')).toBe(true);
    expect(canTransition('retired', 'approved')).toBe(false);
    expect(revenueSplit(29, 20.3)).toEqual({
      gross: 29,
      provider_cost: 20.3,
      net: 8.7,
    });
  });
});
