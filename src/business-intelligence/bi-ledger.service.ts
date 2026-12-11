import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { BusinessAccessService } from '../business-ops/business-access.service';
import {
  Account,
  AccountType,
  DEFAULT_CHART,
  ENTRY_KINDS,
  EntryInput,
  PostedLine,
  balanceSheet,
  buildLines,
  cashFlow,
  farmIncomeLines,
  journalCsv,
  monthlyPnl,
  openItems,
  taxSummary,
} from './bi-ledger-rules';

export interface PostEntryDto extends EntryInput {
  date?: string;
  memo?: string;
  counterparty?: string;
  idempotency_key: string;
}

/**
 * BI books: manual cash/bank/external income and expenses, loans, capital,
 * owner draws, receivables and payables as idempotent double-entry journal
 * entries; balance sheet, cash flow, monthly P&L and CSV export. Records
 * only: nothing here moves money.
 */
@Injectable()
export class BiLedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BusinessAccessService,
  ) {}

  /** 'user:<id>' for the Merchant Portal, 'biz:<id>' for a Business Account. */
  async scope(
    userId: string,
    business: boolean,
    write: boolean,
  ): Promise<string> {
    if (!business) return `user:${userId}`;
    const a = await this.access.resolve(
      userId,
      write ? 'invoices:manage' : 'analytics:read',
    );
    return `biz:${a.business.id}`;
  }

  async chart(scope: string): Promise<Account[]> {
    const custom = await this.prisma.bi_accounts.findMany({
      where: { scope_key: scope },
      select: { code: true, name: true, type: true },
    });
    const map = new Map(DEFAULT_CHART.map((a) => [a.code, a]));
    for (const c of custom)
      map.set(c.code, {
        code: c.code,
        name: c.name,
        type: c.type as AccountType,
      });
    return [...map.values()].sort((a, b) => a.code.localeCompare(b.code));
  }

  async addAccount(
    scope: string,
    a: { code: string; name: string; type: string },
  ) {
    if (!/^[1-6]\d{3}$/.test(a.code ?? ''))
      throw new BadRequestException('Account code is 4 digits (1000–6999).');
    const typeByDigit: Record<string, AccountType> = {
      '1': 'asset',
      '2': 'liability',
      '3': 'equity',
      '4': 'income',
      '5': 'expense',
      '6': 'expense',
    };
    const type = typeByDigit[a.code[0]];
    if (DEFAULT_CHART.some((c) => c.code === a.code))
      throw new BadRequestException('That code is a built-in account.');
    const name = (a.name ?? '').trim().slice(0, 80);
    if (!name) throw new BadRequestException('Enter an account name.');
    await this.prisma.bi_accounts.upsert({
      where: { scope_key_code: { scope_key: scope, code: a.code } },
      create: { scope_key: scope, code: a.code, name, type },
      update: { name },
    });
    return { data: await this.chart(scope) };
  }

  async post(scope: string, userId: string, dto: PostEntryDto) {
    const key = dto.idempotency_key?.trim().slice(0, 80);
    if (!key) throw new BadRequestException('idempotency_key is required.');
    if (!ENTRY_KINDS.includes(dto.kind))
      throw new BadRequestException('Unknown entry type.');
    const prior = await this.prisma.bi_journal.findUnique({
      where: {
        scope_key_idempotency_key: { scope_key: scope, idempotency_key: key },
      },
      include: { lines: true },
    });
    if (prior) return { data: this.viewEntry(prior), replay: true };
    let lines;
    try {
      lines = buildLines(dto, await this.chart(scope));
    } catch (e) {
      throw new BadRequestException(
        e instanceof Error ? e.message : 'Invalid entry.',
      );
    }
    const date = dto.date
      ? new Date(`${dto.date.slice(0, 10)}T00:00:00Z`)
      : new Date();
    if (Number.isNaN(date.getTime()))
      throw new BadRequestException('Invalid date.');
    try {
      const j = await this.prisma.bi_journal.create({
        data: {
          scope_key: scope,
          entry_date: date,
          kind: dto.kind,
          memo: dto.memo?.slice(0, 200) ?? null,
          counterparty: dto.counterparty?.slice(0, 120) ?? null,
          idempotency_key: key,
          created_by: userId,
          lines: { create: lines },
        },
        include: { lines: true },
      });
      return { data: this.viewEntry(j), replay: false };
    } catch (e) {
      // Concurrent duplicate: return the existing entry.
      const again = await this.prisma.bi_journal.findUnique({
        where: {
          scope_key_idempotency_key: { scope_key: scope, idempotency_key: key },
        },
        include: { lines: true },
      });
      if (again) return { data: this.viewEntry(again), replay: true };
      throw e;
    }
  }

  private viewEntry(j: {
    id: string;
    entry_date: Date;
    kind: string;
    memo: string | null;
    counterparty: string | null;
    lines: Array<{ account_code: string; debit: unknown; credit: unknown }>;
  }) {
    return {
      id: j.id,
      date: j.entry_date.toISOString().slice(0, 10),
      kind: j.kind,
      memo: j.memo,
      counterparty: j.counterparty,
      lines: j.lines.map((l) => ({
        account_code: l.account_code,
        debit: Number(l.debit),
        credit: Number(l.credit),
      })),
    };
  }

  private async posted(scope: string, to?: Date): Promise<PostedLine[]> {
    const rows = await this.prisma.bi_journal.findMany({
      where: { scope_key: scope, ...(to ? { entry_date: { lte: to } } : {}) },
      include: { lines: true },
      orderBy: { entry_date: 'asc' },
      take: 20000,
    });
    return rows.flatMap((j) =>
      j.lines.map((l) => ({
        account_code: l.account_code,
        debit: Number(l.debit),
        credit: Number(l.credit),
        date: j.entry_date,
        kind: j.kind,
      })),
    );
  }

  private range(from?: string, to?: string) {
    const t = to ? new Date(`${to.slice(0, 10)}T00:00:00Z`) : new Date();
    const f = from
      ? new Date(`${from.slice(0, 10)}T00:00:00Z`)
      : new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
    if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || f > t)
      throw new BadRequestException('Invalid date range.');
    return { f, t };
  }

  async entries(scope: string, from?: string, to?: string) {
    const { f, t } = this.range(from, to);
    const rows = await this.prisma.bi_journal.findMany({
      where: { scope_key: scope, entry_date: { gte: f, lte: t } },
      include: { lines: true },
      orderBy: { entry_date: 'desc' },
      take: 500,
    });
    return { data: rows.map((j) => this.viewEntry(j)) };
  }

  async balanceSheet(scope: string, asOf?: string) {
    const d = asOf ? new Date(`${asOf.slice(0, 10)}T00:00:00Z`) : new Date();
    return {
      data: balanceSheet(
        await this.posted(scope, d),
        d,
        await this.chart(scope),
      ),
    };
  }

  async cashFlow(scope: string, from?: string, to?: string) {
    const { f, t } = this.range(from, to);
    return { data: cashFlow(await this.posted(scope, t), f, t) };
  }

  /**
   * Posts completed FΛЯM sales (QR, payment link, invoice: merchant_payment)
   * into the books once each (idempotency key tx:<id>). Pending or failed
   * transactions are never posted. Safe to call repeatedly.
   */
  async syncIncome(scope: string, userId: string) {
    const since = new Date(Date.now() - 365 * 86400000);
    let where: Record<string, unknown>;
    if (scope.startsWith('biz:')) {
      const bid = scope.slice(4);
      where = { metadata: { path: ['business_id'], equals: bid } };
    } else {
      const w = await this.prisma.wallets.findFirst({
        where: { user_id: userId, is_active: true, wallet_type: 'user' },
        select: { id: true },
      });
      if (!w) return { data: { posted: 0, checked: 0 } };
      where = { receiver_wallet_id: w.id };
    }
    const txs = await this.prisma.transactions.findMany({
      where: {
        ...where,
        transaction_type: 'merchant_payment',
        status: 'completed',
        created_at: { gte: since },
      },
      select: {
        id: true,
        amount: true,
        fee: true,
        created_at: true,
        transaction_reference: true,
        payment_channel: true,
      },
      orderBy: { created_at: 'asc' },
      take: 2000,
    });
    if (!txs.length) return { data: { posted: 0, checked: 0 } };
    const existing = new Set(
      (
        await this.prisma.bi_journal.findMany({
          where: {
            scope_key: scope,
            idempotency_key: { in: txs.map((t) => `tx:${t.id}`) },
          },
          select: { idempotency_key: true },
        })
      ).map((e) => e.idempotency_key),
    );
    let posted = 0;
    for (const t of txs) {
      const key = `tx:${t.id}`;
      if (existing.has(key)) continue;
      const lines = farmIncomeLines(Number(t.amount), Number(t.fee ?? 0));
      if (!lines.length) continue;
      try {
        await this.prisma.bi_journal.create({
          data: {
            scope_key: scope,
            entry_date: t.created_at ?? new Date(),
            kind: 'farm_income',
            memo: `FΛЯM ${t.payment_channel ?? 'sale'} ${t.transaction_reference}`.slice(
              0,
              200,
            ),
            idempotency_key: key,
            created_by: userId,
            lines: { create: lines },
          },
        });
        posted += 1;
      } catch {
        // Unique key race: already posted by another request.
      }
    }
    return { data: { posted, checked: txs.length } };
  }

  async receivables(scope: string, account: '1100' | '2000') {
    const rows = await this.prisma.bi_journal.findMany({
      where: { scope_key: scope, lines: { some: { account_code: account } } },
      include: { lines: true },
      take: 20000,
    });
    return {
      data: openItems(
        rows.map((j) => ({
          counterparty: j.counterparty,
          lines: j.lines.map((l) => ({
            account_code: l.account_code,
            debit: Number(l.debit),
            credit: Number(l.credit),
          })),
        })),
        account,
      ),
    };
  }

  async tax(scope: string, from?: string, to?: string) {
    const { f, t } = this.range(from, to);
    const lines = (await this.posted(scope, t)).filter((l) => l.date >= f);
    const mode = (process.env.BI_TAX_MODE ?? '').toLowerCase();
    const pct =
      mode === 'vat' ? Number(process.env.BI_VAT_RATE_PCT ?? 16) || 16 : 0;
    return {
      data: {
        from: f.toISOString().slice(0, 10),
        to: t.toISOString().slice(0, 10),
        ...taxSummary(lines, pct),
      },
    };
  }

  async monthly(scope: string) {
    return {
      data: monthlyPnl(await this.posted(scope), await this.chart(scope)),
    };
  }

  async csv(scope: string, from?: string, to?: string): Promise<string> {
    const { f, t } = this.range(from, to);
    const chart = new Map(
      (await this.chart(scope)).map((a) => [a.code, a.name]),
    );
    const rows = await this.prisma.bi_journal.findMany({
      where: { scope_key: scope, entry_date: { gte: f, lte: t } },
      include: { lines: true },
      orderBy: { entry_date: 'asc' },
      take: 20000,
    });
    return journalCsv(
      rows.flatMap((j) =>
        j.lines.map((l) => ({
          date: j.entry_date.toISOString().slice(0, 10),
          kind: j.kind,
          memo: j.memo,
          counterparty: j.counterparty,
          account_code: l.account_code,
          account_name: chart.get(l.account_code) ?? l.account_code,
          debit: Number(l.debit),
          credit: Number(l.credit),
        })),
      ),
    );
  }
}
