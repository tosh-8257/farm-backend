import { returnBusinessPayoutFundingInTx } from './business-wallet';

/**
 * In-memory tx double for the business payout refund path: a personal wallet
 * (where the withdrawal hold was just released) and the business wallet that
 * funded the payout.
 */
function fakeTx(opts: { funded?: boolean; frozen?: boolean } = {}) {
  const wallets: Record<string, any> = {
    personal: {
      id: 'personal',
      balance: 100,
      locked_balance: 0,
      is_frozen: !!opts.frozen,
    },
    biz: { id: 'biz', balance: 50, locked_balance: 0, is_frozen: false },
  };
  const payouts: any[] = [
    {
      id: 'rec-1',
      business_id: 'b-1',
      status: 'submitted',
      withdrawal_reference: 'WD-1',
      response: { data: { status: 'PROCESSING', amount: 100 } },
      error: null,
    },
  ];
  const transactions: any[] = [];
  if (opts.funded !== false)
    transactions.push({
      id: 'fund-1',
      status: 'completed',
      sender_wallet_id: 'biz',
      receiver_wallet_id: 'personal',
      amount: 100,
      metadata: { kind: 'business_payout_funding', payout_record: 'rec-1' },
    });
  const ledger: any[] = [];
  const pathMatch = (t: any, f: any) =>
    t.metadata?.[f.metadata.path[0]] === f.metadata.equals;
  const tx: any = {
    $executeRaw: (strings: TemplateStringsArray, ...values: any[]) => {
      const [amount, id, need] = values;
      const w = wallets[id];
      expect(strings.join('?')).toContain(
        'SET balance = COALESCE(balance, 0) -',
      );
      expect(need).toBe(amount);
      if (!w || w.is_frozen || w.balance - w.locked_balance < amount) return 0;
      w.balance -= amount;
      return 1;
    },
    wallets: {
      findUnique: ({ where }: any) => ({ ...wallets[where.id] }),
      update: ({ where, data }: any) => {
        wallets[where.id].balance += data.balance.increment;
        return { ...wallets[where.id] };
      },
    },
    transactions: {
      findFirst: ({ where }: any) =>
        transactions.find(
          (t) =>
            t.status === where.status &&
            where.AND.every((f: any) => pathMatch(t, f)),
        ) ?? null,
      create: ({ data }: any) => {
        const row = { id: `tx-${transactions.length + 1}`, ...data };
        transactions.push(row);
        return row;
      },
    },
    ledger_entries: { createMany: ({ data }: any) => ledger.push(...data) },
    business_api_payouts: {
      findFirst: ({ where }: any) =>
        payouts.find(
          (p) =>
            p.withdrawal_reference === where.withdrawal_reference &&
            p.status === where.status,
        ) ?? null,
      updateMany: ({ where, data }: any) => {
        const p = payouts.find(
          (r) => r.id === where.id && r.status === where.status,
        );
        if (!p) return { count: 0 };
        Object.assign(p, data);
        return { count: 1 };
      },
      update: ({ where, data }: any) =>
        Object.assign(
          payouts.find((r) => r.id === where.id),
          data,
        ),
    },
  };
  return { tx, wallets, payouts, transactions, ledger };
}

describe('returnBusinessPayoutFundingInTx (failed async business payout)', () => {
  it('returns the funding to the business wallet, not the owner personal wallet', async () => {
    const f = fakeTx();
    await expect(
      returnBusinessPayoutFundingInTx(f.tx, 'WD-1', 'Paystack transfer failed'),
    ).resolves.toBe(true);
    expect(f.wallets.personal.balance).toBe(0);
    expect(f.wallets.biz.balance).toBe(150);
    const rev = f.transactions.find(
      (t) => t.metadata.kind === 'business_payout_funding_reversal',
    );
    expect(rev).toMatchObject({
      sender_wallet_id: 'personal',
      receiver_wallet_id: 'biz',
      amount: 100,
      fee: 0,
      status: 'completed',
    });
    expect(rev.metadata).toMatchObject({
      payout_record: 'rec-1',
      withdrawal_reference: 'WD-1',
    });
    expect(f.ledger).toHaveLength(2);
    expect(f.payouts[0].status).toBe('failed');
    expect(f.payouts[0].response.data.status).toBe('FAILED');
    expect(f.payouts[0].response.refunded_to).toBe('business_wallet');
  });

  it('returns it only once (duplicate webhooks, reconciler, status check)', async () => {
    const f = fakeTx();
    await returnBusinessPayoutFundingInTx(f.tx, 'WD-1', 'failed');
    await expect(
      returnBusinessPayoutFundingInTx(f.tx, 'WD-1', 'failed'),
    ).resolves.toBe(false);
    expect(f.wallets.biz.balance).toBe(150);
    expect(f.wallets.personal.balance).toBe(0);
  });

  it('does nothing for a withdrawal that is not a business payout', async () => {
    const f = fakeTx();
    await expect(
      returnBusinessPayoutFundingInTx(f.tx, 'OTHER', 'failed'),
    ).resolves.toBe(false);
    expect(f.wallets.personal.balance).toBe(100);
    expect(f.wallets.biz.balance).toBe(50);
  });

  it('leaves the owner refund alone when the payout was not funded from the business wallet', async () => {
    const f = fakeTx({ funded: false });
    await expect(
      returnBusinessPayoutFundingInTx(f.tx, 'WD-1', 'failed'),
    ).resolves.toBe(false);
    expect(f.wallets.personal.balance).toBe(100);
    expect(f.payouts[0].status).toBe('submitted');
  });

  it('keeps the refund on the personal wallet and the record unchanged if the debit is refused', async () => {
    const f = fakeTx({ frozen: true });
    await expect(
      returnBusinessPayoutFundingInTx(f.tx, 'WD-1', 'failed'),
    ).resolves.toBe(false);
    expect(f.wallets.personal.balance).toBe(100);
    expect(f.wallets.biz.balance).toBe(50);
    expect(f.payouts[0].status).toBe('submitted');
    expect(f.payouts[0].error).toBeNull();
  });
});
