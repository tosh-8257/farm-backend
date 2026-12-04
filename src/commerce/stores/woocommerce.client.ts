import { Injectable } from '@nestjs/common';
import axios, { Method } from 'axios';
import { assertSafeWebhookUrl } from '../../business-ops/business-webhooks.service';
import { providerError, StoreProviderError } from './provider-error';

export interface WooCredentials {
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
}

type Json = Record<string, any>;

/** Normalises a store URL to https://host[/path] with no trailing slash. */
export function normalizeStoreUrl(raw: string) {
  let u: URL;
  try {
    u = new URL(
      raw.trim().includes('://') ? raw.trim() : `https://${raw.trim()}`,
    );
  } catch {
    throw new StoreProviderError('WooCommerce', null, 'Store URL is not valid');
  }
  if (u.protocol !== 'https:')
    throw new StoreProviderError(
      'WooCommerce',
      null,
      'Store URL must use https',
    );
  if (u.username || u.password || u.search || u.hash)
    throw new StoreProviderError(
      'WooCommerce',
      null,
      'Store URL must be a plain site address',
    );
  const path = u.pathname.replace(/\/+$/, '');
  return `https://${u.host.toLowerCase()}${path}`;
}

/** WooCommerce REST v3 over HTTPS with basic auth. */
@Injectable()
export class WooCommerceClient {
  async assertPublic(baseUrl: string) {
    try {
      await assertSafeWebhookUrl(baseUrl);
    } catch (e) {
      throw new StoreProviderError(
        'WooCommerce',
        null,
        (e as Error).message.replace('Webhook URL', 'Store URL'),
      );
    }
  }

  async request<T = Json>(
    creds: WooCredentials,
    method: Method,
    path: string,
    options: { params?: Json; data?: Json } = {},
  ): Promise<{ data: T; headers: Record<string, unknown> }> {
    try {
      const res = await axios.request<T>({
        method,
        url: `${creds.baseUrl}/wp-json/wc/v3${path}`,
        params: options.params,
        data: options.data,
        auth: { username: creds.consumerKey, password: creds.consumerSecret },
        timeout: 20000,
        maxRedirects: 0,
      });
      return {
        data: res.data,
        headers: res.headers ?? {},
      };
    } catch (e) {
      throw providerError('WooCommerce', e);
    }
  }

  async currency(creds: WooCredentials) {
    const { data } = await this.request<Json>(
      creds,
      'GET',
      '/data/currencies/current',
    );
    return typeof data?.code === 'string' ? data.code : null;
  }

  async products(creds: WooCredentials, maxVariants: number) {
    const out: { product: Json; variations: Json[] }[] = [];
    let variants = 0;
    for (let page = 1; page <= 50; page++) {
      const { data } = await this.request<Json[]>(creds, 'GET', '/products', {
        params: { per_page: 50, page, status: 'any' },
      });
      const rows = Array.isArray(data) ? data : [];
      for (const product of rows) {
        let variations: Json[] = [];
        if (product?.type === 'variable') {
          const res = await this.request<Json[]>(
            creds,
            'GET',
            `/products/${encodeURIComponent(String(product.id))}/variations`,
            { params: { per_page: 100 } },
          );
          variations = Array.isArray(res.data) ? res.data : [];
          variants += variations.length;
        } else variants += 1;
        out.push({ product, variations });
      }
      if (rows.length < 50 || variants >= maxVariants) break;
    }
    return { items: out, truncated: variants >= maxVariants };
  }

  async createWebhook(
    creds: WooCredentials,
    topic: string,
    deliveryUrl: string,
    secret: string,
  ) {
    const { data } = await this.request<Json>(creds, 'POST', '/webhooks', {
      data: {
        name: `FARM ${topic}`,
        topic,
        delivery_url: deliveryUrl,
        secret,
        status: 'active',
      },
    });
    return { id: data?.id != null ? String(data.id) : null };
  }

  /** externalVariantId is `p<productId>` or `v<variationId>`. */
  async setStock(
    creds: WooCredentials,
    externalProductId: string,
    externalVariantId: string,
    quantity: number,
  ) {
    const id = externalVariantId.slice(1);
    const path = externalVariantId.startsWith('v')
      ? `/products/${encodeURIComponent(externalProductId)}/variations/${encodeURIComponent(id)}`
      : `/products/${encodeURIComponent(id)}`;
    await this.request(creds, 'PUT', path, {
      data: { manage_stock: true, stock_quantity: quantity },
    });
  }

  async completeOrder(
    creds: WooCredentials,
    orderId: string,
    tracking: { number: string; company?: string; url?: string },
  ) {
    const id = encodeURIComponent(orderId);
    const parts = [
      `Shipped with FARM. Tracking: ${tracking.number}`,
      tracking.company ? `Carrier: ${tracking.company}` : null,
      tracking.url ? `Track: ${tracking.url}` : null,
    ].filter(Boolean);
    await this.request(creds, 'POST', `/orders/${id}/notes`, {
      data: { note: parts.join('. '), customer_note: true },
    });
    await this.request(creds, 'PUT', `/orders/${id}`, {
      data: { status: 'completed' },
    });
  }
}
