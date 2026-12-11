import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtGuard } from '../common/guards/jwt.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { UserRole } from '../common/enums';
import { PrismaService } from '../database/prisma.service';
import {
  AdminCommerceSection,
  parsePage,
  parseSection,
  parseStatus,
  statusCounts,
} from './admin-commerce-monitor';

type Groups = { status: string | null; _count: { _all: number } }[];

/**
 * Read-only admin lists for Commerce and Cargo (suppliers, delivery partners,
 * vehicles, shipments, orders, listings, settlements, store connections).
 * Decisions keep using the existing audited endpoints. Never returns store
 * tokens, secrets, OAuth nonces or exact coordinates.
 */
@ApiTags('Admin - Commerce monitor')
@ApiBearerAuth('JWT')
@UseGuards(JwtGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller({ path: 'admin/commerce', version: '1' })
export class AdminCommerceMonitorController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('overview')
  async overview(
    @Query('section') sectionRaw?: string,
    @Query('status') statusRaw?: string,
    @Query('page') pageRaw?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const section = parseSection(sectionRaw);
    const status = parseStatus(statusRaw);
    const { page, limit, skip } = parsePage(pageRaw, limitRaw);
    const [summary, list] = await Promise.all([
      this.summary(),
      this.list(section, status, skip, limit),
    ]);
    return {
      data: {
        section,
        status: status ?? null,
        page,
        limit,
        total: list.total,
        rows: list.rows,
        summary,
      },
    };
  }

  private async summary() {
    const p = this.prisma;
    const by = (m: any): Promise<Groups> =>
      m.groupBy({ by: ['status'], _count: { _all: true } });
    const [
      suppliers,
      partners,
      shipments,
      orders,
      listings,
      settlements,
      stores,
      vehicles,
    ] = await Promise.all([
      by(p.supplier_profiles),
      by(p.delivery_partner_profiles),
      by(p.cargo_shipments),
      by(p.sales_orders),
      by(p.store_listings),
      by(p.commerce_settlements),
      by(p.external_store_connections),
      p.partner_vehicles.count(),
    ]);
    return {
      suppliers: statusCounts(suppliers),
      partners: statusCounts(partners),
      vehicles: { total: vehicles },
      shipments: statusCounts(shipments),
      orders: statusCounts(orders),
      listings: statusCounts(listings),
      settlements: statusCounts(settlements),
      stores: statusCounts(stores),
    };
  }

  private async list(
    section: AdminCommerceSection,
    status: string | undefined,
    skip: number,
    take: number,
  ): Promise<{ total: number; rows: Record<string, unknown>[] }> {
    const p = this.prisma;
    const where = status ? { status } : {};
    const num = (v: unknown) => (v == null ? null : Number(v));
    switch (section) {
      case 'suppliers': {
        const [total, rows] = await Promise.all([
          p.supplier_profiles.count({ where }),
          p.supplier_profiles.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              user_id: true,
              business_id: true,
              kind: true,
              legal_name: true,
              region: true,
              status: true,
              review_notes: true,
              created_at: true,
              updated_at: true,
            },
          }),
        ]);
        return { total, rows };
      }
      case 'partners': {
        const [total, rows] = await Promise.all([
          p.delivery_partner_profiles.count({ where }),
          p.delivery_partner_profiles.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              user_id: true,
              kind: true,
              legal_name: true,
              status: true,
              service_area: true,
              online: true,
              document_expires_at: true,
              created_at: true,
            },
          }),
        ]);
        return { total, rows };
      }
      case 'vehicles': {
        const [total, rows] = await Promise.all([
          p.partner_vehicles.count(),
          p.partner_vehicles.findMany({
            skip,
            take,
            orderBy: { id: 'desc' },
            select: {
              id: true,
              partner_id: true,
              category: true,
              make_model: true,
              registration: true,
              capacity_kg: true,
            },
          }),
        ]);
        return {
          total,
          rows: rows.map((r) => ({ ...r, capacity_kg: num(r.capacity_kg) })),
        };
      }
      case 'shipments': {
        const [total, rows] = await Promise.all([
          p.cargo_shipments.count({ where }),
          p.cargo_shipments.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              user_id: true,
              from_zone: true,
              to_zone: true,
              weight_kg: true,
              price_farm: true,
              status: true,
              order_id: true,
              distance_km: true,
              created_at: true,
            },
          }),
        ]);
        return {
          total,
          rows: rows.map((r) => ({
            ...r,
            weight_kg: num(r.weight_kg),
            price_farm: num(r.price_farm),
            distance_km: num(r.distance_km),
          })),
        };
      }
      case 'orders': {
        const [total, rows] = await Promise.all([
          p.sales_orders.count({ where }),
          p.sales_orders.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              merchant_id: true,
              status: true,
              retail_total: true,
              supplier_total: true,
              commission_farm: true,
              payment_transaction_id: true,
              created_at: true,
            },
          }),
        ]);
        return {
          total,
          rows: rows.map((r) => ({
            ...r,
            retail_total: num(r.retail_total),
            supplier_total: num(r.supplier_total),
            commission_farm: num(r.commission_farm),
          })),
        };
      }
      case 'listings': {
        const [total, rows] = await Promise.all([
          p.store_listings.count({ where }),
          p.store_listings.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              merchant_id: true,
              variant_id: true,
              retail_price: true,
              status: true,
              created_at: true,
            },
          }),
        ]);
        return {
          total,
          rows: rows.map((r) => ({ ...r, retail_price: num(r.retail_price) })),
        };
      }
      case 'settlements': {
        const [total, rows] = await Promise.all([
          p.commerce_settlements.count({ where }),
          p.commerce_settlements.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            select: {
              id: true,
              order_id: true,
              retail: true,
              supplier_payable: true,
              commission_farm: true,
              seller_net: true,
              status: true,
              created_at: true,
            },
          }),
        ]);
        return {
          total,
          rows: rows.map((r) => ({
            ...r,
            retail: num(r.retail),
            supplier_payable: num(r.supplier_payable),
            commission_farm: num(r.commission_farm),
            seller_net: num(r.seller_net),
          })),
        };
      }
      case 'stores': {
        const [total, rows] = await Promise.all([
          p.external_store_connections.count({ where }),
          p.external_store_connections.findMany({
            where,
            skip,
            take,
            orderBy: { created_at: 'desc' },
            // Explicit select: encrypted tokens and OAuth nonces never leave the server.
            select: {
              id: true,
              business_id: true,
              platform: true,
              shop_domain: true,
              status: true,
              currency: true,
              last_synced_at: true,
              last_error: true,
              uninstalled_at: true,
              created_at: true,
            },
          }),
        ]);
        return { total, rows };
      }
    }
  }
}
