import { ApiPayoutsService } from './api-payouts.service';
import * as bw from '../business-ops/business-wallet';

jest.mock('../business-ops/business-wallet', () => ({
  businessWalletEnabled: () => true,
  settlementWalletFor: jest
    .fn()
    .mockResolvedValue({ id: 'biz', wallet_type: 'merchant' }),
  personalWalletOf: jest.fn().mockResolvedValue({ id: 'personal' }),
  internalMove: jest.fn().mockResolvedValue({}),
  returnBusinessPayoutFundingInTx: jest.fn().mockResolvedValue(true),
}));

describe('ApiPayoutsService Paystack business payout refunds', () => {
  const internalMove = bw.internalMove as jest.Mock;
  const returnFunding = bw.returnBusinessPayoutFundingInTx as jest.Mock;

  function build(withdrawalStatus: string, emit = jest.fn()) {
    const update = jest.fn().mockResolvedValue({});
    const tx = { marker: 'tx' };
    const prisma: any = {
      businesses: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'approved',
          merchant_id: 'm',
          merchant: { status: 'approved' },
        }),
      },
      business_api_payouts: {
        create: jest.fn().mockResolvedValue({ id: 'p1' }),
        update,
      },
      withdrawal: {
        findUnique: jest.fn().mockResolvedValue({
          status: withdrawalStatus,
          rejectionReason: 'Paystack: account invalid',
        }),
      },
      audit_logs: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((cb: (t: unknown) => unknown) => cb(tx)),
    };
    const withdraw: any = {
      createWithdrawal: jest.fn().mockResolvedValue({
        reference: 'WD-1',
        status: 'PROCESSING',
        withdrawal: { id: 'w1', amount: 500, fee: 7.5, settlement: 492.5 },
      }),
    };
    const svc = new ApiPayoutsService(prisma, withdraw, { emit } as any);
    return { svc, update, tx };
  }
  const call = (svc: ApiPayoutsService) =>
    svc.create(
      { businessId: 'b', ownerUserId: 'owner', actorUserId: 'fin' },
      {
        amount: 500,
        method: 'MOBILE_MONEY',
        phone_number: '+254700000000',
      } as any,
      'idem-key-123',
    );

  beforeEach(() => {
    internalMove.mockClear();
    returnFunding.mockClear();
  });

  it('a transfer that failed before the reference was saved goes back to the business wallet', async () => {
    const { svc, tx } = build('FAILED');
    const res = await call(svc);
    expect(internalMove).toHaveBeenCalledTimes(1); // funding only
    expect(internalMove.mock.calls[0][1]).toMatchObject({
      fromId: 'biz',
      toId: 'personal',
      kind: 'business_payout_funding',
    });
    expect(returnFunding).toHaveBeenCalledWith(
      tx,
      'WD-1',
      'Paystack: account invalid',
    );
    expect(res.data.status).toBe('FAILED');
  });

  it('a payout still processing is left to the failure hook', async () => {
    const { svc } = build('PROCESSING');
    const res = await call(svc);
    expect(returnFunding).not.toHaveBeenCalled();
    expect(res.data.status).toBe('PROCESSING');
  });

  it('an error after submit never reverses a live withdrawal', async () => {
    const emit = jest.fn(() => {
      throw new Error('webhook queue down');
    });
    const { svc, update } = build('PROCESSING', emit);
    await expect(call(svc)).rejects.toThrow('webhook queue down');
    expect(internalMove).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.status).toBe('submitted');
  });
});
