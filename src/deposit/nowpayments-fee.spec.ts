import { DepositService } from './deposit.service';

type Svc = {
  nowpaymentsDepositFee(g: number): Promise<number>;
};

describe('NOWPayments crypto deposit fee', () => {
  const env = { ...process.env };
  afterEach(() => (process.env = { ...env }));
  const make = () => {
    const fees = {
      fee: jest.fn((_k: string, a: number) =>
        Promise.resolve(Math.round(a * 1.5) / 100),
      ),
    };
    const svc = Object.create(DepositService.prototype) as Svc & {
      fees: unknown;
    };
    svc.fees = fees;
    return svc;
  };
  it('charges 1.5% when on', async () => {
    process.env.DEPOSIT_FEE_PASSTHROUGH_ENABLED = 'true';
    expect(await make().nowpaymentsDepositFee(1000)).toBe(15);
  });
  it('charges nothing when off', async () => {
    delete process.env.DEPOSIT_FEE_PASSTHROUGH_ENABLED;
    expect(await make().nowpaymentsDepositFee(1000)).toBe(0);
  });
});
