import { ApiPayoutsService } from './api-payouts.service';

describe('ApiPayoutsService on-chain business payouts', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  function build(onchainCreate: jest.Mock) {
    const update = jest.fn().mockResolvedValue({});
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
      audit_logs: { create: jest.fn().mockResolvedValue({}) },
    };
    const withdraw: any = { createWithdrawal: jest.fn() };
    const svc = new ApiPayoutsService(
      prisma,
      withdraw,
      { emit: jest.fn() } as any,
      { create: onchainCreate } as any,
    );
    return { svc, update, withdraw };
  }

  it('routes ONCHAIN to the on-chain service with the payout record as idempotency key', async () => {
    process.env.BUSINESS_WALLET_ENABLED = 'false';
    const create = jest.fn().mockResolvedValue({
      reference: 'ref-1',
      status: 'queued',
      amount_farm: 1000,
      fee_farm: 15,
      settlement_farm: 985,
      asset: 'USDC',
      asset_amount: '7.59767',
      to_address: 'ADDR',
      tx_id: null,
      explorer_url: null,
    });
    const { svc, update, withdraw } = build(create);
    const res = await svc.create(
      { businessId: 'b', ownerUserId: 'owner', actorUserId: 'finance-1' },
      {
        amount: 1000,
        method: 'ONCHAIN',
        crypto_currency: 'USDC',
        crypto_address: 'ADDR',
      } as any,
      'idem-key-123',
    );
    expect(withdraw.createWithdrawal).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(
      'owner',
      {
        asset: 'USDC',
        amount: 1000,
        address: 'ADDR',
        idempotency_key: 'biz:p1',
      },
      expect.objectContaining({
        businessId: 'b',
        actorUserId: 'finance-1',
        preAuthorized: 'business_member_pin:finance-1',
      }),
    );
    expect(res.data).toMatchObject({
      reference: 'ref-1',
      fee: 15,
      settlement: 985,
      status: 'PROCESSING',
      onchain: { asset: 'USDC', asset_amount: '7.59767' },
    });
    expect(update.mock.calls[0][0].data.status).toBe('submitted');
  });

  it('a refused on-chain payout marks the record failed', async () => {
    process.env.BUSINESS_WALLET_ENABLED = 'false';
    const create = jest
      .fn()
      .mockRejectedValue(new Error('has not opted in to USDC'));
    const { svc, update } = build(create);
    await expect(
      svc.create(
        { businessId: 'b', ownerUserId: 'owner', actorUserId: 'f' },
        {
          amount: 1000,
          method: 'ONCHAIN',
          crypto_currency: 'USDC',
          crypto_address: 'ADDR',
        } as any,
        'idem-key-456',
      ),
    ).rejects.toThrow(/opted in/);
    expect(update.mock.calls[0][0].data.status).toBe('failed');
  });
});
