export interface IntegrationView {
  provider: string;
  enabled: boolean;
  /** True only after a live credential check. This phase never sets it. */
  verified: false;
  /** True when the server has the keys this provider needs. Values are never shown. */
  configured: boolean;
  note: string;
}

/**
 * Feature flags and key presence only. No network calls, and no key value is
 * ever returned. `verified` stays false because nothing here calls a provider.
 */
export function integrationConfig(
  env: Record<string, string | undefined> = process.env,
): IntegrationView[] {
  const flag = (name: string) => env[name] === 'true';
  const has = (...names: string[]) =>
    names.every((n) => Boolean((env[n] ?? '').trim()));
  const missing = (...names: string[]) =>
    names.filter((n) => !(env[n] ?? '').trim());
  const shopifyMissing = missing(
    'SHOPIFY_API_KEY',
    'SHOPIFY_API_SECRET',
    'SHOPIFY_APP_URL',
  );
  const wooBase =
    has('SHOPIFY_APP_URL') ||
    has('PUBLIC_API_URL') ||
    has('RENDER_EXTERNAL_URL');
  const mapsProvider = (env.MAPS_PROVIDER ?? '').trim().toLowerCase();
  const mapsReady = mapsProvider === 'mapbox' && has('MAPBOX_ACCESS_TOKEN');
  return [
    {
      provider: 'shopify',
      enabled: flag('SHOPIFY_ENABLED'),
      verified: false,
      configured: shopifyMissing.length === 0,
      note: shopifyMissing.length
        ? `Shopify app is not set up. Missing ${shopifyMissing.join(', ')}.`
        : 'Shopify app keys are set. Each store connects through OAuth.',
    },
    {
      provider: 'woocommerce',
      enabled: flag('WOOCOMMERCE_ENABLED'),
      verified: false,
      configured: wooBase,
      note: wooBase
        ? 'Each store connects with its own REST key, checked on connect.'
        : 'Set PUBLIC_API_URL so WooCommerce can send webhooks.',
    },
    {
      provider: 'maps',
      enabled: flag('MAPS_ENABLED'),
      verified: false,
      configured: mapsReady,
      note: mapsReady
        ? `Mapbox is set up${has('MAPBOX_PUBLIC_TOKEN') ? '' : ', but MAPBOX_PUBLIC_TOKEN is missing so the app cannot draw maps'}.`
        : mapsProvider
          ? `MAPS_PROVIDER is ${mapsProvider}. Only mapbox is supported and it needs MAPBOX_ACCESS_TOKEN.`
          : 'No maps provider is selected. MAPS_PROVIDER is unset.',
    },
    {
      provider: 'x402',
      enabled: flag('X402_ENABLED'),
      verified: false,
      configured: true,
      note: 'Existing x402 code is not re-verified by this phase.',
    },
  ];
}
