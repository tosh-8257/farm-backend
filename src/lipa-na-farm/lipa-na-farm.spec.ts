import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { LipaNaFarmService } from './lipa-na-farm.service';
import {
  payeeLabelFor,
  providerRecipientName,
  isLipaReference,
  lipaQuote,
  normalizeKenyanMobile,
  validateTarget,
} from './lipa-na-farm.rules';
import { platformStatus } from '../platform/platform-status';
import { PaystackTransferInitiationError } from '../paystack/paystack.service';

const USER = '11111111-1111-1111-1111-111111111111';
const WALLET = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FEE_WALLET = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

/** Minimal in-memory Prisma with rollback on $transaction failure. */
function fakePrisma(balance = 5000) {
  let state: any = {
    wallets: [
      {
        id: WALLET,
        user_id: USER,
        is_active: true,
        wallet_type: 'user',
        balance,
        locked_balance: 0,
        is_frozen: false,
      },
      {
        id: FEE_WALLET,
        user_id: 'admin',
        is_active: true,
        wallet_type: 'user',
        balance: 0,
        locked_balance: 0,
        is_frozen: false,
      },
    ],
    lipa_payments: [] as any[],
    lipa_recipients: [] as any[],
    transactions: [] as any[],
    ledger_entries: [] as any[],
  };
  let seq = 0;
  const id = () => `00000000-0000-0000-0000-${String(++seq).padStart(12, '0')}`;
  const W = (wid: string) => state.wallets.find((w: any) => w.id === wid);
  const matchStatus = (row: any, s: any) =>
    s === undefined
      ? true
      : typeof s === 'string'
        ? row.status === s
        : s.in
          ? s.in.includes(row.status)
          : s.notIn
            ? !s.notIn.includes(row.status)
            : true;
  const findPayment = (where: any) =>
    state.lipa_payments.find((p: any) =>
      where.reference
        ? p.reference === where.reference
        : where.id
          ? p.id === where.id && (!where.user_id || p.user_id === where.user_id)
          : where.user_id_idempotency_key
            ? p.user_id === where.user_id_idempotency_key.user_id &&
              p.idempotency_key ===
                where.user_id_idempotency_key.idempotency_key
            : false,
    ) ?? null;
  const recipKey = (k: any) => (r: any) =>
    r.user_id === k.user_id &&
    r.kind === k.kind &&
    r.destination === k.destination &&
    r.account_reference === k.account_reference;

  const prisma: any = {
    wallets: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          state.wallets.find((w: any) => w.user_id === where.user_id) ?? null,
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        W(where.id) ? { ...W(where.id) } : null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const w = W(where.id);
        if (data.balance?.increment !== undefined)
          w.balance += Number(data.balance.increment);
        return w;
      }),
    },
    users: {
      findFirst: jest.fn(async () => ({ wallets: [W(FEE_WALLET)] })),
    },
    lipa_payments: {
      findUnique: jest.fn(async ({ where }: any) => findPayment(where)),
      findFirst: jest.fn(async ({ where }: any) => findPayment(where)),
      create: jest.fn(async ({ data }: any) => {
        if (
          state.lipa_payments.some(
            (p: any) =>
              p.user_id === data.user_id &&
              p.idempotency_key === data.idempotency_key,
          )
        ) {
          throw new Error('unique');
        }
        const row = {
          id: id(),
          created_at: new Date(),
          completed_at: null,
          refunded_at: null,
          failure_reason: null,
          transfer_code: null,
          ...data,
          amount: Number(data.amount),
          fee: Number(data.fee),
          total: Number(data.total),
        };
        state.lipa_payments.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(findPayment(where), data),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = state.lipa_payments.filter(
          (p: any) => p.id === where.id && matchStatus(p, where.status),
        );
        rows.forEach((r: any) => Object.assign(r, data));
        return { count: rows.length };
      }),
      aggregate: jest.fn(async ({ where }: any) => {
        const rows = state.lipa_payments.filter(
          (p: any) =>
            p.user_id === where.user_id && matchStatus(p, where.status),
        );
        return {
          _sum: { amount: rows.reduce((s: number, r: any) => s + r.amount, 0) },
          _count: { _all: rows.length },
        };
      }),
      findMany: jest.fn(async () => state.lipa_payments),
      count: jest.fn(async () => 0),
    },
    lipa_recipients: {
      findMany: jest.fn(async () => state.lipa_recipients),
      findUnique: jest.fn(
        async ({ where }: any) =>
          state.lipa_recipients.find(
            recipKey(where.user_id_kind_destination_account_reference),
          ) ?? null,
      ),
      upsert: jest.fn(async ({ where, create }: any) => {
        const found = state.lipa_recipients.find(
          recipKey(where.user_id_kind_destination_account_reference),
        );
        if (found) return found;
        const row = { id: id(), ...create };
        state.lipa_recipients.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = state.lipa_recipients.filter(recipKey(where));
        rows.forEach((r: any) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    transactions: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: id(), ...data };
        state.transactions.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(
          state.transactions.find((t: any) => t.id === where.id),
          data,
        ),
      ),
    },
    ledger_entries: {
      create: jest.fn(async ({ data }: any) => {
        state.ledger_entries.push(data);
        return data;
      }),
    },
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...v: any[]) => {
      const sql = strings
        .join('?')
        .replace(/::(numeric|uuid)/g, '')
        .replace(/\s+/g, ' ');
      if (sql.includes('locked_balance = COALESCE(locked_balance, 0) + ?')) {
        const [total, wid] = v;
        const w = W(wid);
        if (w.is_frozen || w.balance - w.locked_balance < total) return 0;
        w.locked_balance += total;
        return 1;
      }
      if (
        sql.includes('SET balance = COALESCE(balance, 0) - ?, locked_balance')
      ) {
        const [total, , wid] = v;
        const w = W(wid);
        if (w.balance < total) return 0;
        w.balance -= total;
        w.locked_balance = Math.max(w.locked_balance - total, 0);
        return 1;
      }
      if (sql.includes('SET locked_balance = GREATEST')) {
        const [total, wid] = v;
        const w = W(wid);
        w.locked_balance = Math.max(w.locked_balance - total, 0);
        return 1;
      }
      if (sql.includes('SET balance = COALESCE(balance, 0) - ? WHERE')) {
        const [fee, wid] = v;
        const w = W(wid);
        if (w.balance < fee) return 0;
        w.balance -= fee;
        return 1;
      }
      throw new Error(`unexpected SQL ${sql}`);
    }),
    $transaction: jest.fn(async (fn: any) => {
      const snapshot = JSON.parse(JSON.stringify(state));
      try {
        return await fn(prisma);
      } catch (e) {
        state = snapshot;
        throw e;
      }
    }),
  };
  return {
    prisma,
    state: () => state,
    wallet: () => W(WALLET),
    feeWallet: () => W(FEE_WALLET),
  };
}

function setup(opts: { balance?: number } = {}) {
  const db = fakePrisma(opts.balance);
  const auth = {
    verifyPin: jest.fn(async (_u: string, pin: string) => {
      if (pin !== '1234') throw new BadRequestException('Invalid PIN');
      return true;
    }),
  };
  const paystack = {
    createTransferRecipient: jest.fn(async () => ({
      recipient_code: 'RCP_test123',
      details: { account_name: null },
    })),
    initiateTransfer: jest.fn(async (p: any) => ({
      status: true,
      data: {
        status: 'pending',
        transfer_code: 'TRF_test',
        reference: p.reference,
      },
    })),
    getTransferByReference: jest.fn(),
    resolveAccountName: jest.fn(async () => null),
  };
  const notifications = {
    sendNotification: jest.fn(async () => ({ id: 'n1' })),
  };
  const security = { verifyDevice: jest.fn(async () => ({ trusted: true })) };
  const svc = new LipaNaFarmService(
    db.prisma,
    auth as any,
    paystack as any,
    notifications as any,
    security as any,
  );
  return { ...db, auth, paystack, notifications, svc };
}

const TILL = { kind: 'till', destination: '247247', amount: 1000 };

describe('Lipa na FARM', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LIPA_NA_FARM_ENABLED = 'true';
    delete process.env.LIPA_NA_FARM_FEE_BPS;
    delete process.env.LIPA_NA_FARM_DAILY_MAX_COUNT;
    delete process.env.LIPA_NA_FARM_FEE_WALLET_ID;
  });
  afterAll(() => {
    process.env = saved;
  });

  describe('rules', () => {
    it('defaults the fee to 150 bps (1.5%)', () => {
      expect(lipaQuote(1000)).toEqual({
        amount: 1000,
        fee: 15,
        total: 1015,
        fee_bps: 150,
      });
      expect(lipaQuote(333, 150)).toEqual({
        amount: 333,
        fee: 5,
        total: 338,
        fee_bps: 150,
      });
    });

    it('validates till, paybill and mobile targets', () => {
      expect(validateTarget({ kind: 'till', destination: '247247' })).toEqual({
        kind: 'till',
        destination: '247247',
        accountReference: null,
      });
      expect(() =>
        validateTarget({ kind: 'paybill', destination: '888880' }),
      ).toThrow(BadRequestException);
      expect(
        validateTarget({
          kind: 'paybill',
          destination: '888880',
          accountReference: 'ACC-12',
        }).accountReference,
      ).toBe('ACC-12');
      expect(normalizeKenyanMobile('+254712345678')).toBe('0712345678');
      expect(normalizeKenyanMobile('0112345678')).toBe('0112345678');
      expect(normalizeKenyanMobile('12345')).toBeNull();
      expect(isLipaReference('lnf_abc')).toBe(true);
      expect(isLipaReference('abc')).toBe(false);
    });

    it('is exposed in platform status and off by default', () => {
      const off = platformStatus({}).data.modules.find(
        (m) => m.id === 'lipa_na_farm',
      );
      expect(off).toEqual({
        id: 'lipa_na_farm',
        enabled: false,
        gated_by: 'LIPA_NA_FARM_ENABLED',
      });
      const on = platformStatus({ LIPA_NA_FARM_ENABLED: 'true' });
      expect(
        on.data.modules.find((m) => m.id === 'lipa_na_farm')?.enabled,
      ).toBe(true);
      expect(on.data.lipa_na_farm).toEqual({ enabled: true, fee_bps: 150 });
    });
  });

  it('refuses quotes and payments while the flag is off', async () => {
    process.env.LIPA_NA_FARM_ENABLED = 'false';
    const t = setup();
    await expect(t.svc.quote(USER, TILL)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      t.svc.pay(USER, { ...TILL, idempotencyKey: 'key-00000001', pin: '1234' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.paystack.initiateTransfer).not.toHaveBeenCalled();
    expect(t.wallet().locked_balance).toBe(0);
  });

  it('quotes amount, fee and total', async () => {
    const t = setup();
    const q = await t.svc.quote(USER, {
      kind: 'paybill',
      destination: '888880',
      accountReference: 'A1',
      amount: 2000,
    });
    expect(q).toMatchObject({
      amount: 2000,
      fee: 30,
      total: 2030,
      farm_debit: 2030,
      currency: 'KES',
      sufficient_balance: true,
    });
  });

  it('pays a till: holds total, sends the Paystack transfer, settles on transfer.success', async () => {
    const t = setup();
    const res = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000001',
      pin: '1234',
    });
    expect(res.replayed).toBe(false);
    expect(res.receipt).toMatchObject({
      status: 'processing',
      amount: 1000,
      fee: 15,
      total: 1015,
    });
    expect(t.paystack.createTransferRecipient).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'mobile_money_business',
        bank_code: 'MPTILL',
        account_number: '247247',
        currency: 'KES',
      }),
    );
    expect(t.paystack.initiateTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 1000,
        currency: 'KES',
        recipient: 'RCP_test123',
        account_reference: '247247',
        reference: res.receipt.reference,
      }),
    );
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 1015 });

    const ok = await t.svc.handleTransferWebhook('transfer.success', {
      reference: res.receipt.reference,
      amount: 100000,
      currency: 'KES',
      transfer_code: 'TRF_test',
    });
    expect(ok).toBe(true);
    expect(t.wallet()).toMatchObject({ balance: 3985, locked_balance: 0 });
    expect(t.feeWallet().balance).toBe(15);
    expect(t.state().transactions[0].status).toBe('completed');
    expect(t.state().lipa_payments[0].status).toBe('completed');
    expect(t.notifications.sendNotification).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({ type: 'lipa_na_farm_completed' }),
    );
  });

  it('stores the provider-verified name from transfer.success and shows it in history and the alert', async () => {
    const t = setup();
    const res = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000077',
      pin: '1234',
    });
    const ok = await t.svc.handleTransferWebhook('transfer.success', {
      reference: res.receipt.reference,
      amount: 100000,
      currency: 'KES',
      transfer_code: 'TRF_name',
      recipient: {
        name: 'our label',
        details: { account_name: 'MAMA MBOGA SHOP' },
      },
    });
    expect(ok).toBe(true);
    const row = t.state().lipa_payments[0];
    expect(row.recipient_name).toBe('MAMA MBOGA SHOP');
    expect(row.name_verified).toBe(true);
    expect(t.state().transactions[0].description).toBe(
      'Lipa na FARM — MAMA MBOGA SHOP (Till 247247)',
    );
    expect(t.notifications.sendNotification).toHaveBeenCalledWith(
      USER,
      expect.objectContaining({
        type: 'lipa_na_farm_completed',
        body: expect.stringContaining('MAMA MBOGA SHOP (Till 247247)'),
      }),
    );
  });

  it('labels names: verified, saved-only, or number only; never uses our own label', () => {
    const base = { kind: 'till', destination: '247247' };
    expect(
      payeeLabelFor({ ...base, recipient_name: 'A', name_verified: true }),
    ).toBe('A (Till 247247)');
    expect(
      payeeLabelFor({ ...base, recipient_name: 'A', name_verified: false }),
    ).toBe('A (saved name, Till 247247)');
    expect(payeeLabelFor(base)).toBe('Till 247247');
    expect(providerRecipientName({ name: 'our label' })).toBeNull();
    expect(
      providerRecipientName({ details: { account_name: '  ' } }),
    ).toBeNull();
    expect(providerRecipientName(null)).toBeNull();
  });

  it('ignores a duplicate transfer.success webhook', async () => {
    const t = setup();
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000002',
      pin: '1234',
    });
    const evt = {
      reference: receipt.reference,
      amount: 100000,
      currency: 'KES',
    };
    expect(await t.svc.handleTransferWebhook('transfer.success', evt)).toBe(
      true,
    );
    expect(await t.svc.handleTransferWebhook('transfer.success', evt)).toBe(
      false,
    );
    expect(await t.svc.handleTransferWebhook('transfer.failed', evt)).toBe(
      false,
    );
    expect(t.wallet()).toMatchObject({ balance: 3985, locked_balance: 0 });
    expect(t.feeWallet().balance).toBe(15);
  });

  it('refunds the hold exactly once on transfer.failed', async () => {
    const t = setup();
    const { receipt } = await t.svc.pay(USER, {
      kind: 'mobile',
      destination: '+254712345678',
      amount: 500,
      idempotencyKey: 'key-00000003',
      pin: '1234',
    });
    expect(t.paystack.createTransferRecipient).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'mobile_money',
        bank_code: 'MPESA',
        account_number: '0712345678',
      }),
    );
    expect(t.wallet().locked_balance).toBe(507.5);
    const evt = {
      reference: receipt.reference,
      amount: 50000,
      currency: 'KES',
      reason: 'Lipa na FARM M-Pesa 0712345678',
      gateway_response: 'Invalid number',
    };
    expect(await t.svc.handleTransferWebhook('transfer.failed', evt)).toBe(
      true,
    );
    expect(await t.svc.handleTransferWebhook('transfer.failed', evt)).toBe(
      false,
    );
    expect(await t.svc.handleTransferWebhook('transfer.reversed', evt)).toBe(
      false,
    );
    expect(await t.svc.handleTransferWebhook('transfer.success', evt)).toBe(
      false,
    );
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 0 });
    expect(t.feeWallet().balance).toBe(0);
    expect(t.state().lipa_payments[0]).toMatchObject({
      status: 'refunded',
      failure_reason: 'Invalid number',
    });
    expect(t.state().transactions[0].status).toBe('failed');
    expect(t.notifications.sendNotification).toHaveBeenCalledTimes(1);
  });

  it('credits back once when a completed transfer is reversed', async () => {
    const t = setup();
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000004',
      pin: '1234',
    });
    const evt = { reference: receipt.reference, amount: 100000 };
    await t.svc.handleTransferWebhook('transfer.success', evt);
    expect(await t.svc.handleTransferWebhook('transfer.reversed', evt)).toBe(
      true,
    );
    expect(await t.svc.handleTransferWebhook('transfer.reversed', evt)).toBe(
      false,
    );
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 0 });
    expect(t.feeWallet().balance).toBe(0);
    expect(t.state().lipa_payments[0].status).toBe('reversed');
  });

  it('ignores a webhook whose amount does not match', async () => {
    const t = setup();
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000005',
      pin: '1234',
    });
    expect(
      await t.svc.handleTransferWebhook('transfer.success', {
        reference: receipt.reference,
        amount: 999,
      }),
    ).toBe(false);
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 1015 });
  });

  it('releases the hold at once when Paystack rejects the transfer', async () => {
    const t = setup();
    t.paystack.initiateTransfer.mockRejectedValueOnce(
      new PaystackTransferInitiationError(
        'Insufficient Paystack balance',
        'rejected',
      ),
    );
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000006',
      pin: '1234',
    });
    expect(receipt.status).toBe('refunded');
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 0 });
  });

  it('keeps the hold when the Paystack outcome is unknown', async () => {
    const t = setup();
    t.paystack.initiateTransfer.mockRejectedValueOnce(
      new PaystackTransferInitiationError('timeout', 'unknown'),
    );
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000007',
      pin: '1234',
    });
    expect(receipt.status).toBe('unknown');
    expect(t.wallet().locked_balance).toBe(1015);
  });

  it('rejects insufficient balance without holding or calling Paystack', async () => {
    const t = setup({ balance: 1000 });
    await expect(
      t.svc.pay(USER, { ...TILL, idempotencyKey: 'key-00000008', pin: '1234' }),
    ).rejects.toThrow('Insufficient balance');
    expect(t.wallet()).toMatchObject({ balance: 1000, locked_balance: 0 });
    expect(t.state().lipa_payments).toHaveLength(0);
    expect(t.paystack.initiateTransfer).not.toHaveBeenCalled();
  });

  it('rejects a wrong PIN before touching the wallet', async () => {
    const t = setup();
    await expect(
      t.svc.pay(USER, { ...TILL, idempotencyKey: 'key-00000009', pin: '9999' }),
    ).rejects.toThrow('Invalid PIN');
    expect(t.wallet().locked_balance).toBe(0);
    expect(t.paystack.createTransferRecipient).not.toHaveBeenCalled();
  });

  it('requires a PIN or biometric confirmation', async () => {
    const t = setup();
    await expect(
      t.svc.pay(USER, { ...TILL, idempotencyKey: 'key-00000010' }),
    ).rejects.toThrow('Transaction PIN is required');
    const bio = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000011',
      biometric_auth: true,
      device_fingerprint: 'dev-1',
    });
    expect(bio.receipt.status).toBe('processing');
  });

  it('replays the same idempotency key and refuses it for a different payment', async () => {
    const t = setup();
    const first = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000012',
      pin: '1234',
    });
    const again = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000012',
      pin: '1234',
    });
    expect(again.replayed).toBe(true);
    expect(again.receipt.reference).toBe(first.receipt.reference);
    expect(t.paystack.initiateTransfer).toHaveBeenCalledTimes(1);
    expect(t.wallet().locked_balance).toBe(1015);
    await expect(
      t.svc.pay(USER, {
        ...TILL,
        amount: 2000,
        idempotencyKey: 'key-00000012',
        pin: '1234',
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('enforces the daily count limit', async () => {
    process.env.LIPA_NA_FARM_DAILY_MAX_COUNT = '1';
    const t = setup();
    await t.svc.pay(USER, {
      ...TILL,
      amount: 100,
      idempotencyKey: 'key-00000013',
      pin: '1234',
    });
    await expect(
      t.svc.pay(USER, {
        ...TILL,
        amount: 100,
        idempotencyKey: 'key-00000014',
        pin: '1234',
      }),
    ).rejects.toThrow('Daily limit');
    expect(t.wallet().locked_balance).toBe(101.5);
  });

  it('sends the paybill account number as the Paystack account_reference', async () => {
    const t = setup();
    await t.svc.pay(USER, {
      kind: 'paybill',
      destination: '888880',
      accountReference: 'INV-77',
      amount: 1000,
      idempotencyKey: 'key-00000015',
      pin: '1234',
    });
    expect(t.paystack.createTransferRecipient).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'mobile_money_business',
        bank_code: 'MPPAYBILL',
        account_number: '888880',
      }),
    );
    expect(t.paystack.initiateTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ account_reference: 'INV-77' }),
    );
  });

  it('reuses the saved recipient code for a repeat payee', async () => {
    const t = setup();
    await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000016',
      pin: '1234',
      saveRecipient: true,
    });
    await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000017',
      pin: '1234',
    });
    expect(t.paystack.createTransferRecipient).toHaveBeenCalledTimes(1);
    const r = await t.svc.recipients(USER);
    expect(r.saved).toHaveLength(1);
  });

  it('reconciles a stale payment from the Paystack verify endpoint', async () => {
    const t = setup();
    const { receipt } = await t.svc.pay(USER, {
      ...TILL,
      idempotencyKey: 'key-00000018',
      pin: '1234',
    });
    t.state().lipa_payments[0].created_at = new Date(
      Date.now() - 60 * 60 * 1000,
    );
    t.prisma.lipa_payments.findMany.mockResolvedValueOnce(
      t.state().lipa_payments,
    );
    t.paystack.getTransferByReference.mockResolvedValueOnce({
      status: 'failed',
      reference: receipt.reference,
    });
    await t.svc.reconcile();
    expect(t.wallet()).toMatchObject({ balance: 5000, locked_balance: 0 });
  });
});
