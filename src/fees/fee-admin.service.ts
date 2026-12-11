import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FeesService } from './fees.service';
import {
  VERSION_KINDS,
  canTransition,
  parseRules,
  revenueSplit,
  round2,
} from './fee-versions';

export interface RevenueFilter {
  from?: string;
  to?: string;
  service?: string;
  provider?: string;
  country?: string;
  currency?: string;
  /** day | week | month | year buckets for the summary. */
  period?: string;
}

interface RevenueRow {
  id: string;
  reference: string;
  created_at: Date;
  service: string;
  provider: string;
  country: string;
  currency: string;
  amount: Prisma.Decimal;
  fee: Prisma.Decimal;
  provider_cost: Prisma.Decimal;
  fee_version_id: string | null;
}

/** Fee engine v2 admin (versions, audit) and the Admin Revenue ledger. */
@Injectable()
export class FeeAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fees: FeesService,
  ) {}

  async listVersions() {
    const rows = await this.prisma.fee_config_versions.findMany({
      orderBy: { effective_from: 'desc' },
      take: 100,
    });
    const current = await this.fees.currentVersion();
    return { data: rows, current_version_id: current?.id ?? null };
  }

  async createVersion(
    actorId: string,
    body: {
      label?: string;
      kind?: string;
      effective_from?: string;
      effective_to?: string;
      rules?: unknown;
      note?: string;
    },
  ) {
    const label = (body.label ?? '').trim().slice(0, 120);
    if (!label) throw new BadRequestException('Enter a label.');
    const kind = body.kind ?? 'standard';
    if (!(VERSION_KINDS as readonly string[]).includes(kind))
      throw new BadRequestException('Kind must be standard or promo.');
    const from = new Date(body.effective_from ?? '');
    if (Number.isNaN(from.getTime()))
      throw new BadRequestException('Enter a valid start date.');
    const to = body.effective_to ? new Date(body.effective_to) : null;
    if (to && (Number.isNaN(to.getTime()) || to <= from))
      throw new BadRequestException('End date must be after the start date.');
    if (kind === 'promo' && !to)
      throw new BadRequestException('A promo window needs an end date.');
    let rules;
    try {
      rules = parseRules(body.rules);
    } catch (e) {
      throw new BadRequestException(
        e instanceof Error ? e.message : 'Invalid rules.',
      );
    }
    const v = await this.prisma.fee_config_versions.create({
      data: {
        label,
        kind,
        status: 'draft',
        effective_from: from,
        effective_to: to,
        rules: JSON.parse(JSON.stringify(rules)) as Prisma.InputJsonValue,
        note: body.note?.slice(0, 500) ?? null,
        created_by: actorId,
      },
    });
    await this.audit(v.id, 'create', actorId, null, v);
    return { data: v };
  }

  /** draft → approved | cancelled; approved → retired. Super admin only (enforced in controller). */
  async transition(actorId: string, id: string, to: string) {
    const v = await this.prisma.fee_config_versions.findUnique({
      where: { id },
    });
    if (!v) throw new NotFoundException('Fee version not found.');
    if (!canTransition(v.status, to))
      throw new BadRequestException(
        `Cannot move a ${v.status} version to ${to}.`,
      );
    const res = await this.prisma.fee_config_versions.updateMany({
      where: { id, status: v.status },
      data: {
        status: to,
        updated_at: new Date(),
        ...(to === 'approved'
          ? { approved_by: actorId, approved_at: new Date() }
          : {}),
      },
    });
    if (res.count !== 1)
      throw new BadRequestException('Version changed meanwhile. Reload.');
    const after = await this.prisma.fee_config_versions.findUnique({
      where: { id },
    });
    await this.audit(id, to, actorId, v, after);
    this.fees.invalidate();
    return { data: after };
  }

  async auditLog(id?: string) {
    return {
      data: await this.prisma.fee_config_audit.findMany({
        where: id ? { version_id: id } : {},
        orderBy: { created_at: 'desc' },
        take: 200,
      }),
    };
  }

  private async audit(
    versionId: string,
    action: string,
    actor: string,
    before: unknown,
    after: unknown,
  ) {
    await this.prisma.fee_config_audit.create({
      data: {
        version_id: versionId,
        action,
        actor_id: actor,
        before:
          before == null
            ? Prisma.JsonNull
            : (JSON.parse(JSON.stringify(before)) as Prisma.InputJsonValue),
        after:
          after == null
            ? Prisma.JsonNull
            : (JSON.parse(JSON.stringify(after)) as Prisma.InputJsonValue),
      },
    });
  }

  private range(f: RevenueFilter) {
    const to = f.to
      ? new Date(`${f.to.slice(0, 10)}T23:59:59.999Z`)
      : new Date();
    const from = f.from
      ? new Date(`${f.from.slice(0, 10)}T00:00:00Z`)
      : new Date(to.getTime() - 30 * 86400000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to)
      throw new BadRequestException('Invalid date range.');
    return { from, to };
  }

  private async rows(f: RevenueFilter, limit: number): Promise<RevenueRow[]> {
    const { from, to } = this.range(f);
    const clean = (v?: string) =>
      (v ?? '').trim().toLowerCase().slice(0, 40) || null;
    const service = clean(f.service);
    const provider = clean(f.provider);
    const country = clean(f.country);
    const currency = clean(f.currency);
    // Numeric-safe reads of optional metadata fields (never cast free text).
    return this.prisma.$queryRaw<RevenueRow[]>`
      SELECT * FROM (
        SELECT t.id, t.transaction_reference AS reference, t.created_at,
               t.transaction_type::text AS service,
               lower(COALESCE(t.payment_channel, t.metadata->>'provider', 'internal')) AS provider,
               lower(COALESCE(t.metadata->>'country', 'unknown')) AS country,
               lower(COALESCE(t.currency, 'FARM')) AS currency,
               t.amount, COALESCE(t.fee, 0) AS fee,
               CASE WHEN (t.metadata->>'provider_cost') ~ '^[0-9]+(\\.[0-9]+)?$'
                    THEN (t.metadata->>'provider_cost')::numeric
                    WHEN (t.metadata->>'provider_fee') ~ '^[0-9]+(\\.[0-9]+)?$'
                    THEN (t.metadata->>'provider_fee')::numeric
                    WHEN upper(COALESCE(t.metadata->>'provider_cost_currency', '')) = 'KES'
                     AND (t.metadata->>'provider_cost_fiat') ~ '^[0-9]+(\\.[0-9]+)?$'
                    THEN (t.metadata->>'provider_cost_fiat')::numeric
                    ELSE 0 END AS provider_cost,
               t.fee_version_id::text AS fee_version_id
          FROM transactions t
         WHERE t.status = 'completed'
           AND COALESCE(t.fee, 0) > 0
           AND t.created_at >= ${from} AND t.created_at <= ${to}
      ) r
      WHERE (${service}::text IS NULL OR r.service = ${service})
        AND (${provider}::text IS NULL OR r.provider = ${provider})
        AND (${country}::text IS NULL OR r.country = ${country})
        AND (${currency}::text IS NULL OR r.currency = ${currency})
      ORDER BY r.created_at DESC
      LIMIT ${limit}`;
  }

  private view(r: RevenueRow) {
    return {
      id: r.id,
      reference: r.reference,
      created_at: r.created_at,
      service: r.service,
      provider: r.provider,
      country: r.country,
      currency: r.currency,
      amount: Number(r.amount),
      fee_version_id: r.fee_version_id,
      ...revenueSplit(Number(r.fee), Number(r.provider_cost)),
    };
  }

  async summary(f: RevenueFilter) {
    const rows = (await this.rows(f, 50000)).map((r) => this.view(r));
    const total = { gross: 0, provider_cost: 0, net: 0, count: rows.length };
    const by = (k: 'service' | 'provider' | 'country' | 'currency') => {
      const m = new Map<
        string,
        { gross: number; provider_cost: number; net: number; count: number }
      >();
      for (const r of rows) {
        const cur = m.get(r[k]) ?? {
          gross: 0,
          provider_cost: 0,
          net: 0,
          count: 0,
        };
        cur.gross = round2(cur.gross + r.gross);
        cur.provider_cost = round2(cur.provider_cost + r.provider_cost);
        cur.net = round2(cur.net + r.net);
        cur.count += 1;
        m.set(r[k], cur);
      }
      return [...m.entries()]
        .map(([key, v]) => ({ key, ...v }))
        .sort((a, b) => b.gross - a.gross);
    };
    for (const r of rows) {
      total.gross = round2(total.gross + r.gross);
      total.provider_cost = round2(total.provider_cost + r.provider_cost);
      total.net = round2(total.net + r.net);
    }
    const { from, to } = this.range(f);
    const period = ['day', 'week', 'month', 'year'].includes(f.period ?? '')
      ? (f.period as string)
      : 'day';
    const bucket = (d: Date) => {
      const x = new Date(d);
      if (period === 'year') return `${x.getUTCFullYear()}`;
      if (period === 'month') return x.toISOString().slice(0, 7);
      if (period === 'week') {
        const day = (x.getUTCDay() + 6) % 7;
        x.setUTCDate(x.getUTCDate() - day);
      }
      return x.toISOString().slice(0, 10);
    };
    const periods = new Map<
      string,
      { gross: number; provider_cost: number; net: number; count: number }
    >();
    for (const r of rows) {
      const k = bucket(new Date(r.created_at));
      const cur = periods.get(k) ?? {
        gross: 0,
        provider_cost: 0,
        net: 0,
        count: 0,
      };
      cur.gross = round2(cur.gross + r.gross);
      cur.provider_cost = round2(cur.provider_cost + r.provider_cost);
      cur.net = round2(cur.net + r.net);
      cur.count += 1;
      periods.set(k, cur);
    }
    return {
      data: {
        period,
        by_period: [...periods.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, v]) => ({ key, ...v })),
        from: from.toISOString(),
        to: to.toISOString(),
        total,
        by_service: by('service'),
        by_provider: by('provider'),
        by_country: by('country'),
        by_currency: by('currency'),
        note: 'Gross = FΛЯM fee on completed transactions. Provider cost = recorded provider charge (metadata.provider_cost / provider_fee, or the Paystack webhook fee in KES at 1 FARM = 1 KES), 0 when not recorded yet.',
      },
    };
  }

  async ledger(f: RevenueFilter, limit = 200) {
    const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    return { data: (await this.rows(f, n)).map((r) => this.view(r)) };
  }

  async csv(f: RevenueFilter): Promise<string> {
    const rows = (await this.rows(f, 50000)).map((r) => this.view(r));
    const cell = (v: string | number | null) => {
      const s = v == null ? '' : String(v);
      const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
      return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const head =
      'date,reference,service,provider,country,currency,amount,gross_fee,provider_cost,net_revenue,fee_version_id';
    return [
      head,
      ...rows.map((r) =>
        [
          new Date(r.created_at).toISOString(),
          r.reference,
          r.service,
          r.provider,
          r.country,
          r.currency,
          r.amount,
          r.gross,
          r.provider_cost,
          r.net,
          r.fee_version_id,
        ]
          .map(cell)
          .join(','),
      ),
    ].join('\n');
  }
}
