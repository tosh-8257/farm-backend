export interface LatLng {
  lat: number;
  lng: number;
}

export function mapsConfig(env: NodeJS.ProcessEnv = process.env) {
  const provider = (env.MAPS_PROVIDER ?? '').trim().toLowerCase();
  const token = (env.MAPBOX_ACCESS_TOKEN ?? '').trim();
  const rawPublic = (env.MAPBOX_PUBLIC_TOKEN ?? '').trim();
  // Only a public (pk.) token may ever reach the app.
  const publicToken = rawPublic.startsWith('pk.') ? rawPublic : '';
  const flag = env.MAPS_ENABLED === 'true';
  return {
    flag,
    provider,
    token,
    publicToken,
    enabled: flag && provider === 'mapbox' && Boolean(token),
    country: (env.MAPBOX_COUNTRY ?? 'ke').trim().toLowerCase(),
    style: (env.MAPBOX_STYLE ?? 'mapbox/streets-v12').trim(),
    profile: (env.MAPBOX_PROFILE ?? 'driving').trim(),
  };
}

export function validLatLng(
  p: Partial<LatLng> | null | undefined,
): p is LatLng {
  return (
    !!p &&
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lng) <= 180
  );
}

/** Great-circle distance in km. Used to rank partners, not to price. */
export function haversineKm(a: LatLng, b: LatLng) {
  const R = 6371;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
