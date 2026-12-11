import { depositFeeEnabledFor, depositFeeMetadata } from './deposit-fee';
import { computeFee } from './fee-defaults';
import { depositFeePassthroughEnabled, quoteDeposit } from './deposit-fee';

const pct = (p: number) => (a: number) =>
  computeFee(
    {
      key: 'deposit_card',
      percent: p,
      flat: 0,
      min: 0,
      max: 0,
      source: 'default',
    },
    a,
  );

describe('deposit fee pass-through', () => {
  it('is off by default (net = gross)', () => {
    expect(depositFeePassthroughEnabled({})).toBe(false);
    expect(quoteDeposit('card', 1000, false, pct(2.9), 2.9)).toMatchObject({
      fee: 0,
      net: 1000,
    });
  });
  it('mobile money 1.5%, card 2.9%, crypto 1.5% when on', () => {
    expect(
      quoteDeposit('mobile_money', 1000, true, pct(1.5), 1.5),
    ).toMatchObject({ fee: 15, net: 985 });
    expect(quoteDeposit('card', 1000, true, pct(2.9), 2.9)).toMatchObject({
      fee: 29,
      net: 971,
    });
    expect(quoteDeposit('crypto', 200, true, pct(1.5), 1.5)).toMatchObject({
      fee: 3,
      net: 197,
    });
  });
  it('never charges more than the deposit', () => {
    expect(quoteDeposit('card', -5, true, pct(2.9), 2.9).net).toBe(0);
  });
});

describe('depositFeeEnabledFor', () => {
  it('charges every wired rail when on, respects DEPOSIT_FEE_METHODS', () => {
    const on = { DEPOSIT_FEE_PASSTHROUGH_ENABLED: 'true' };
    expect(depositFeeEnabledFor('crypto', on)).toBe(true);
    expect(depositFeeEnabledFor('card', on)).toBe(true);
    expect(depositFeeEnabledFor('mobile_money', on)).toBe(true);
    expect(
      depositFeeEnabledFor('card', { ...on, DEPOSIT_FEE_METHODS: 'crypto' }),
    ).toBe(false);
    expect(depositFeeEnabledFor('crypto', {})).toBe(false);
  });
  it('metadata carries the net credit only when a fee applies', () => {
    expect(depositFeeMetadata({ fee: 0, net: 100 }, 100)).toEqual({});
    expect(depositFeeMetadata({ fee: 2.9, net: 97.1 }, 100)).toMatchObject({
      credit_amount: 97.1,
      deposit_fee: 2.9,
      deposit_fee_collect: true,
    });
  });
});
