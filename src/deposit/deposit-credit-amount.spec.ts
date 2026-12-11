import { resolveDepositCreditAmount } from './deposit.utils';

describe('resolveDepositCreditAmount with deposit fees', () => {
  it('credits the net when credit_amount is set, even with a gross amount_fiat', () => {
    expect(
      resolveDepositCreditAmount({
        amount: 97.1,
        metadata: { amount_fiat: 100, credit_amount: 97.1 },
      }),
    ).toBe(97.1);
  });
  it('is unchanged for deposits without a fee', () => {
    expect(
      resolveDepositCreditAmount({
        amount: 100,
        metadata: { amount_fiat: 100 },
      }),
    ).toBe(100);
  });
});
