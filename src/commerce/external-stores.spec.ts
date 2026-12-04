import { createHmac } from 'crypto';
import {
  BadRequestException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ExternalStoresService,
  missingScopes,
  publicConnection,
} from './external-stores.service';
import { initializeFieldEncryption } from '../common/encryption/field-encryption';
import {
  bodySignature,
  normalizeShopDomain,
  openSecret,
  redact,
  sealSecret,
  sha256Hex,
  verifyBodySignature,
  verifyShopifyQuery,
} from './stores/store-security';
import {
  mapShopifyOrder,
  mapShopifyProducts,
  mapWooOrder,
  mapWooProduct,
  mergeStock,
} from './stores/store-mapping';
import { normalizeStoreUrl } from './stores/woocommerce.client';

const SECRET = 'shpss_test_secret_value';
const ENV_KEYS = [
  'SHOPIFY_ENABLED',
  'WOOCOMMERCE_ENABLED',
  'SHOPIFY_API_KEY',
  'SHOPIFY_API_SECRET',
  'SHOPIFY_APP_URL',
  'SHOPIFY_SCOPES',
  'PUBLIC_API_URL',
  'STORE_CONNECT_RETURN_URL',
];
const saved: Record<string, string | undefined> = {};

beforeAll(() => initializeFieldEncryption('a'.repeat(64)));
beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.SHOPIFY_ENABLED = 'true';
  process.env.WOOCOMMERCE_ENABLED = 'true';
  process.env.SHOPIFY_API_KEY = 'key123';
  process.env.SHOPIFY_API_SECRET = SECRET;
  process.env.SHOPIFY_APP_URL = 'https://api.farm.test';
  process.env.STORE_CONNECT_RETURN_URL = 'https://app.farm.test';
  delete process.env.SHOPIFY_SCOPES;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const dup = () =>
  new Prisma.PrismaClientKnownRequestError('dup', {
    code: 'P2002',
    clientVersion: 'test',
  });

function connection(over: Record<string, unknown> = {}): any {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    business_id: 'b',
    platform: 'shopify',
    shop_domain: 'demo.myshopify.com',
    status: 'connected',
    created_at: new Date(),
    updated_at: new Date(),
    connected_by: 'u',
    access_token_enc: sealSecret('shpat_token'),
    consumer_key_enc: null,
    consumer_secret_enc: null,
    webhook_secret_enc: null,
    scopes: null,
    oauth_nonce: null,
    location_id: 'gid://shopify/Location/1',
    currency: 'KES',
    last_synced_at: null,
    last_error: null,
    uninstalled_at: null,
    ...over,
  };
}

/** Prisma double. `$transaction(fn)` runs fn against the same double. */
function prismaDouble() {
  const p: any = {
    external_store_connections: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest.fn(),
      update: jest
        .fn()
        .mockImplementation(({ data }) => ({ ...connection(), ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    external_store_products: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'm1' }),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(0),
    },
    external_store_orders: {
      create: jest.fn().mockResolvedValue({ id: 'o1' }),
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    external_store_webhook_events: {
      create: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    external_store_sync_jobs: { create: jest.fn().mockResolvedValue({}) },
    supplier_profiles: {
      findFirst: jest.fn().mockResolvedValue({ id: 'sup', status: 'approved' }),
    },
    supplier_products: {
      create: jest.fn().mockResolvedValue({ id: 'prod1' }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    product_variants: {
      create: jest.fn().mockResolvedValue({ id: 'var1' }),
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  p.$transaction = jest.fn((fn: (tx: any) => unknown) => fn(p));
  return p;
}

function shopifyClient() {
  return {
    exchangeCode: jest.fn().mockResolvedValue({
      accessToken: 'shpat_new_token',
      scope:
        'write_products,write_inventory,read_locations,read_orders,write_merchant_managed_fulfillment_orders',
    }),
    shopInfo: jest.fn().mockResolvedValue({
      currency: 'KES',
      locationId: 'gid://shopify/Location/9',
    }),
    registerWebhooks: jest.fn().mockResolvedValue({ failed: [] }),
    products: jest.fn(),
    setInventory: jest.fn().mockResolvedValue(undefined),
    fulfil: jest.fn().mockResolvedValue({ fulfillmentId: 'f' }),
  } as any;
}

function wooClient() {
  return {
    assertPublic: jest.fn().mockResolvedValue(undefined),
    currency: jest.fn().mockResolvedValue('KES'),
    createWebhook: jest.fn().mockResolvedValue({ id: '5' }),
    products: jest.fn(),
    setStock: jest.fn().mockResolvedValue(undefined),
    completeOrder: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function signedQuery(params: Record<string, string>) {
  const message = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return {
    ...params,
    hmac: createHmac('sha256', SECRET).update(message).digest('hex'),
  };
}

describe('store security helpers', () => {
  it('checks body signatures in constant time and rejects tampering', () => {
    const body = '{"id":1}';
    const sig = bodySignature('s3cret', body);
    expect(verifyBodySignature('s3cret', body, sig)).toBe(true);
    expect(verifyBodySignature('s3cret', '{"id":2}', sig)).toBe(false);
    expect(verifyBodySignature('other', body, sig)).toBe(false);
    expect(verifyBodySignature('s3cret', body, undefined)).toBe(false);
    expect(verifyBodySignature('s3cret', undefined, sig)).toBe(false);
  });

  it('verifies the Shopify OAuth query hmac', () => {
    const q = signedQuery({
      code: 'abc',
      shop: 'demo.myshopify.com',
      state: 'x.y',
      timestamp: '1',
    });
    expect(verifyShopifyQuery(SECRET, q)).toBe(true);
    expect(
      verifyShopifyQuery(SECRET, { ...q, shop: 'evil.myshopify.com' }),
    ).toBe(false);
    expect(verifyShopifyQuery('', q)).toBe(false);
  });

  it('accepts only myshopify.com shop domains', () => {
    expect(normalizeShopDomain('Demo')).toBe('demo.myshopify.com');
    expect(normalizeShopDomain('https://demo.myshopify.com/admin')).toBe(
      'demo.myshopify.com',
    );
    expect(normalizeShopDomain('demo.myshopify.com.evil.com')).toBeNull();
    expect(normalizeShopDomain('evil.com')).toBeNull();
    expect(normalizeShopDomain('')).toBeNull();
  });

  it('accepts only plain https store URLs for WooCommerce', () => {
    expect(normalizeStoreUrl('shop.example.com/')).toBe(
      'https://shop.example.com',
    );
    expect(normalizeStoreUrl('https://Shop.example.com/store/')).toBe(
      'https://shop.example.com/store',
    );
    expect(() => normalizeStoreUrl('http://shop.example.com')).toThrow('https');
    expect(() => normalizeStoreUrl('https://u:p@shop.example.com')).toThrow();
  });

  it('seals secrets so the stored value is not the token', () => {
    const sealed = sealSecret('shpat_abc');
    expect(sealed).not.toContain('shpat_abc');
    expect(openSecret(sealed)).toBe('shpat_abc');
  });

  it('treats write scopes as covering read scopes', () => {
    expect(
      missingScopes('read_products,write_products', 'write_products'),
    ).toEqual([]);
    expect(missingScopes('read_orders,read_locations', 'read_orders')).toEqual([
      'read_locations',
    ]);
  });

  it('never exposes secrets in the public connection view', () => {
    const view = publicConnection(connection({ oauth_nonce: 'n' }));
    const text = JSON.stringify(view);
    expect(text).not.toContain('access_token');
    expect(text).not.toContain('oauth_nonce');
    expect(view).toMatchObject({ platform: 'shopify', status: 'connected' });
  });
});

describe('store payload mapping', () => {
  it('maps Shopify products, skipping variants without a price', () => {
    const rows = mapShopifyProducts([
      {
        id: 'gid://shopify/Product/1',
        title: 'Maize flour',
        descriptionHtml: '<p>Fine &amp; fresh</p>',
        productType: 'Food',
        status: 'ACTIVE',
        featuredImage: { url: 'https://cdn.shopify.com/a.jpg' },
        variants: {
          nodes: [
            {
              id: 'gid://shopify/ProductVariant/11',
              title: '2kg',
              sku: 'MF-2',
              price: '250.00',
              inventoryQuantity: 7,
              inventoryItem: {
                id: 'gid://shopify/InventoryItem/111',
                tracked: true,
              },
            },
            {
              id: 'gid://shopify/ProductVariant/12',
              title: 'Free',
              price: '0',
            },
          ],
        },
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      productName: 'Maize flour - 2kg',
      description: 'Fine & fresh',
      sku: 'MF-2',
      price: 250,
      stock: 7,
      inventoryItemId: 'gid://shopify/InventoryItem/111',
      imageUrl: 'https://cdn.shopify.com/a.jpg',
      active: true,
    });
  });

  it('maps WooCommerce simple and variable products', () => {
    const simple = mapWooProduct({
      id: 5,
      name: 'Honey',
      type: 'simple',
      status: 'publish',
      price: '900',
      sku: 'HN',
      manage_stock: true,
      stock_quantity: 3,
      images: [{ src: 'http://insecure.example/x.jpg' }],
    });
    expect(simple[0]).toMatchObject({
      externalVariantId: 'p5',
      stock: 3,
      imageUrl: null,
    });
    const variable = mapWooProduct(
      { id: 6, name: 'Shirt', type: 'variable', status: 'publish' },
      [
        {
          id: 61,
          price: '1200',
          attributes: [{ option: 'Red' }],
          manage_stock: false,
        },
        { id: 62, price: '' },
      ],
    );
    expect(variable).toHaveLength(1);
    expect(variable[0]).toMatchObject({
      externalProductId: '6',
      externalVariantId: 'v61',
      productName: 'Shirt - Red',
      stock: null,
    });
  });

  it('maps order webhooks from both platforms', () => {
    expect(
      mapShopifyOrder({
        id: 820982911946154500,
        name: '#1001',
        currency: 'KES',
        total_price: '500.00',
        line_items: [
          { variant_id: 11, quantity: 2, sku: 'MF-2' },
          { variant_id: null, quantity: 1 },
        ],
      }),
    ).toMatchObject({
      orderNumber: '#1001',
      total: 500,
      lines: [
        { externalVariantId: 'gid://shopify/ProductVariant/11', quantity: 2 },
      ],
    });
    expect(
      mapWooOrder({
        id: 77,
        number: '77',
        currency: 'KES',
        total: '1200',
        line_items: [
          { product_id: 6, variation_id: 61, quantity: 1 },
          { product_id: 5, variation_id: 0, quantity: 3 },
        ],
      })?.lines.map((l) => l.externalVariantId),
    ).toEqual(['v61', 'p5']);
  });

  it('merges stock in both directions', () => {
    // No FARM sales since the last sync: take the store value.
    expect(mergeStock({ external: 8, farm: 10, last: 10 })).toEqual({
      farm: 8,
      store: 8,
      pushToStore: false,
    });
    // FARM sold 3 since the last sync, the store sold 2.
    expect(mergeStock({ external: 8, farm: 7, last: 10 })).toEqual({
      farm: 5,
      store: 5,
      pushToStore: true,
    });
    // Never below zero, never below FARM reservations.
    expect(mergeStock({ external: 1, farm: 0, last: 5, reserved: 2 })).toEqual({
      farm: 2,
      store: 0,
      pushToStore: true,
    });
    // Untracked on the store: FARM keeps its own count.
    expect(mergeStock({ external: null, farm: 4, last: 0 })).toEqual({
      farm: 4,
      store: null,
      pushToStore: false,
    });
  });
});

describe('Shopify install', () => {
  it('stays off until the flag is on', async () => {
    process.env.SHOPIFY_ENABLED = 'false';
    const svc = new ExternalStoresService(prismaDouble(), shopifyClient());
    await expect(
      svc.startShopifyInstall('b', 'u', 'demo'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses when the app keys are missing', async () => {
    delete process.env.SHOPIFY_API_SECRET;
    const svc = new ExternalStoresService(prismaDouble(), shopifyClient());
    await expect(
      svc.startShopifyInstall('b', 'u', 'demo'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('builds the authorize link and stores only a hash of the nonce', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(null);
    prisma.external_store_connections.upsert.mockImplementation(
      ({ create }: any) => ({
        ...connection(),
        ...create,
        id: 'c1',
      }),
    );
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const res = await svc.startShopifyInstall('b', 'u', 'Demo');
    const url = new URL(res.install_url);
    expect(url.host).toBe('demo.myshopify.com');
    expect(url.searchParams.get('client_id')).toBe('key123');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://api.farm.test/api/v1/integrations/shopify/callback',
    );
    const [id, nonce] = (url.searchParams.get('state') ?? '').split('.');
    expect(id).toBe('c1');
    const stored =
      prisma.external_store_connections.upsert.mock.calls[0][0].create
        .oauth_nonce;
    expect(stored).toBe(sha256Hex(nonce));
    expect(stored).not.toBe(nonce);
    expect(JSON.stringify(res.connection)).not.toContain(nonce);
  });

  it('refuses a shop already connected to another business', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(
      connection({ business_id: 'other' }),
    );
    const svc = new ExternalStoresService(prisma, shopifyClient());
    await expect(svc.startShopifyInstall('b', 'u', 'demo')).rejects.toThrow(
      'already connected',
    );
  });

  it('completes the callback, encrypts the token and registers webhooks', async () => {
    const prisma = prismaDouble();
    const nonce = 'n'.repeat(64);
    prisma.external_store_connections.findUnique.mockResolvedValue(
      connection({
        id: 'c1',
        status: 'pending',
        oauth_nonce: sha256Hex(nonce),
        access_token_enc: null,
      }),
    );
    const client = shopifyClient();
    const svc = new ExternalStoresService(prisma, client);
    const q = signedQuery({
      code: 'authcode',
      shop: 'demo.myshopify.com',
      state: `c1.${nonce}`,
      timestamp: String(Math.floor(Date.now() / 1000)),
    });
    const res = await svc.completeShopifyInstall(q);
    expect(res.ok).toBe(true);
    expect(res.redirect).toContain('status=connected');
    expect(client.exchangeCode).toHaveBeenCalledWith(
      'demo.myshopify.com',
      'authcode',
    );
    expect(client.registerWebhooks).toHaveBeenCalledWith(
      'demo.myshopify.com',
      'shpat_new_token',
      'https://api.farm.test/api/v1/integrations/shopify/webhooks',
    );
    const data =
      prisma.external_store_connections.update.mock.calls.at(-1)[0].data;
    expect(data.status).toBe('connected');
    expect(data.access_token_enc).not.toContain('shpat_new_token');
    expect(openSecret(data.access_token_enc)).toBe('shpat_new_token');
    // Nonce is burned before the token exchange.
    expect(prisma.external_store_connections.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { oauth_nonce: null } }),
    );
  });

  it('rejects a callback with a bad hmac or a wrong nonce', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findUnique.mockResolvedValue(
      connection({ id: 'c1', oauth_nonce: sha256Hex('right') }),
    );
    const client = shopifyClient();
    const svc = new ExternalStoresService(prisma, client);
    const base = {
      code: 'c',
      shop: 'demo.myshopify.com',
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const forged = {
      ...signedQuery({ ...base, state: 'c1.right' }),
      code: 'other',
    };
    expect((await svc.completeShopifyInstall(forged)).reason).toBe('signature');
    const wrong = signedQuery({ ...base, state: 'c1.wrong' });
    expect((await svc.completeShopifyInstall(wrong)).reason).toBe('state');
    const stale = signedQuery({
      ...base,
      state: 'c1.right',
      timestamp: '1000',
    });
    expect((await svc.completeShopifyInstall(stale)).reason).toBe('expired');
    expect(client.exchangeCode).not.toHaveBeenCalled();
  });
});

describe('Shopify webhooks', () => {
  const order = {
    id: 9001,
    name: '#1001',
    currency: 'KES',
    total_price: '500.00',
    line_items: [{ variant_id: 11, quantity: 2 }],
  };
  const headers = (raw: string, topic: string, id = 'wh-1') => ({
    'x-shopify-hmac-sha256': bodySignature(SECRET, raw),
    'x-shopify-topic': topic,
    'x-shopify-shop-domain': 'demo.myshopify.com',
    'x-shopify-webhook-id': id,
  });

  it('rejects an invalid signature', async () => {
    const svc = new ExternalStoresService(prismaDouble(), shopifyClient());
    const raw = JSON.stringify(order);
    await expect(
      svc.handleShopifyWebhook(
        { ...headers(raw, 'orders/create'), 'x-shopify-hmac-sha256': 'bad' },
        raw,
        order,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('records an order once and lowers mapped FARM stock', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    prisma.external_store_products.findUnique.mockResolvedValue({
      id: 'm1',
      variant_id: 'var1',
      last_synced_stock: 10,
    });
    prisma.product_variants.findUnique.mockResolvedValue({
      id: 'var1',
      stock: 10,
      reserved: 0,
    });
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = JSON.stringify(order);
    const res = await svc.handleShopifyWebhook(
      headers(raw, 'orders/create'),
      raw,
      order,
    );
    expect(res).toMatchObject({ ok: true, duplicate: false, stock_lowered: 1 });
    expect(
      prisma.external_store_orders.create.mock.calls[0][0].data,
    ).toMatchObject({
      external_order_id: '9001',
      order_number: '#1001',
    });
    expect(prisma.product_variants.update).toHaveBeenCalledWith({
      where: { id: 'var1' },
      data: { stock: 8 },
    });
    expect(prisma.external_store_products.update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { last_synced_stock: 8 },
    });
  });

  it('treats a repeated webhook id as a no-op', async () => {
    const prisma = prismaDouble();
    prisma.external_store_webhook_events.create.mockRejectedValue(dup());
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = JSON.stringify(order);
    const res = await svc.handleShopifyWebhook(
      headers(raw, 'orders/create'),
      raw,
      order,
    );
    expect(res).toEqual({ ok: true, duplicate: true });
    expect(prisma.external_store_orders.create).not.toHaveBeenCalled();
  });

  it('treats a repeated order id under a new webhook id as a no-op', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    prisma.external_store_orders.create.mockRejectedValue(dup());
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = JSON.stringify(order);
    const res = await svc.handleShopifyWebhook(
      headers(raw, 'orders/create', 'wh-2'),
      raw,
      order,
    );
    expect(res).toMatchObject({ duplicate: true, stock_lowered: 0 });
    expect(prisma.product_variants.update).not.toHaveBeenCalled();
  });

  it('ignores orders while the flag is off', async () => {
    process.env.SHOPIFY_ENABLED = 'false';
    const prisma = prismaDouble();
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = JSON.stringify(order);
    const res = await svc.handleShopifyWebhook(
      headers(raw, 'orders/create'),
      raw,
      order,
    );
    expect(res).toMatchObject({ ignored: 'disabled' });
    expect(prisma.external_store_orders.create).not.toHaveBeenCalled();
  });

  it('clears the token on app/uninstalled and drafts imported products', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findMany.mockResolvedValue([
      connection(),
    ]);
    prisma.external_store_products.findMany.mockResolvedValue([
      { variant_id: 'var1' },
    ]);
    prisma.product_variants.findMany.mockResolvedValue([
      { product_id: 'prod1' },
    ]);
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = '{}';
    const res = await svc.handleShopifyWebhook(
      headers(raw, 'app/uninstalled'),
      raw,
      {},
    );
    expect(res).toMatchObject({ uninstalled: 1 });
    expect(
      prisma.external_store_connections.updateMany.mock.calls[0][0].data,
    ).toMatchObject({
      status: 'uninstalled',
      access_token_enc: null,
    });
    expect(prisma.supplier_products.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['prod1'] } },
      data: { status: 'draft' },
    });
  });

  it('answers the mandatory privacy webhooks', async () => {
    const prisma = prismaDouble();
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const raw = '{"shop_domain":"demo.myshopify.com"}';
    await expect(
      svc.handleShopifyWebhook(headers(raw, 'customers/data_request'), raw, {}),
    ).resolves.toMatchObject({ ok: true, customer_data_held: false });
    await expect(
      svc.handleShopifyWebhook(headers(raw, 'customers/redact'), raw, {}),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      svc.handleShopifyWebhook(headers(raw, 'shop/redact'), raw, {}),
    ).resolves.toMatchObject({ redacted: true });
    expect(prisma.external_store_connections.deleteMany).toHaveBeenCalledWith({
      where: { platform: 'shopify', shop_domain: 'demo.myshopify.com' },
    });
  });
});

describe('WooCommerce', () => {
  const wooRow = () =>
    connection({
      platform: 'woocommerce',
      shop_domain: 'shop.example.com',
      access_token_enc: null,
      consumer_key_enc: sealSecret('ck_' + 'a'.repeat(40)),
      consumer_secret_enc: sealSecret('cs_' + 'b'.repeat(40)),
      webhook_secret_enc: sealSecret('woo-hook-secret'),
    });

  it('rejects keys that do not look like WooCommerce keys', async () => {
    process.env.PUBLIC_API_URL = 'https://api.farm.test';
    const svc = new ExternalStoresService(
      prismaDouble(),
      shopifyClient(),
      wooClient(),
    );
    await expect(
      svc.connectWoo('b', 'u', {
        storeUrl: 'https://shop.example.com',
        consumerKey: 'x',
        consumerSecret: 'y',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a non-https store URL', async () => {
    const svc = new ExternalStoresService(
      prismaDouble(),
      shopifyClient(),
      wooClient(),
    );
    await expect(
      svc.connectWoo('b', 'u', {
        storeUrl: 'http://shop.example.com',
        consumerKey: 'ck_' + 'a'.repeat(40),
        consumerSecret: 'cs_' + 'b'.repeat(40),
      }),
    ).rejects.toThrow('https');
  });

  it('connects, creates a signed webhook and stores keys encrypted', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.upsert.mockResolvedValue(wooRow());
    const woo = wooClient();
    const svc = new ExternalStoresService(prisma, shopifyClient(), woo);
    const key = 'ck_' + 'a'.repeat(40);
    const res = await svc.connectWoo('b', 'u', {
      storeUrl: 'shop.example.com',
      consumerKey: key,
      consumerSecret: 'cs_' + 'b'.repeat(40),
    });
    expect(res.connection.status).toBe('connected');
    expect(woo.createWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://shop.example.com' }),
      'order.created',
      'https://api.farm.test/api/v1/integrations/woocommerce/webhooks/11111111-1111-4111-8111-111111111111',
      expect.any(String),
    );
    const data =
      prisma.external_store_connections.update.mock.calls.at(-1)[0].data;
    expect(data.consumer_key_enc).not.toContain(key);
    expect(openSecret(data.consumer_key_enc)).toBe(key);
    expect(JSON.stringify(res)).not.toContain(key);
  });

  it('acknowledges the unsigned creation ping without doing anything', async () => {
    const prisma = prismaDouble();
    const svc = new ExternalStoresService(prisma, shopifyClient(), wooClient());
    await expect(
      svc.handleWooWebhook('c', {}, 'webhook_id=5', { webhook_id: '5' }),
    ).resolves.toEqual({
      ok: true,
      ping: true,
    });
    expect(prisma.external_store_connections.findFirst).not.toHaveBeenCalled();
  });

  it('verifies the per-store signature and records the order once', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(wooRow());
    const svc = new ExternalStoresService(prisma, shopifyClient(), wooClient());
    const body = {
      id: 77,
      number: '77',
      line_items: [{ product_id: 5, quantity: 1 }],
    };
    const raw = JSON.stringify(body);
    const good = {
      'x-wc-webhook-topic': 'order.created',
      'x-wc-webhook-signature': bodySignature('woo-hook-secret', raw),
      'x-wc-webhook-delivery-id': 'd1',
    };
    await expect(
      svc.handleWooWebhook(
        'c',
        { ...good, 'x-wc-webhook-signature': bodySignature('nope', raw) },
        raw,
        body,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      svc.handleWooWebhook('c', good, raw, body),
    ).resolves.toMatchObject({
      ok: true,
      duplicate: false,
    });
    prisma.external_store_webhook_events.create.mockRejectedValueOnce(dup());
    await expect(svc.handleWooWebhook('c', good, raw, body)).resolves.toEqual({
      ok: true,
      duplicate: true,
    });
    expect(prisma.external_store_orders.create).toHaveBeenCalledTimes(1);
  });
});

describe('store sync', () => {
  it('refuses to sync a store that has not finished connecting', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(
      connection({ status: 'pending', access_token_enc: null }),
    );
    const svc = new ExternalStoresService(prisma, shopifyClient());
    await expect(svc.sync('b', 'c')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.external_store_sync_jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'refused' }),
      }),
    );
  });

  it('imports new Shopify variants as draft catalogue items', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    const client = shopifyClient();
    client.products.mockResolvedValue({
      truncated: false,
      nodes: [
        {
          id: 'gid://shopify/Product/1',
          title: 'Maize flour',
          status: 'ACTIVE',
          variants: {
            nodes: [
              {
                id: 'gid://shopify/ProductVariant/11',
                sku: 'MF-2',
                price: '250',
                inventoryQuantity: 7,
                inventoryItem: { id: 'gid://shopify/InventoryItem/111' },
              },
            ],
          },
        },
      ],
    });
    const svc = new ExternalStoresService(prisma, client);
    const res = await svc.sync('b', 'c');
    expect(res.data).toMatchObject({ imported: 1, updated: 0, skipped: 0 });
    expect(prisma.supplier_products.create.mock.calls[0][0].data).toMatchObject(
      {
        supplier_id: 'sup',
        name: 'Maize flour',
        status: 'draft',
      },
    );
    expect(prisma.product_variants.create.mock.calls[0][0].data).toMatchObject({
      sku: 'MF-2',
      wholesale_price: 250,
      stock: 7,
    });
    expect(
      prisma.external_store_products.create.mock.calls[0][0].data,
    ).toMatchObject({
      external_variant_id: 'gid://shopify/ProductVariant/11',
      variant_id: 'var1',
      last_synced_stock: 7,
    });
  });

  it('pushes FARM-side sales back to Shopify on the next sync', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    prisma.external_store_products.findUnique.mockResolvedValue({
      id: 'm1',
      variant_id: 'var1',
      inventory_item_id: 'gid://shopify/InventoryItem/111',
      last_synced_stock: 10,
    });
    prisma.product_variants.findUnique.mockResolvedValue({
      id: 'var1',
      product_id: 'prod1',
      stock: 7,
      reserved: 0,
    });
    const client = shopifyClient();
    client.products.mockResolvedValue({
      truncated: false,
      nodes: [
        {
          id: 'gid://shopify/Product/1',
          title: 'Maize flour',
          variants: {
            nodes: [
              {
                id: 'gid://shopify/ProductVariant/11',
                price: '250',
                inventoryQuantity: 9,
                inventoryItem: { id: 'gid://shopify/InventoryItem/111' },
              },
            ],
          },
        },
      ],
    });
    const svc = new ExternalStoresService(prisma, client);
    const res = await svc.sync('b', 'c');
    expect(res.data).toMatchObject({ updated: 1, stock_pushed: 1 });
    // Store sold 1 (10 -> 9), FARM sold 3 (10 -> 7): both end at 6.
    expect(client.setInventory).toHaveBeenCalledWith(
      'demo.myshopify.com',
      'shpat_token',
      'gid://shopify/Location/1',
      [{ inventoryItemId: 'gid://shopify/InventoryItem/111', quantity: 6 }],
    );
    expect(prisma.product_variants.update.mock.calls[0][0].data.stock).toBe(6);
    expect(prisma.external_store_products.update).toHaveBeenCalledWith({
      where: { id: 'm1' },
      data: { last_synced_stock: 6 },
    });
  });

  it('skips prices in a currency it cannot convert', async () => {
    const svc = new ExternalStoresService(prismaDouble(), shopifyClient());
    await expect(svc.toFarm(10, 'EUR')).resolves.toBeNull();
    await expect(svc.toFarm(10, 'KES')).resolves.toBe(10);
  });

  it('needs a supplier profile to import into', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    prisma.supplier_profiles.findFirst.mockResolvedValue(null);
    const svc = new ExternalStoresService(prisma, shopifyClient());
    await expect(svc.sync('b', 'c')).rejects.toThrow('supplier profile');
  });

  it('does not leak a provider token in a sync failure', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    const client = shopifyClient();
    client.products.mockRejectedValue(new Error('boom shpat_token'));
    const svc = new ExternalStoresService(prisma, client);
    const err = await svc.sync('b', 'c').catch((e: Error) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as Error).message).not.toContain('shpat_token');
  });
});

describe('secret redaction', () => {
  it('masks provider secrets in log text', () => {
    const out = redact(
      'x shpat_abc123 ck_abcdefghijk cs_abcdefghijk sk.eyJabcdefghijklmn access_token=pk.abc&y=1',
    );
    expect(out).not.toMatch(/abc123|abcdefghijk|eyJabcdefghijklmn|pk\.abc/);
  });
});

describe('store list through the response wrapper', () => {
  it('keeps the store switches in meta.flags so the wrapper does not drop them', async () => {
    process.env.SHOPIFY_ENABLED = 'true';
    process.env.WOOCOMMERCE_ENABLED = 'false';
    const svc = new ExternalStoresService(prismaDouble(), shopifyClient());
    const out = await svc.list('b');
    // Same rule as ResponseInterceptor: only data, message and meta survive.
    const wrapped = {
      success: true,
      data: out.data,
      meta: (out as { meta?: { flags?: Record<string, boolean> } }).meta,
    };
    expect(wrapped.data).toEqual([]);
    expect(wrapped.meta?.flags?.shopify).toBe(true);
    expect(wrapped.meta?.flags?.woocommerce).toBe(false);
  });

  it('keeps the disconnect clean-up note in meta', async () => {
    const prisma = prismaDouble();
    prisma.external_store_connections.findFirst.mockResolvedValue(connection());
    const svc = new ExternalStoresService(prisma, shopifyClient());
    const out = await svc.disconnect('b', connection().id);
    expect(out.data.status).toBe('disconnected');
    expect(out.meta.note).toContain('Shopify admin');
  });
});
