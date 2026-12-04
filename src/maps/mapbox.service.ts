import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import axios, { isAxiosError } from 'axios';
import { LatLng, mapsConfig, validLatLng } from './maps-config';

export interface Place {
  id: string | null;
  name: string;
  address: string;
  lat: number;
  lng: number;
}

export interface Route {
  distance_km: number;
  duration_minutes: number;
  /** GeoJSON order: [lng, lat]. */
  geometry: [number, number][];
}

interface MapboxFeature {
  geometry?: { coordinates?: unknown };
  properties?: {
    mapbox_id?: unknown;
    name?: unknown;
    name_preferred?: unknown;
    full_address?: unknown;
    place_formatted?: unknown;
  };
}

interface GeocodeResponse {
  features?: MapboxFeature[];
}

interface DirectionsResponse {
  routes?: {
    distance?: unknown;
    duration?: unknown;
    geometry?: { coordinates?: unknown };
  }[];
}

const text = (v: unknown) =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';

const BASE = 'https://api.mapbox.com';
const TTL_MS = 10 * 60 * 1000;
const MAX_CACHE = 500;

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * Server-side Mapbox calls. The secret token is only ever placed in the
 * outgoing query string and is never logged or returned.
 */
@Injectable()
export class MapboxService {
  private readonly logger = new Logger(MapboxService.name);
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  get enabled() {
    return mapsConfig().enabled;
  }

  publicConfig() {
    const cfg = mapsConfig();
    return {
      enabled: cfg.enabled && Boolean(cfg.publicToken),
      provider: cfg.enabled ? 'mapbox' : null,
      public_token: cfg.enabled ? cfg.publicToken || null : null,
      style: cfg.style,
      tile_url: cfg.enabled
        ? `${BASE}/styles/v1/${cfg.style}/tiles/256/{z}/{x}/{y}@2x?access_token={accessToken}`
        : null,
      country: cfg.country,
      attribution: '© Mapbox © OpenStreetMap',
    };
  }

  private requireEnabled() {
    const cfg = mapsConfig();
    if (!cfg.enabled)
      throw new ServiceUnavailableException('Maps are switched off.');
    return cfg;
  }

  private async get<T>(
    key: string,
    url: string,
    params: Record<string, string | number>,
  ) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
    const cfg = this.requireEnabled();
    try {
      const res = await axios.get<T>(url, {
        params: { ...params, access_token: cfg.token },
        timeout: 8000,
        maxRedirects: 0,
      });
      if (this.cache.size >= MAX_CACHE) {
        const oldest: string | undefined = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, { at: Date.now(), value: res.data });
      return res.data;
    } catch (e) {
      const status = isAxiosError(e)
        ? (e.response?.status ?? 'network')
        : 'error';
      this.logger.warn(`Mapbox request failed (${status})`);
      throw new ServiceUnavailableException('Maps are unavailable right now.');
    }
  }

  private toPlace(feature: MapboxFeature | undefined): Place | null {
    const coords = feature?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) return null;
    const lng = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!validLatLng({ lat, lng })) return null;
    const p = feature?.properties ?? {};
    const name = (text(p.name) || text(p.name_preferred)).slice(0, 200);
    const address = (
      text(p.full_address) ||
      text(p.place_formatted) ||
      name
    ).slice(0, 300);
    return {
      id: typeof p.mapbox_id === 'string' ? p.mapbox_id : null,
      name: name || address,
      address: address || name,
      lat: round(lat, 6),
      lng: round(lng, 6),
    };
  }

  async geocode(query: string, near?: LatLng): Promise<Place[]> {
    const cfg = this.requireEnabled();
    const q = query.trim().slice(0, 200);
    if (q.length < 2) return [];
    const params: Record<string, string | number> = {
      q,
      limit: 5,
      language: 'en',
      ...(cfg.country ? { country: cfg.country } : {}),
      ...(validLatLng(near)
        ? { proximity: `${round(near.lng, 3)},${round(near.lat, 3)}` }
        : {}),
    };
    const data = await this.get<GeocodeResponse>(
      `geo:${JSON.stringify(params)}`,
      `${BASE}/search/geocode/v6/forward`,
      params,
    );
    return (data?.features ?? [])
      .map((f) => this.toPlace(f))
      .filter((p): p is Place => p != null);
  }

  async reverse(point: LatLng): Promise<Place | null> {
    this.requireEnabled();
    if (!validLatLng(point)) return null;
    const params = {
      longitude: round(point.lng, 5),
      latitude: round(point.lat, 5),
      limit: 1,
      language: 'en',
    };
    const data = await this.get<GeocodeResponse>(
      `rev:${params.latitude},${params.longitude}`,
      `${BASE}/search/geocode/v6/reverse`,
      params,
    );
    return this.toPlace(data?.features?.[0]);
  }

  /** Driving route. Coordinates are rounded so repeat calls hit the cache. */
  async route(from: LatLng, to: LatLng): Promise<Route> {
    const cfg = this.requireEnabled();
    if (!validLatLng(from) || !validLatLng(to))
      throw new ServiceUnavailableException(
        'Pickup and delivery points are not valid.',
      );
    const a = `${round(from.lng, 5)},${round(from.lat, 5)}`;
    const b = `${round(to.lng, 5)},${round(to.lat, 5)}`;
    const profile = /^[a-z-]+$/.test(cfg.profile) ? cfg.profile : 'driving';
    const data = await this.get<DirectionsResponse>(
      `route:${profile}:${a};${b}`,
      `${BASE}/directions/v5/mapbox/${profile}/${a};${b}`,
      { geometries: 'geojson', overview: 'simplified', alternatives: 'false' },
    );
    const best = data?.routes?.[0];
    if (!best || !Number.isFinite(Number(best.distance)))
      throw new ServiceUnavailableException(
        'No road route was found between those points.',
      );
    const raw = best.geometry?.coordinates;
    const coords: unknown[] = Array.isArray(raw) ? raw : [];
    return {
      distance_km: round(Number(best.distance) / 1000, 1),
      duration_minutes: Math.max(
        1,
        Math.round(Number(best.duration ?? 0) / 60),
      ),
      geometry: coords
        .filter((c): c is [number, number] => Array.isArray(c) && c.length >= 2)
        .map(
          (c) =>
            [round(Number(c[0]), 5), round(Number(c[1]), 5)] as [
              number,
              number,
            ],
        )
        .slice(0, 2000),
    };
  }
}
