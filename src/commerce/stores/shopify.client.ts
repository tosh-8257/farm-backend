import { Injectable } from '@nestjs/common';
import axios from 'axios';
import { shopifyConfig } from './store-config';
import { providerError, StoreProviderError } from './provider-error';

type Json = Record<string, unknown>;

interface UserError {
  field?: unknown;
  message?: unknown;
}
interface ShopData {
  shop?: { currencyCode?: unknown };
  locations?: { nodes?: { id?: unknown }[] };
}
interface ProductsData {
  products?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    nodes?: { variants?: { nodes?: unknown[] } }[];
  };
}
interface WebhookData {
  webhookSubscriptionCreate?: { userErrors?: UserError[] };
}
interface InventoryData {
  inventorySetQuantities?: { userErrors?: UserError[] };
}
interface FulfilmentOrdersData {
  order?: {
    fulfillmentOrders?: { nodes?: { id?: unknown; status?: unknown }[] };
  };
}
interface FulfilData {
  fulfillmentCreate?: {
    fulfillment?: { id?: unknown } | null;
    userErrors?: UserError[];
  };
}
interface TokenResponse {
  access_token?: unknown;
  scope?: unknown;
}
interface GraphqlBody {
  data?: unknown;
  errors?: { message?: unknown }[];
}

const msg = (e: UserError | { message?: unknown } | undefined) =>
  (typeof e?.message === 'string' ? e.message : 'unknown').slice(0, 200);

const PRODUCTS_QUERY = `query FarmProducts($first: Int!, $after: String) {
  products(first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title descriptionHtml productType status
      featuredImage { url }
      variants(first: 100) {
        nodes { id title sku price inventoryQuantity image { url } inventoryItem { id tracked } }
      }
    }
  }
}`;

const SHOP_QUERY = `query FarmShop {
  shop { currencyCode }
  locations(first: 1) { nodes { id } }
}`;

const WEBHOOK_MUTATION = `mutation FarmWebhook($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
  webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription { id }
    userErrors { field message }
  }
}`;

const INVENTORY_MUTATION = `mutation FarmInventory($input: InventorySetQuantitiesInput!) {
  inventorySetQuantities(input: $input) { userErrors { field message } }
}`;

const FULFILMENT_ORDERS_QUERY = `query FarmFulfilmentOrders($id: ID!) {
  order(id: $id) { fulfillmentOrders(first: 10) { nodes { id status } } }
}`;

const FULFIL_MUTATION = `mutation FarmFulfil($f: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $f) {
    fulfillment { id status }
    userErrors { field message }
  }
}`;

export const SHOPIFY_WEBHOOK_TOPICS = [
  'ORDERS_CREATE',
  'APP_UNINSTALLED',
] as const;

/** Thin Shopify Admin client. Tokens are passed in per call, never stored here. */
@Injectable()
export class ShopifyClient {
  async exchangeCode(shop: string, code: string) {
    const cfg = shopifyConfig();
    try {
      const res = await axios.post<TokenResponse>(
        `https://${shop}/admin/oauth/access_token`,
        {
          client_id: cfg.apiKey,
          client_secret: cfg.apiSecret,
          code,
        },
        { timeout: 15000, maxRedirects: 0 },
      );
      const token = res.data?.access_token;
      if (typeof token !== 'string' || !token)
        throw new StoreProviderError(
          'Shopify',
          null,
          'Shopify returned no token',
        );
      return {
        accessToken: token,
        scope: typeof res.data?.scope === 'string' ? res.data.scope : '',
      };
    } catch (e) {
      throw providerError('Shopify', e);
    }
  }

  async graphql<T>(
    shop: string,
    token: string,
    query: string,
    variables: Json = {},
  ): Promise<T> {
    const cfg = shopifyConfig();
    let body: GraphqlBody;
    try {
      const res = await axios.post<GraphqlBody>(
        `https://${shop}/admin/api/${cfg.apiVersion}/graphql.json`,
        { query, variables },
        {
          timeout: 20000,
          maxRedirects: 0,
          headers: {
            'X-Shopify-Access-Token': token,
            'Content-Type': 'application/json',
          },
        },
      );
      body = res.data ?? {};
    } catch (e) {
      throw providerError('Shopify', e);
    }
    if (Array.isArray(body.errors) && body.errors.length) {
      throw new StoreProviderError(
        'Shopify',
        null,
        `Shopify query failed: ${msg(body.errors[0])}`,
      );
    }
    return (body.data ?? {}) as T;
  }

  async shopInfo(shop: string, token: string) {
    const data = await this.graphql<ShopData>(shop, token, SHOP_QUERY);
    const currency = data.shop?.currencyCode;
    const location = data.locations?.nodes?.[0]?.id;
    return {
      currency: typeof currency === 'string' ? currency : null,
      locationId: typeof location === 'string' ? location : null,
    };
  }

  /** Product nodes, paginated, until `maxVariants` variants are collected. */
  async products(shop: string, token: string, maxVariants: number) {
    const nodes: unknown[] = [];
    let after: string | null = null;
    let variants = 0;
    for (let page = 0; page < 50; page++) {
      const data: ProductsData = await this.graphql<ProductsData>(
        shop,
        token,
        PRODUCTS_QUERY,
        { first: 50, after },
      );
      const conn = data.products ?? {};
      for (const node of conn.nodes ?? []) {
        nodes.push(node);
        variants += (node?.variants?.nodes ?? []).length;
      }
      if (!conn.pageInfo?.hasNextPage || variants >= maxVariants) break;
      after = conn.pageInfo.endCursor ?? null;
      if (!after) break;
    }
    return { nodes, truncated: variants >= maxVariants };
  }

  async registerWebhooks(shop: string, token: string, uri: string) {
    const failed: string[] = [];
    for (const topic of SHOPIFY_WEBHOOK_TOPICS) {
      const data = await this.graphql<WebhookData>(
        shop,
        token,
        WEBHOOK_MUTATION,
        { topic, sub: { uri, format: 'JSON' } },
      );
      const errors = data.webhookSubscriptionCreate?.userErrors ?? [];
      // "already taken" means it exists from an earlier install.
      if (errors.some((e) => !/taken|exists/i.test(msg(e)))) failed.push(topic);
    }
    return { failed };
  }

  async setInventory(
    shop: string,
    token: string,
    locationId: string,
    items: { inventoryItemId: string; quantity: number }[],
  ) {
    for (let i = 0; i < items.length; i += 100) {
      const chunk = items.slice(i, i + 100);
      const data = await this.graphql<InventoryData>(
        shop,
        token,
        INVENTORY_MUTATION,
        {
          input: {
            name: 'available',
            reason: 'correction',
            ignoreCompareQuantity: true,
            quantities: chunk.map((x) => ({
              inventoryItemId: x.inventoryItemId,
              locationId,
              quantity: x.quantity,
            })),
          },
        },
      );
      const errors = data.inventorySetQuantities?.userErrors ?? [];
      if (errors.length)
        throw new StoreProviderError(
          'Shopify',
          null,
          `Shopify stock update failed: ${msg(errors[0])}`,
        );
    }
  }

  async fulfil(
    shop: string,
    token: string,
    orderGid: string,
    tracking: { number: string; company?: string; url?: string },
  ) {
    const data = await this.graphql<FulfilmentOrdersData>(
      shop,
      token,
      FULFILMENT_ORDERS_QUERY,
      { id: orderGid },
    );
    const open = (data.order?.fulfillmentOrders?.nodes ?? []).filter(
      (n) =>
        typeof n.id === 'string' &&
        ['OPEN', 'IN_PROGRESS'].includes(String(n.status)),
    );
    if (!open.length)
      throw new StoreProviderError(
        'Shopify',
        null,
        'This Shopify order has nothing left to fulfil',
      );
    const result = await this.graphql<FulfilData>(
      shop,
      token,
      FULFIL_MUTATION,
      {
        f: {
          lineItemsByFulfillmentOrder: open.map((n) => ({
            fulfillmentOrderId: n.id,
          })),
          notifyCustomer: true,
          trackingInfo: {
            number: tracking.number,
            ...(tracking.company ? { company: tracking.company } : {}),
            ...(tracking.url ? { url: tracking.url } : {}),
          },
        },
      },
    );
    const errors = result.fulfillmentCreate?.userErrors ?? [];
    if (errors.length)
      throw new StoreProviderError(
        'Shopify',
        null,
        `Shopify fulfilment failed: ${msg(errors[0])}`,
      );
    const id = result.fulfillmentCreate?.fulfillment?.id;
    return { fulfillmentId: typeof id === 'string' ? id : null };
  }
}
