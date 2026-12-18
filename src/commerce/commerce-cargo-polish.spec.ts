import { BadRequestException } from '@nestjs/common';
import { CargoService } from '../cargo/cargo.service';
import { CommerceService } from './commerce.service';

describe('Commerce & Cargo polish', () => {
  describe('CargoService.listZones & cancel', () => {
    it('returns sorted distinct zones and active routes', async () => {
      const prisma: any = {
        cargo_rates: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'r1',
              from_zone: 'nairobi',
              to_zone: 'mombasa',
              base_fee_farm: 150,
              per_kg_farm: 20,
              per_km_farm: 2,
              price_farm: 250,
            },
            {
              id: 'r2',
              from_zone: 'kisumu',
              to_zone: 'nairobi',
              base_fee_farm: 120,
              per_kg_farm: 15,
              per_km_farm: null,
              price_farm: 200,
            },
          ]),
        },
      };
      const svc = new CargoService(prisma);
      const res = await svc.listZones();
      expect(res.data.zones).toEqual(['kisumu', 'mombasa', 'nairobi']);
      expect(res.data.routes).toHaveLength(2);
      expect(res.data.routes[0].per_km_farm).toBe(2);
    });

    it('cancels a booked shipment and any open delivery job', async () => {
      const prisma: any = {
        cargo_shipments: {
          findFirst: jest.fn().mockResolvedValue({
            id: 's1',
            user_id: 'u1',
            status: 'booked',
          }),
          update: jest.fn().mockResolvedValue({
            id: 's1',
            from_zone: 'nairobi',
            to_zone: 'mombasa',
            weight_kg: 5,
            price_farm: 250,
            status: 'cancelled',
            payment_transaction_id: 'tx1',
            events: [
              {
                status: 'cancelled',
                note: 'Changed plans',
                created_at: new Date(),
              },
            ],
          }),
        },
        delivery_jobs: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const notify: any = { once: jest.fn().mockResolvedValue(undefined) };
      const svc = new CargoService(prisma, notify);
      const res = await svc.cancel('u1', 's1', 'Changed plans');
      expect(res.data.status).toBe('cancelled');
      expect(prisma.delivery_jobs.updateMany).toHaveBeenCalledWith({
        where: {
          shipment_id: 's1',
          status: { in: ['open', 'offered', 'assigned'] },
        },
        data: { status: 'cancelled' },
      });
      expect(notify.once).toHaveBeenCalled();
    });

    it('rejects cancelling a shipment that is already in transit', async () => {
      const prisma: any = {
        cargo_shipments: {
          findFirst: jest.fn().mockResolvedValue({
            id: 's2',
            user_id: 'u1',
            status: 'in_transit',
          }),
        },
      };
      const svc = new CargoService(prisma);
      await expect(svc.cancel('u1', 's2')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('CommerceService.listOwnListings', () => {
    it('lists imported dropship listings for an approved merchant', async () => {
      const prisma: any = {
        merchants: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: 'm1', status: 'approved' }),
        },
        store_listings: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'l1',
              variant_id: 'v1',
              retail_price: 550,
              status: 'active',
              review_note: null,
              created_at: new Date('2026-12-18T00:00:00Z'),
              variant: {
                sku: 'SKU-1',
                wholesale_price: 400,
                stock: 12,
                product: {
                  id: 'p1',
                  name: 'Solar Pump',
                  category: 'Irrigation',
                },
              },
            },
          ]),
          count: jest.fn().mockResolvedValue(1),
        },
      };
      const svc = new CommerceService(prisma, {} as any);
      const res = await svc.listOwnListings('u1', { page: '1', limit: '20' });
      expect(res.data).toHaveLength(1);
      expect(res.data[0]).toMatchObject({
        id: 'l1',
        product_name: 'Solar Pump',
        wholesale_price: 400,
        retail_price: 550,
        status: 'active',
      });
      expect(res.meta).toEqual({ page: 1, limit: 20, total: 1 });
    });
  });
});
