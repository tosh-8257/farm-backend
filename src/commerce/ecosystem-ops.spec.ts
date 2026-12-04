import { ForbiddenException } from '@nestjs/common';
import { EcosystemOpsService } from './ecosystem-ops.service';

describe('partner location privacy', () => {
  it('refuses a location when the partner is not on an active job', async () => {
    const prisma: any = {
      delivery_partner_profiles: {
        findUnique: jest.fn().mockResolvedValue({ id: 'p', online: true }),
      },
      delivery_jobs: { findFirst: jest.fn().mockResolvedValue(null) },
      partner_locations: { create: jest.fn() },
    };
    const svc = new EcosystemOpsService(prisma);
    await expect(svc.locate('u', 1, 2)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.partner_locations.create).not.toHaveBeenCalled();
  });
});

describe('auto dispatch', () => {
  it('assigns an online partner whose vehicle can carry the weight', async () => {
    const prisma: any = {
      cargo_shipments: {
        findUnique: jest.fn().mockResolvedValue({ id: 's', weight_kg: 10 }),
      },
      delivery_jobs: {
        findUnique: jest.fn().mockResolvedValue({ id: 'j', status: 'open' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      delivery_partner_profiles: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'small',
            document_expires_at: null,
            vehicles: [{ capacity_kg: 2 }],
          },
          {
            id: 'fit',
            document_expires_at: null,
            vehicles: [{ capacity_kg: 20 }],
          },
        ]),
      },
      delivery_assignments: {
        create: jest.fn().mockResolvedValue({ id: 'a' }),
      },
    };
    const out = await new EcosystemOpsService(prisma).autoDispatch('s');
    expect(out.data.partner_id).toBe('fit');
    expect(out.data.maps).toBe(false);
  });
});

describe('auto dispatch by distance', () => {
  it('picks the nearest capable partner to the pickup point', async () => {
    const prisma: any = {
      cargo_shipments: {
        findUnique: jest.fn().mockResolvedValue({
          id: 's',
          weight_kg: 5,
          pickup_lat: -1.2864,
          pickup_lng: 36.8172,
        }),
      },
      delivery_jobs: {
        findUnique: jest.fn().mockResolvedValue({ id: 'j', status: 'open' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      delivery_partner_profiles: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'far',
            document_expires_at: null,
            vehicles: [{ capacity_kg: 20 }],
          },
          {
            id: 'unknown',
            document_expires_at: null,
            vehicles: [{ capacity_kg: 20 }],
          },
          {
            id: 'near',
            document_expires_at: null,
            vehicles: [{ capacity_kg: 20 }],
          },
        ]),
      },
      partner_locations: {
        findMany: jest.fn().mockResolvedValue([
          { partner_id: 'far', lat: -0.0917, lng: 34.768 },
          { partner_id: 'near', lat: -1.29, lng: 36.82 },
        ]),
      },
      delivery_assignments: {
        create: jest
          .fn()
          .mockImplementation(({ data }) => ({ id: 'a', ...data })),
      },
    };
    const res = await new EcosystemOpsService(prisma).autoDispatch('s');
    expect(res.data).toMatchObject({ partner_id: 'near', maps: true });
    expect(res.data.distance_km).toBeLessThan(2);
  });
});
