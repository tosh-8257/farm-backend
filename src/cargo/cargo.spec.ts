import { BadRequestException } from '@nestjs/common';
import { CargoService, cargoTransition } from './cargo.service';

describe('cargo', () => {
  it('allows only the defined shipment steps', () => {
    expect(cargoTransition('quoted', 'booked')).toBe(true);
    expect(cargoTransition('quoted', 'delivered')).toBe(false);
  });

  it('refuses a route that has no configured rate and does not invent an ETA', async () => {
    const prisma: any = {
      cargo_rates: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new CargoService(prisma);
    await expect(svc.quote('nairobi', 'mombasa', 2)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('prices from a stored band', async () => {
    const prisma: any = {
      cargo_rates: {
        findMany: jest.fn().mockResolvedValue([
          {
            from_zone: 'nairobi',
            to_zone: 'mombasa',
            min_kg: 0,
            max_kg: 5,
            price_farm: 250,
          },
        ]),
      },
    };
    const quote = await new CargoService(prisma).quote('Nairobi', 'Mombasa', 2);
    expect(quote).toMatchObject({
      price_farm: 250,
      eta: null,
      maps_verified: false,
      farm_share_bps: 2000,
      partner_share_bps: 8000,
    });
  });

  it('prices a zone as base fee plus weight times the per-kg rate', async () => {
    const prisma: any = {
      cargo_rates: {
        findMany: jest.fn().mockResolvedValue([
          {
            from_zone: 'nairobi',
            to_zone: 'mombasa',
            base_fee_farm: 100,
            per_kg_farm: 20,
          },
        ]),
      },
      cargo_revenue_settings: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ farm_share_bps: 2000, partner_share_bps: 8000 }),
      },
    };
    const quote = await new CargoService(prisma).quote('nairobi', 'mombasa', 3);
    expect(quote).toMatchObject({
      price_farm: 160,
      pricing: 'base_plus_kg',
      eta: null,
      maps_verified: false,
    });
  });

  it('will not book against a pending payment', async () => {
    const prisma: any = {
      cargo_shipments: { findUnique: jest.fn().mockResolvedValue(null) },
      cargo_rates: {
        findMany: jest.fn().mockResolvedValue([
          {
            from_zone: 'a',
            to_zone: 'b',
            min_kg: 0,
            max_kg: 10,
            price_farm: 100,
          },
        ]),
      },
      transactions: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 't', status: 'pending', amount: 100 }),
      },
    };
    await expect(
      new CargoService(prisma).book('u', {
        idempotencyKey: 'key-123456',
        fromZone: 'a',
        toZone: 'b',
        weightKg: 1,
        transactionId: 't',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns a timeline without an ETA and only the caller shipments', async () => {
    const prisma: any = {
      cargo_shipments: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 's',
            from_zone: 'a',
            to_zone: 'b',
            weight_kg: 1,
            price_farm: 10,
            status: 'booked',
            payment_transaction_id: 't',
            pickup_address: '1 Market',
            delivery_address: '2 Port',
          },
        ]),
        findFirst: jest.fn().mockResolvedValue({
          id: 's',
          from_zone: 'a',
          to_zone: 'b',
          weight_kg: 1,
          price_farm: 10,
          status: 'booked',
          payment_transaction_id: 't',
          pickup_address: '1 Market',
          delivery_address: '2 Port',
          events: [
            {
              status: 'booked',
              note: null,
              created_at: new Date('2026-01-01'),
            },
          ],
        }),
      },
    };
    const svc = new CargoService(prisma);
    const list = await svc.listMine('user-1');
    expect(list.data[0]).toMatchObject({ eta: null, maps_verified: false });
    expect(prisma.cargo_shipments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: 'user-1' } }),
    );
    const detail = await svc.getMine('user-1', 's');
    expect(detail.data.timeline).toHaveLength(1);
    expect(detail.data.eta).toBeNull();
    const receipt = await svc.receipt('user-1', 's');
    expect(receipt.data.eta).toBeNull();
    expect(receipt.data.maps_verified).toBe(false);
  });
});

describe('cargo with Mapbox routes', () => {
  const rates = () => ({
    cargo_rates: {
      findMany: jest.fn().mockResolvedValue([
        {
          from_zone: 'nairobi',
          to_zone: 'nairobi',
          base_fee_farm: 100,
          per_kg_farm: 10,
          per_km_farm: 20,
        },
      ]),
    },
  });
  const points = {
    pickup: { lat: -1.2864, lng: 36.8172 },
    delivery: { lat: -1.3192, lng: 36.9278 },
  };
  const maps = (route: unknown) =>
    ({ enabled: true, route: jest.fn().mockResolvedValue(route) }) as any;

  it('adds the distance charge and a real ETA when a route exists', async () => {
    const m = maps({ distance_km: 15.4, duration_minutes: 25, geometry: [] });
    const svc = new CargoService(rates() as any, undefined, m);
    const quote = await svc.quote('Nairobi', 'Nairobi', 2, points);
    expect(quote).toMatchObject({
      price_farm: 100 + 2 * 10 + 15.4 * 20,
      pricing: 'base_plus_kg_plus_km',
      distance_km: 15.4,
      eta: 25,
      maps_verified: true,
    });
  });

  it('keeps the old price and no ETA when points are missing', async () => {
    const m = maps({ distance_km: 15.4, duration_minutes: 25, geometry: [] });
    const svc = new CargoService(rates() as any, undefined, m);
    const quote = await svc.quote('Nairobi', 'Nairobi', 2);
    expect(quote).toMatchObject({
      price_farm: 120,
      eta: null,
      maps_verified: false,
    });
    expect(m.route).not.toHaveBeenCalled();
  });

  it('falls back to the zone price when Mapbox fails', async () => {
    const m = {
      enabled: true,
      route: jest.fn().mockRejectedValue(new Error('down')),
    } as any;
    const svc = new CargoService(rates() as any, undefined, m);
    const quote = await svc.quote('Nairobi', 'Nairobi', 2, points);
    expect(quote).toMatchObject({
      price_farm: 120,
      distance_km: null,
      maps_verified: false,
    });
  });

  it('uses the route passed in, so a booking cannot drift from its charge', async () => {
    const m = maps({ distance_km: 99, duration_minutes: 99, geometry: [] });
    const svc = new CargoService(rates() as any, undefined, m);
    const preset = { distance_km: 10, duration_minutes: 20, geometry: [] };
    const quote = await svc.quote('Nairobi', 'Nairobi', 2, points, preset);
    expect(quote.price_farm).toBe(100 + 20 + 200);
    expect(m.route).not.toHaveBeenCalled();
    const none = await svc.quote('Nairobi', 'Nairobi', 2, points, null);
    expect(none.price_farm).toBe(120);
  });

  it('shows the owner the latest courier position only', async () => {
    const prisma: any = {
      cargo_shipments: {
        findFirst: jest.fn().mockResolvedValue({
          id: 's',
          status: 'in_transit',
          pickup_lat: -1.28,
          pickup_lng: 36.81,
          delivery_lat: -1.31,
          delivery_lng: 36.92,
          distance_km: 15.4,
          eta_minutes: 25,
        }),
      },
      delivery_jobs: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 'j', status: 'assigned' }),
      },
      partner_locations: {
        findFirst: jest.fn().mockResolvedValue({
          lat: -1.3,
          lng: 36.85,
          recorded_at: new Date(0),
        }),
      },
    };
    const res = await new CargoService(prisma).tracking('u', 's');
    expect(prisma.cargo_shipments.findFirst).toHaveBeenCalledWith({
      where: { id: 's', user_id: 'u' },
    });
    expect(res.data).toMatchObject({
      courier: { lat: -1.3, lng: 36.85 },
      pickup: { lat: -1.28, lng: 36.81 },
      eta_minutes: 25,
    });
  });
});
