import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { CommerceService } from './commerce.service';
import {
  docStatus,
  listingApprovalRequired,
  marginWarnings,
  settlementIssues,
} from './commerce-extras-rules';

const num = (v: unknown) => (v == null ? 0 : Number(v));
const page = (p?: string) => Math.max(1, Number(p) || 1);

/**
 * Commerce & Cargo extras: margin preview before import, listing approvals,
 * delivery jobs, fleet documents, store sync logs and settlement
 * reconciliation. Read-only or status-only: nothing here moves money and no
 * store tokens or secrets are ever selected.
 */
@Injectable()
export class CommerceExtrasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerce: CommerceService,
  ) {}

  async marginPreview(variantId: string, retail: number) {
    if (!(retail > 0))
      throw new BadRequestException('Enter a selling price above 0.');
    const v = await this.prisma.product_variants.findUnique({
      where: { id: variantId },
      include: { product: { select: { name: true, status: true } } },
    });
    if (!v || v.product.status !== 'active')
      throw new NotFoundException('Product is not available');
    const q = this.commerce.quote(retail, Number(v.wholesale_price));
    return {
      data: {
        product: v.product.name,
        sku: v.sku,
        available: v.stock - v.reserved,
        ...q,
        warnings: marginWarnings(
          retail,
          Number(v.wholesale_price),
          Number(q.estimated_net),
        ),
        needs_approval: listingApprovalRequired(),
      },
    };
  }

  async pendingListings(p?: string) {
    const take = 50;
    const rows = await this.prisma.store_listings.findMany({
      where: { status: 'pending_review' },
      orderBy: { created_at: 'asc' },
      take,
      skip: (page(p) - 1) * take,
      include: {
        variant: {
          select: {
            sku: true,
            wholesale_price: true,
            product: { select: { name: true } },
          },
        },
      },
    });
    return {
      approval_required: listingApprovalRequired(),
      data: rows.map((r) => ({
        id: r.id,
        merchant_id: r.merchant_id,
        product: r.variant.product.name,
        sku: r.variant.sku,
        retail_price: num(r.retail_price),
        wholesale_price: num(r.variant.wholesale_price),
        created_at: r.created_at,
      })),
    };
  }

  async reviewListing(
    actor: string,
    id: string,
    decision: string,
    note?: string,
  ) {
    const to = { approve: 'active', reject: 'rejected' }[decision];
    if (!to)
      throw new BadRequestException('Decision must be approve or reject.');
    const res = await this.prisma.store_listings.updateMany({
      where: { id, status: 'pending_review' },
      data: {
        status: to,
        reviewed_by: actor,
        reviewed_at: new Date(),
        review_note: note?.slice(0, 280) ?? null,
      },
    });
    if (res.count !== 1)
      throw new BadRequestException('Listing is not waiting for review.');
    return { data: { id, status: to } };
  }

  async deliveryJobs(status?: string, p?: string) {
    const take = 50;
    const where = status ? { status } : {};
    const [total, rows] = await Promise.all([
      this.prisma.delivery_jobs.count({ where }),
      this.prisma.delivery_jobs.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take,
        skip: (page(p) - 1) * take,
        include: {
          assignment: { select: { partner_id: true, created_at: true } },
          events: {
            orderBy: { created_at: 'desc' },
            take: 1,
            select: { status: true, created_at: true },
          },
        },
      }),
    ]);
    const ids = [
      ...new Set(
        rows
          .map((r) => r.assignment?.partner_id)
          .filter((x): x is string => !!x),
      ),
    ];
    const partners = ids.length
      ? await this.prisma.delivery_partner_profiles.findMany({
          where: { id: { in: ids } },
          select: { id: true, legal_name: true, kind: true },
        })
      : [];
    const pm = new Map(partners.map((x) => [x.id, x]));
    return {
      total,
      data: rows.map((r) => ({
        id: r.id,
        shipment_id: r.shipment_id,
        status: r.status,
        created_at: r.created_at,
        partner: r.assignment
          ? (pm.get(r.assignment.partner_id) ?? { id: r.assignment.partner_id })
          : null,
        assigned_at: r.assignment?.created_at ?? null,
        last_event: r.events[0] ?? null,
      })),
    };
  }

  async fleetDocuments(filter?: string, p?: string) {
    const take = 100;
    const now = new Date();
    const rows = await this.prisma.partner_documents.findMany({
      orderBy: { expires_at: 'asc' },
      take,
      skip: (page(p) - 1) * take,
      include: {
        partner: {
          select: { id: true, legal_name: true, kind: true, status: true },
        },
      },
    });
    const data = rows
      .map((d) => ({
        id: d.id,
        kind: d.kind,
        expires_at: d.expires_at,
        state: docStatus(d.expires_at, now),
        partner: d.partner,
      }))
      .filter((d) => !filter || d.state === filter);
    const counts = data.reduce<Record<string, number>>(
      (m, d) => ({ ...m, [d.state]: (m[d.state] ?? 0) + 1 }),
      {},
    );
    return { counts, data };
  }

  async syncJobs(status?: string, connectionId?: string, p?: string) {
    const take = 100;
    const rows = await this.prisma.external_store_sync_jobs.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(connectionId ? { connection_id: connectionId } : {}),
      },
      orderBy: { created_at: 'desc' },
      take,
      skip: (page(p) - 1) * take,
      // Explicit select: never tokens, secrets or OAuth nonces.
      select: {
        id: true,
        status: true,
        reason: true,
        created_at: true,
        connection: {
          select: {
            id: true,
            platform: true,
            shop_domain: true,
            status: true,
            last_error: true,
          },
        },
      },
    });
    return { data: rows };
  }

  async reconciliation(from?: string, to?: string) {
    const t = to ? new Date(`${to.slice(0, 10)}T23:59:59.999Z`) : new Date();
    const f = from
      ? new Date(`${from.slice(0, 10)}T00:00:00Z`)
      : new Date(t.getTime() - 30 * 86400000);
    if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || f > t)
      throw new BadRequestException('Invalid date range.');
    const sets = await this.prisma.commerce_settlements.findMany({
      where: { created_at: { gte: f, lte: t } },
      orderBy: { created_at: 'desc' },
      take: 2000,
    });
    const orders = await this.prisma.sales_orders.findMany({
      where: { id: { in: sets.map((s) => s.order_id) } },
      select: {
        id: true,
        retail_total: true,
        payment_transaction_id: true,
        status: true,
      },
    });
    const om = new Map(orders.map((o) => [o.id, o]));
    const txIds = orders
      .map((o) => o.payment_transaction_id)
      .filter((x): x is string => !!x);
    const txs = txIds.length
      ? await this.prisma.transactions.findMany({
          where: { id: { in: txIds } },
          select: { id: true, status: true, amount: true },
        })
      : [];
    const tm = new Map(txs.map((x) => [x.id, x]));
    const rows = sets.map((s) => {
      const o = om.get(s.order_id);
      const tx = o?.payment_transaction_id
        ? tm.get(o.payment_transaction_id)
        : undefined;
      const issues = settlementIssues({
        retail: num(s.retail),
        supplier_payable: num(s.supplier_payable),
        commission_farm: num(s.commission_farm),
        seller_net: num(s.seller_net),
        order_retail_total: o ? num(o.retail_total) : null,
        payment_status: tx ? String(tx.status) : null,
        payment_amount: tx ? num(tx.amount) : null,
      });
      return {
        settlement_id: s.id,
        order_id: s.order_id,
        created_at: s.created_at,
        retail: num(s.retail),
        supplier_payable: num(s.supplier_payable),
        commission_farm: num(s.commission_farm),
        seller_net: num(s.seller_net),
        order_status: o?.status ?? null,
        payment_status: tx ? String(tx.status) : null,
        matched: issues.length === 0,
        issues,
      };
    });
    const sum = (
      k: 'retail' | 'supplier_payable' | 'commission_farm' | 'seller_net',
    ) => Math.round(rows.reduce((a, r) => a + r[k], 0) * 100) / 100;
    return {
      data: {
        from: f.toISOString(),
        to: t.toISOString(),
        count: rows.length,
        matched: rows.filter((r) => r.matched).length,
        unmatched: rows.filter((r) => !r.matched).length,
        totals: {
          retail: sum('retail'),
          supplier_payable: sum('supplier_payable'),
          commission_farm: sum('commission_farm'),
          seller_net: sum('seller_net'),
        },
        rows,
      },
    };
  }
}
