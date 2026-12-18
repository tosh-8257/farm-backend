import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Optional } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { money } from '../commerce/order-rules';
import { resolveEscrowWalletId } from '../commerce/escrow-pay.service';
import { EcosystemNotifyService } from '../notifications/ecosystem-notify.service';
import { listQuery } from '../commerce/list-query';
import { MapboxService, Route } from '../maps/mapbox.service';
import { LatLng, validLatLng } from '../maps/maps-config';

export interface CargoPoints {
  pickup?: Partial<LatLng> | null;
  delivery?: Partial<LatLng> | null;
}

const NEXT: Record<string, string[]> = {
  quoted: ['booked', 'cancelled'],
  booked: ['picked_up', 'delivered', 'cancelled', 'failed'],
  picked_up: ['in_transit', 'delivered', 'failed'],
  in_transit: ['delivered', 'failed'],
  delivered: [],
  failed: [],
  cancelled: [],
};

export function cargoTransition(from: string, to: string) {
  return (NEXT[from] ?? []).includes(to);
}

/**
 * Quotes come only from cargo_rates rows. When both map points are given and
 * Mapbox is on, the road distance and ETA come from a Mapbox route, and a
 * rate with per_km_farm adds a distance charge. Nothing is invented: without
 * a route, eta and distance stay null. A route with no active band is
 * unsupported.
 */
@Injectable()
export class CargoService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly notify?: EcosystemNotifyService,
    @Optional() private readonly maps?: MapboxService,
  ) {}

  /** Public list of active cargo zones and routes for senders. */
  async listZones() {
    const rates = await this.prisma.cargo_rates.findMany({
      where: { active: true },
      orderBy: [{ from_zone: 'asc' }, { to_zone: 'asc' }],
    });
    const zones = Array.from(
      new Set(rates.flatMap((r) => [r.from_zone, r.to_zone])),
    ).sort();
    return {
      data: {
        zones,
        routes: rates.map((r) => ({
          id: r.id,
          from_zone: r.from_zone,
          to_zone: r.to_zone,
          base_fee_farm:
            r.base_fee_farm == null ? null : Number(r.base_fee_farm),
          per_kg_farm: r.per_kg_farm == null ? null : Number(r.per_kg_farm),
          per_km_farm: r.per_km_farm == null ? null : Number(r.per_km_farm),
          price_farm: Number(r.price_farm),
        })),
      },
    };
  }

  /** Cancel a quoted or booked shipment owned by the caller before pickup. */
  async cancel(userId: string, id: string, reason?: string) {
    const shipment = await this.prisma.cargo_shipments.findFirst({
      where: { id, user_id: userId },
    });
    if (!shipment) throw new NotFoundException('Shipment not found');
    if (!cargoTransition(shipment.status, 'cancelled')) {
      throw new BadRequestException(
        'Shipment cannot be cancelled once it is ' + shipment.status,
      );
    }
    const note = reason?.trim().slice(0, 280) || 'Cancelled by sender';
    const updated = await this.prisma.cargo_shipments.update({
      where: { id: shipment.id },
      data: {
        status: 'cancelled',
        events: { create: { status: 'cancelled', note } },
      },
      include: { events: { orderBy: { created_at: 'asc' } } },
    });
    try {
      await this.prisma.delivery_jobs.updateMany({
        where: {
          shipment_id: shipment.id,
          status: { in: ['open', 'offered', 'assigned'] },
        },
        data: { status: 'cancelled' },
      });
    } catch {
      // Delivery job may not exist or already be closed.
    }
    await this.notify?.once(
      userId,
      'shipment:' + shipment.id + ':cancelled',
      'Shipment cancelled',
      'Your cargo shipment was cancelled.',
    );
    return { data: this.publicShipment(updated) };
  }

  /** Mapbox road route, or null when maps are off, points are missing or the call fails. */
  async routeFor(points?: CargoPoints) {
    if (!points || !validLatLng(points.pickup) || !validLatLng(points.delivery))
      return null;
    if (!this.maps?.enabled) return null;
    try {
      return await this.maps.route(points.pickup, points.delivery);
    } catch {
      return null;
    }
  }

  async quote(
    fromZone: string,
    toZone: string,
    weightKg: number,
    points?: CargoPoints,
    /** Route already fetched by the caller. Booking passes the quote's route so the price cannot drift. */
    presetRoute?: Route | null,
  ) {
    if (!(weightKg > 0))
      throw new BadRequestException('Weight must be positive');
    const from = fromZone.trim().toLowerCase();
    const to = toZone.trim().toLowerCase();
    const rates = await this.prisma.cargo_rates.findMany({
      where: { from_zone: from, to_zone: to, active: true },
    });
    const split = await this.split();
    const route =
      presetRoute !== undefined ? presetRoute : await this.routeFor(points);
    const mapsPart = {
      eta: route ? route.duration_minutes : null,
      eta_minutes: route ? route.duration_minutes : null,
      distance_km: route ? route.distance_km : null,
      maps_verified: Boolean(route),
    };
    const priced = rates.find(
      (row) => row.base_fee_farm != null || row.per_kg_farm != null,
    );
    if (priced) {
      const base = Number(priced.base_fee_farm ?? 0);
      const perKg = Number(priced.per_kg_farm ?? 0);
      const perKm = route ? Number(priced.per_km_farm ?? 0) : 0;
      const distanceCharge = route ? perKm * route.distance_km : 0;
      return {
        from_zone: priced.from_zone,
        to_zone: priced.to_zone,
        weight_kg: weightKg,
        price_farm: money(base + perKg * weightKg + distanceCharge),
        pricing:
          distanceCharge > 0
            ? ('base_plus_kg_plus_km' as const)
            : ('base_plus_kg' as const),
        ...mapsPart,
        farm_share_bps: split.farm,
        partner_share_bps: split.partner,
      };
    }
    const rate = rates.find(
      (row) => weightKg >= Number(row.min_kg) && weightKg <= Number(row.max_kg),
    );
    if (!rate)
      throw new BadRequestException(
        'This route is not offered. No live courier or map quote was requested.',
      );
    return {
      from_zone: rate.from_zone,
      to_zone: rate.to_zone,
      weight_kg: weightKg,
      price_farm: Number(rate.price_farm),
      pricing: 'legacy_band' as const,
      ...mapsPart,
      farm_share_bps: split.farm,
      partner_share_bps: split.partner,
    };
  }

  private async split() {
    const row = await this.prisma.cargo_revenue_settings?.findUnique({
      where: { id: 1 },
    });
    return {
      farm: row?.farm_share_bps ?? 2000,
      partner: row?.partner_share_bps ?? 8000,
    };
  }

  async book(
    userId: string,
    input: {
      idempotencyKey: string;
      fromZone: string;
      toZone: string;
      weightKg: number;
      transactionId: string;
      pickupAddress?: string;
      deliveryAddress?: string;
      orderId?: string;
      points?: CargoPoints;
      route?: Route | null;
    },
  ) {
    const existing = await this.prisma.cargo_shipments.findUnique({
      where: {
        user_id_idempotency_key: {
          user_id: userId,
          idempotency_key: input.idempotencyKey,
        },
      },
    });
    if (existing) return { replayed: true, shipment: existing };
    const quote = await this.quote(
      input.fromZone,
      input.toZone,
      input.weightKg,
      input.points,
      input.route,
    );
    const payment = await this.prisma.transactions.findUnique({
      where: { id: input.transactionId },
    });
    if (
      !payment ||
      payment.status !== 'completed' ||
      !payment.transaction_reference?.startsWith('escrow-')
    )
      throw new BadRequestException(
        'Cargo must be paid from your wallet into escrow',
      );
    const escrowId = await resolveEscrowWalletId(this.prisma);
    if (payment.receiver_wallet_id !== escrowId)
      throw new BadRequestException('Cargo payment did not reach escrow');
    const sender = payment.sender_wallet_id
      ? await this.prisma.wallets.findUnique({
          where: { id: payment.sender_wallet_id },
        })
      : null;
    if (!sender || sender.user_id !== userId)
      throw new BadRequestException('Cargo payment is not from the caller');
    if (Math.abs(Number(payment.amount) - quote.price_farm) > 0.01)
      throw new BadRequestException('Payment amount does not match the quote');
    const shipment = await this.prisma.cargo_shipments.create({
      data: {
        user_id: userId,
        idempotency_key: input.idempotencyKey,
        from_zone: quote.from_zone,
        to_zone: quote.to_zone,
        weight_kg: input.weightKg,
        price_farm: quote.price_farm,
        status: 'booked',
        payment_transaction_id: input.transactionId,
        order_id: input.orderId ?? null,
        pickup_address: this.address(input.pickupAddress),
        delivery_address: this.address(input.deliveryAddress),
        ...this.pointColumns(input.points),
        distance_km: quote.distance_km,
        eta_minutes: quote.eta_minutes,
        farm_share_bps: quote.farm_share_bps,
        partner_share_bps: quote.partner_share_bps,
        events: {
          create: [
            { status: 'quoted', note: 'Quote accepted' },
            { status: 'booked' },
          ],
        },
      },
    });
    await this.notify?.once(
      userId,
      `shipment:${shipment.id}:booked`,
      'Shipment update',
      'A shipment on your account was updated.',
    );
    return { replayed: false, shipment };
  }

  /**
   * Any signed-in personal, merchant, or business user lists only their own
   * shipments. There is no merchant-only gate on quote or book.
   */
  async listMine(
    userId: string,
    query: {
      page?: string;
      limit?: string;
      sort?: string;
      status?: string;
    } = {},
  ) {
    const list = listQuery(query);
    const rows = await this.prisma.cargo_shipments.findMany({
      where: {
        user_id: userId,
        ...(list.status ? { status: list.status } : {}),
      },
      orderBy: { created_at: list.order },
      skip: list.skip,
      take: list.limit,
    });
    return {
      data: rows.map((row) => this.publicShipment(row)),
      meta: { page: list.page, limit: list.limit, sort: list.order },
    };
  }

  async getMine(userId: string, id: string) {
    const row = await this.prisma.cargo_shipments.findFirst({
      where: { id, user_id: userId },
      include: { events: { orderBy: { created_at: 'asc' } } },
    });
    if (!row) throw new NotFoundException('Shipment not found');
    return { data: this.publicShipment(row) };
  }

  async receipt(userId: string, id: string) {
    const body = await this.getMine(userId, id);
    return {
      data: {
        shipment_id: body.data.id,
        price_farm: body.data.price_farm,
        from_zone: body.data.from_zone,
        to_zone: body.data.to_zone,
        weight_kg: body.data.weight_kg,
        pickup_address: body.data.pickup_address,
        delivery_address: body.data.delivery_address,
        payment_transaction_id: body.data.payment_transaction_id,
        status: body.data.status,
        eta: body.data.eta,
        distance_km: body.data.distance_km,
        maps_verified: body.data.maps_verified,
      },
    };
  }

  private pointColumns(points?: CargoPoints) {
    const p = validLatLng(points?.pickup) ? points.pickup : null;
    const d = validLatLng(points?.delivery) ? points.delivery : null;
    return {
      pickup_lat: p?.lat ?? null,
      pickup_lng: p?.lng ?? null,
      delivery_lat: d?.lat ?? null,
      delivery_lng: d?.lng ?? null,
    };
  }

  /**
   * Latest courier position for the owner's shipment. Positions exist only
   * while an assigned partner is online and sharing location.
   */
  async tracking(userId: string, id: string) {
    const shipment = await this.prisma.cargo_shipments.findFirst({
      where: { id, user_id: userId },
    });
    if (!shipment) throw new NotFoundException('Shipment not found');
    const job = await this.prisma.delivery_jobs.findUnique({
      where: { shipment_id: shipment.id },
    });
    const last = job
      ? await this.prisma.partner_locations.findFirst({
          where: { job_id: job.id },
          orderBy: { recorded_at: 'desc' },
        })
      : null;
    const pt = (lat: unknown, lng: unknown) =>
      lat == null || lng == null
        ? null
        : { lat: Number(lat), lng: Number(lng) };
    return {
      data: {
        shipment_id: shipment.id,
        status: shipment.status,
        job_status: job?.status ?? null,
        pickup: pt(shipment.pickup_lat, shipment.pickup_lng),
        delivery: pt(shipment.delivery_lat, shipment.delivery_lng),
        courier: last
          ? {
              lat: Number(last.lat),
              lng: Number(last.lng),
              recorded_at: last.recorded_at,
            }
          : null,
        distance_km:
          shipment.distance_km == null ? null : Number(shipment.distance_km),
        eta_minutes: shipment.eta_minutes ?? null,
      },
    };
  }

  private address(raw?: string) {
    if (raw == null || raw.trim() === '') return null;
    const value = raw.trim();
    if (value.length < 3 || value.length > 300)
      throw new BadRequestException(
        'Address must be between 3 and 300 characters',
      );
    return value;
  }

  private publicShipment(row: {
    id: string;
    from_zone: string;
    to_zone: string;
    weight_kg: unknown;
    price_farm: unknown;
    status: string;
    payment_transaction_id: string | null;
    pickup_address?: string | null;
    delivery_address?: string | null;
    pickup_lat?: unknown;
    pickup_lng?: unknown;
    delivery_lat?: unknown;
    delivery_lng?: unknown;
    distance_km?: unknown;
    eta_minutes?: number | null;
    events?: { status: string; note: string | null; created_at: Date }[];
  }) {
    const pt = (lat: unknown, lng: unknown) =>
      lat == null || lng == null
        ? null
        : { lat: Number(lat), lng: Number(lng) };
    return {
      id: row.id,
      from_zone: row.from_zone,
      to_zone: row.to_zone,
      weight_kg: Number(row.weight_kg),
      price_farm: Number(row.price_farm),
      status: row.status,
      payment_transaction_id: row.payment_transaction_id,
      pickup_address: row.pickup_address ?? null,
      delivery_address: row.delivery_address ?? null,
      pickup_point: pt(row.pickup_lat, row.pickup_lng),
      delivery_point: pt(row.delivery_lat, row.delivery_lng),
      distance_km: row.distance_km == null ? null : Number(row.distance_km),
      eta: row.eta_minutes ?? null,
      maps_verified: row.distance_km != null,
      timeline: (row.events ?? []).map((event) => ({
        status: event.status,
        note: event.note,
        created_at: event.created_at,
      })),
    };
  }
}
