import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { BusinessPayoutsController } from './business-payouts.controller';
import { DashboardPayoutDto } from './business-api.dto';
import { ApiPayoutsService } from './api-payouts.service';

function make() {
  const payouts = {
    createFromDashboard: jest.fn().mockResolvedValue({ data: { id: 'w1' } }),
  };
  const auth = { verifyPin: jest.fn().mockResolvedValue(undefined) };
  const security = {
    verifyDevice: jest.fn().mockResolvedValue({ trusted: true }),
  };
  const ctrl = new BusinessPayoutsController(
    payouts as any,
    {} as any,
    auth as any,
    security as any,
  );
  return { ctrl, payouts, auth };
}

const body = {
  amount: 100,
  method: 'MOBILE_MONEY' as const,
  account_name: 'Amina',
  phone_number: '0712345678',
  pin: '1234',
};

describe('business payout idempotency key', () => {
  it('uses the key the app sends in the body, and hashes the payout without it', async () => {
    const { ctrl, payouts } = make();
    await ctrl.request(
      { id: 'u1' },
      {
        ...body,
        idempotency_key: 'app-payout-0001',
      },
    );
    const [, , , sent, key] = payouts.createFromDashboard.mock.calls[0];
    expect(key).toBe('app-payout-0001');
    expect(sent).not.toHaveProperty('idempotency_key');
    expect(sent).not.toHaveProperty('biometric_auth');
    expect(sent.amount).toBe(100);
  });

  it('retry with PIN after a biometric first try is the same request', async () => {
    const { ctrl, payouts } = make();
    await ctrl.request(
      { id: 'u1' },
      {
        ...body,
        pin: undefined,
        biometric_auth: true,
        device_fingerprint: 'dev-1',
        idempotency_key: 'app-payout-0002',
      },
    );
    await ctrl.request(
      { id: 'u1' },
      {
        ...body,
        idempotency_key: 'app-payout-0002',
      },
    );
    const a = payouts.createFromDashboard.mock.calls[0][3];
    const b = payouts.createFromDashboard.mock.calls[1][3];
    const { pin: _pa, ...ra } = a;
    const { pin: _pb, ...rb } = b;
    expect(ApiPayoutsService.hash(ra)).toBe(ApiPayoutsService.hash(rb));
  });

  it('falls back to the header, then to a fresh key', async () => {
    const { ctrl, payouts } = make();
    await ctrl.request({ id: 'u1' }, { ...body }, 'header-key-0001');
    await ctrl.request({ id: 'u1' }, { ...body });
    expect(payouts.createFromDashboard.mock.calls[0][4]).toBe(
      'header-key-0001',
    );
    expect(payouts.createFromDashboard.mock.calls[1][4]).toMatch(/^dash_/);
  });

  it('rejects a malformed key before any money logic', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    await expect(
      pipe.transform(
        { ...body, idempotency_key: 'short' },
        { type: 'body', metatype: DashboardPayoutDto },
      ),
    ).rejects.toBeDefined();
    await expect(
      pipe.transform(
        { ...body, idempotency_key: 'app-payout-0003' },
        { type: 'body', metatype: DashboardPayoutDto },
      ),
    ).resolves.toBeDefined();
  });
});

describe('dashboard payout retry with the same key', () => {
  it('pays once: the second request replays the stored result', async () => {
    const stored: any = {};
    const prisma: any = {
      businesses: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'approved',
          merchant_id: 'm',
          merchant: { status: 'approved' },
        }),
      },
      business_api_payouts: {
        create: jest.fn().mockImplementation(({ data }) => {
          if (stored.row)
            return Promise.reject(
              Object.assign(new Error('dup'), { code: 'P2002' }),
            );
          stored.row = { id: 'p1', status: 'processing', ...data };
          return Promise.resolve(stored.row);
        }),
        findUnique: jest.fn().mockImplementation(() => stored.row),
        update: jest.fn().mockImplementation(({ data }) => {
          Object.assign(stored.row, data);
          return Promise.resolve(stored.row);
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      audit_logs: { create: jest.fn().mockResolvedValue({}) },
    };
    const withdraw: any = {
      createWithdrawal: jest.fn().mockResolvedValue({
        reference: 'W1',
        withdrawal: { id: 'w', amount: 100, fee: 2, settlement: 98 },
      }),
    };
    const svc = new ApiPayoutsService(prisma, withdraw, {
      emit: jest.fn(),
    });
    const access = {
      resolve: jest.fn().mockResolvedValue({
        business: { id: 'biz', owner_user_id: 'owner' },
      }),
    };
    const ctrl = new BusinessPayoutsController(
      svc,
      access as any,
      { verifyPin: jest.fn().mockResolvedValue(undefined) } as any,
      undefined as any,
    );
    const dto = { ...body, idempotency_key: 'app-payout-0009' } as any;
    const first: any = await ctrl.request({ id: 'owner' }, { ...dto });
    const second: any = await ctrl.request({ id: 'owner' }, { ...dto });
    expect(withdraw.createWithdrawal).toHaveBeenCalledTimes(1);
    expect(first.data.reference).toBe('W1');
    expect(second.idempotent_replay).toBe(true);
  });
});
