export type StorePlatform = 'shopify' | 'woocommerce';

export const DEFAULT_SHOPIFY_SCOPES = [
  'read_products',
  'write_products',
  'read_inventory',
  'write_inventory',
  'read_locations',
  'read_orders',
  'read_merchant_managed_fulfillment_orders',
  'write_merchant_managed_fulfillment_orders',
].join(',');

const flag = (env: NodeJS.ProcessEnv, name: string) => env[name] === 'true';

export function storeFlag(platform: StorePlatform) {
  return platform === 'shopify' ? 'SHOPIFY_ENABLED' : 'WOOCOMMERCE_ENABLED';
}

export function storeEnabled(
  platform: StorePlatform,
  env: NodeJS.ProcessEnv = process.env,
) {
  return flag(env, storeFlag(platform));
}

function trimUrl(raw: string | undefined) {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

/** Public base URL of this backend, used for OAuth and webhook callbacks. */
export function backendBaseUrl(env: NodeJS.ProcessEnv = process.env) {
  return (
    trimUrl(env.SHOPIFY_APP_URL) ||
    trimUrl(env.PUBLIC_API_URL) ||
    trimUrl(env.RENDER_EXTERNAL_URL)
  );
}

export function shopifyConfig(env: NodeJS.ProcessEnv = process.env) {
  const apiKey = (env.SHOPIFY_API_KEY ?? '').trim();
  const apiSecret = (env.SHOPIFY_API_SECRET ?? '').trim();
  const appUrl = trimUrl(env.SHOPIFY_APP_URL);
  const scopes = (env.SHOPIFY_SCOPES ?? '').trim() || DEFAULT_SHOPIFY_SCOPES;
  return {
    enabled: flag(env, 'SHOPIFY_ENABLED'),
    configured: Boolean(apiKey && apiSecret && appUrl),
    apiKey,
    apiSecret,
    appUrl,
    scopes,
    apiVersion: (env.SHOPIFY_API_VERSION ?? '').trim() || '2025-10',
    redirectUri: `${appUrl}/api/v1/integrations/shopify/callback`,
    webhookUrl: `${appUrl}/api/v1/integrations/shopify/webhooks`,
    returnUrl:
      trimUrl(env.STORE_CONNECT_RETURN_URL) ||
      trimUrl(env.FRONTEND_URL) ||
      'https://farmapp-e2145.web.app',
  };
}

export function wooConfig(env: NodeJS.ProcessEnv = process.env) {
  const base = backendBaseUrl(env);
  return {
    enabled: flag(env, 'WOOCOMMERCE_ENABLED'),
    configured: Boolean(base),
    webhookUrl: (connectionId: string) =>
      `${base}/api/v1/integrations/woocommerce/webhooks/${connectionId}`,
  };
}

/** Max variants imported in one sync run, so one call stays bounded. */
export function syncLimit(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.STORE_SYNC_MAX_VARIANTS ?? 500);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 5000) : 500;
}
