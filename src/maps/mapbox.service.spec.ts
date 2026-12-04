import axios from 'axios';
import { ServiceUnavailableException } from '@nestjs/common';
import { MapboxService } from './mapbox.service';
import { haversineKm, mapsConfig } from './maps-config';

const KEYS = [
  'MAPS_ENABLED',
  'MAPS_PROVIDER',
  'MAPBOX_ACCESS_TOKEN',
  'MAPBOX_PUBLIC_TOKEN',
];
const saved: Record<string, string | undefined> = {};
const SECRET = 'sk.secret-token-value-1234567890';

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.MAPS_ENABLED = 'true';
  process.env.MAPS_PROVIDER = 'mapbox';
  process.env.MAPBOX_ACCESS_TOKEN = SECRET;
  process.env.MAPBOX_PUBLIC_TOKEN = 'pk.public-token';
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('maps config', () => {
  it('is off unless the flag, provider and token are all set', () => {
    expect(mapsConfig().enabled).toBe(true);
    expect(mapsConfig({ ...process.env, MAPS_ENABLED: 'false' }).enabled).toBe(
      false,
    );
    expect(
      mapsConfig({ ...process.env, MAPS_PROVIDER: 'google' }).enabled,
    ).toBe(false);
    expect(
      mapsConfig({ ...process.env, MAPBOX_ACCESS_TOKEN: '' }).enabled,
    ).toBe(false);
  });

  it('never hands a secret token to the app', () => {
    process.env.MAPBOX_PUBLIC_TOKEN = SECRET;
    const cfg = new MapboxService().publicConfig();
    expect(cfg.public_token).toBeNull();
    expect(JSON.stringify(cfg)).not.toContain('secret-token');
  });

  it('shares only the public token', () => {
    const cfg = new MapboxService().publicConfig();
    expect(cfg).toMatchObject({
      enabled: true,
      provider: 'mapbox',
      public_token: 'pk.public-token',
    });
    expect(cfg.tile_url).toContain('{accessToken}');
  });

  it('measures great-circle distance', () => {
    // Nairobi CBD to JKIA is about 15 km in a straight line.
    const km = haversineKm(
      { lat: -1.2864, lng: 36.8172 },
      { lat: -1.3192, lng: 36.9278 },
    );
    expect(km).toBeGreaterThan(12);
    expect(km).toBeLessThan(14);
  });
});

describe('MapboxService', () => {
  it('geocodes with the server token and maps features', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        features: [
          {
            geometry: { coordinates: [36.8172, -1.2864] },
            properties: {
              mapbox_id: 'x',
              name: 'Kenyatta Ave',
              full_address: 'Kenyatta Ave, Nairobi, Kenya',
            },
          },
          { geometry: { coordinates: [999, 999] }, properties: {} },
        ],
      },
    });
    const places = await new MapboxService().geocode('kenyatta avenue');
    expect(places).toEqual([
      {
        id: 'x',
        name: 'Kenyatta Ave',
        address: 'Kenyatta Ave, Nairobi, Kenya',
        lat: -1.2864,
        lng: 36.8172,
      },
    ]);
    const [url, opts] = get.mock.calls[0] as [string, any];
    expect(url).toBe('https://api.mapbox.com/search/geocode/v6/forward');
    expect(opts.params).toMatchObject({
      q: 'kenyatta avenue',
      country: 'ke',
      access_token: SECRET,
    });
  });

  it('reverse geocodes a point', async () => {
    jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        features: [
          {
            geometry: { coordinates: [36.8, -1.28] },
            properties: { name: 'Nairobi' },
          },
        ],
      },
    });
    await expect(
      new MapboxService().reverse({ lat: -1.28, lng: 36.8 }),
    ).resolves.toMatchObject({
      name: 'Nairobi',
    });
  });

  it('returns a driving route and caches repeat lookups', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        routes: [
          {
            distance: 15432,
            duration: 1520,
            geometry: {
              coordinates: [
                [36.8172, -1.2864],
                [36.9278, -1.3192],
              ],
            },
          },
        ],
      },
    });
    const svc = new MapboxService();
    const a = { lat: -1.2864, lng: 36.8172 };
    const b = { lat: -1.3192, lng: 36.9278 };
    const route = await svc.route(a, b);
    expect(route).toEqual({
      distance_km: 15.4,
      duration_minutes: 25,
      geometry: [
        [36.8172, -1.2864],
        [36.9278, -1.3192],
      ],
    });
    await svc.route(a, b);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe(
      'https://api.mapbox.com/directions/v5/mapbox/driving/36.8172,-1.2864;36.9278,-1.3192',
    );
  });

  it('fails closed without leaking the token', async () => {
    jest.spyOn(axios, 'get').mockRejectedValue(
      Object.assign(new Error(`Request failed for ?access_token=${SECRET}`), {
        isAxiosError: true,
        response: { status: 401 },
      }),
    );
    const svc = new MapboxService();
    const err = await svc.geocode('nairobi').catch((e: Error) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(
      JSON.stringify((err as ServiceUnavailableException).getResponse()),
    ).not.toContain(SECRET);
  });

  it('refuses every call when maps are off', async () => {
    process.env.MAPS_ENABLED = 'false';
    const get = jest.spyOn(axios, 'get');
    await expect(new MapboxService().geocode('nairobi')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(get).not.toHaveBeenCalled();
  });
});
