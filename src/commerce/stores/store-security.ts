import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import {
  decryptSecret,
  encryptSecret,
} from '../../business-ops/business-webhooks.service';

/** AES-256-GCM through the shared FIELD_ENCRYPTION_KEY helper. */
export function sealSecret(plain: string): string {
  return encryptSecret(plain);
}

export function openSecret(sealed: string | null | undefined): string {
  if (!sealed) return '';
  return decryptSecret(sealed);
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function newNonce(): string {
  return randomBytes(32).toString('hex');
}

/** Base64 HMAC-SHA256 of the raw body. Shopify and WooCommerce both use it. */
export function bodySignature(secret: string, rawBody: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
}

export function verifyBodySignature(
  secret: string,
  rawBody: string | undefined,
  header: string | string[] | undefined,
): boolean {
  const sent = Array.isArray(header) ? header[0] : header;
  if (!secret || rawBody == null || !sent) return false;
  return safeEqual(bodySignature(secret, rawBody), sent.trim());
}

/**
 * Shopify OAuth query check: drop `hmac` and `signature`, sort the rest,
 * join as k=v with &, then hex HMAC-SHA256 with the app secret.
 */
export function shopifyQueryMessage(
  query: Record<string, string | string[] | undefined>,
): string {
  return Object.keys(query)
    .filter((key) => key !== 'hmac' && key !== 'signature')
    .sort()
    .map((key) => {
      const value = query[key];
      const text = Array.isArray(value)
        ? `[${value.map((v) => `"${v}"`).join(', ')}]`
        : (value ?? '');
      return `${key}=${text}`;
    })
    .join('&');
}

export function verifyShopifyQuery(
  secret: string,
  query: Record<string, string | string[] | undefined>,
): boolean {
  const sent = typeof query.hmac === 'string' ? query.hmac : '';
  if (!secret || !sent) return false;
  const expected = createHmac('sha256', secret)
    .update(shopifyQueryMessage(query))
    .digest('hex');
  return safeEqual(expected, sent.toLowerCase());
}

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** Accepts `name`, `name.myshopify.com` or an admin URL. Returns null if invalid. */
export function normalizeShopDomain(raw: string | undefined | null) {
  if (!raw) return null;
  let value = raw.trim().toLowerCase();
  value = value.replace(/^https?:\/\//, '').split('/')[0];
  if (!value.includes('.')) value = `${value}.myshopify.com`;
  return SHOP_RE.test(value) ? value : null;
}

/** Masks anything that looks like a Shopify, WooCommerce or Mapbox secret. */
export function redact(text: string): string {
  return text
    .replace(/\b(shp(?:at|ss|ca|pa)_)[A-Za-z0-9]+/g, '$1***')
    .replace(/\b(c[ks]_)[A-Za-z0-9]{8,}/g, '$1***')
    .replace(/\b((?:sk|pk|tk)\.)[A-Za-z0-9._-]{10,}/g, '$1***')
    .replace(/access_token=[^&\s]+/g, 'access_token=***');
}
