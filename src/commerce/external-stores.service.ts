import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { CurrencyConversionService } from '../currency/currency-conversion.service';
import { EcosystemNotifyService } from '../notifications/ecosystem-notify.service';
import {
  shopifyConfig,
  StorePlatform,
  storeEnabled,
  storeFlag,
  syncLimit,
  wooConfig,
} from './stores/store-config';
import {
  newNonce,
  normalizeShopDomain,
  redact,
  openSecret,
  sealSecret,
  sha256Hex,
  verifyBodySignature,
  verifyShopifyQuery,
} from './stores/store-security';
import {
  ExternalOrder,
  ExternalVariant,
  mapShopifyOrder,
  mapShopifyProducts,
  mapWooOrder,
  mapWooProduct,
  mergeStock,
  shopifyGid,
} from './stores/store-mapping';
import { ShopifyClient } from './stores/shopify.client';
import {
  normalizeStoreUrl,
  WooCommerceClient,
  WooCredentials,
} from './stores/woocommerce.client';
import { StoreProviderError } from './stores/provider-error';

export type { StorePlatform } from './stores/store-config';
export { storeFlag } from './stores/store-config';

type Connection = Prisma.external_store_connectionsGetPayload<object>;
type Headers = Record<string, string | string[] | undefined>;
type Tx = Prisma.TransactionClient | PrismaService;

const OAUTH_WINDOW_MS = 30 * 60 * 1000;
const CALLBACK_SKEW_S = 10 * 60;

function header(headers: Headers, name: string) {
  const v = headers[name.toLowerCase()];
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? '';
}

function isUnique(e: unknown) {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
  );
}

/** Scopes Shopify granted. `write_x` implies `read_x`. */
export function missingScopes(requested: string, granted: string) {
  const have = new Set(
    granted
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return requested
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter(
      (s) =>
        !have.has(s) &&
        !(s.startsWith('read_') && have.has(`write_${s.slice(5)}`)),
    );
}

/** Connection fields that are safe to return. Secrets and nonces never leave. */
export function publicConnection(row: Connection) {
  return {
    id: row.id,
    platform: row.platform,
    shop_domain: row.shop_domain,
    status: row.status,
    currency: row.currency ?? null,
    last_synced_at: row.last_synced_at ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
  };
}

/**
 * Shopify (OAuth app) and WooCommerce (REST keys) store connections.
 * External orders were paid on the external store, so they never move FARM
 * money. They are recorded once, adjust stock, and track fulfilment.
 */
@Injectable()
export class ExternalStoresService {
  private readonly logger = new Logger(ExternalStoresService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly shopify: ShopifyClient = new ShopifyClient(),
    @Optional()
    private readonly woo: WooCommerceClient = new WooCommerceClient(),
    @Optional() private readonly fx?: CurrencyConversionService,
    @Optional() private readonly notify?: EcosystemNotifyService,
  ) {}

  private requireEnabled(platform: StorePlatform) {
    if (!storeEnabled(platform))
      throw new ServiceUnavailableException(
        `${platform === 'shopify' ? 'Shopify' : 'WooCommerce'} is switched off (${storeFlag(platform)}).`,
      );
  }

  async list(businessId: string) {
    const rows = await this.prisma.external_store_connections.findMany({
      where: { business_id: businessId },
      orderBy: { created_at: 'desc' },
    });
    const counts = await Promise.all(
      rows.map((row) =>
        Promise.all([
          this.prisma.external_store_products.count({
            where: { connection_id: row.id },
          }),
          this.prisma.external_store_orders.count({
            where: { connection_id: row.id },
          }),
        ]),
      ),
    );
    const flags = {
      shopify: storeEnabled('shopify'),
      woocommerce: storeEnabled('woocommerce'),
      shopify_configured: shopifyConfig().configured,
      woocommerce_configured: wooConfig().configured,
    };
    // The global response wrapper keeps only data, message and meta, so the
    // app reads the switches from meta.flags.
    return {
      data: rows.map((row, i) => ({
        ...publicConnection(row),
        products: counts[i][0],
        orders: counts[i][1],
      })),
      flags,
      meta: { flags },
    };
  }

  /** Single entry point used by POST /business/stores. */
  async connect(
    businessId: string,
    userId: string,
    platform: StorePlatform,
    input: {
      shopDomain: string;
      consumerKey?: string;
      consumerSecret?: string;
    },
  ) {
    if (platform === 'shopify')
      return this.startShopifyInstall(businessId, userId, input.shopDomain);
    if (platform === 'woocommerce')
      return this.connectWoo(businessId, userId, {
        storeUrl: input.shopDomain,
        consumerKey: input.consumerKey ?? '',
        consumerSecret: input.consumerSecret ?? '',
      });
    throw new BadRequestException('Platform must be shopify or woocommerce');
  }

  // ---------------------------------------------------------------- Shopify

  async startShopifyInstall(businessId: string, userId: string, raw: string) {
    this.requireEnabled('shopify');
    const cfg = shopifyConfig();
    if (!cfg.configured)
      throw new ServiceUnavailableException(
        'Shopify app keys are not set on the server yet.',
      );
    const shop = normalizeShopDomain(raw);
    if (!shop)
      throw new BadRequestException(
        'Enter your Shopify store address, like mystore.myshopify.com',
      );
    const taken = await this.prisma.external_store_connections.findFirst({
      where: {
        platform: 'shopify',
        shop_domain: shop,
        status: 'connected',
        NOT: { business_id: businessId },
      },
    });
    if (taken)
      throw new ConflictException(
        'This Shopify store is already connected to another FARM business.',
      );
    const nonce = newNonce();
    const row = await this.prisma.external_store_connections.upsert({
      where: {
        business_id_platform_shop_domain: {
          business_id: businessId,
          platform: 'shopify',
          shop_domain: shop,
        },
      },
      create: {
        business_id: businessId,
        platform: 'shopify',
        shop_domain: shop,
        status: 'pending',
        connected_by: userId,
        oauth_nonce: sha256Hex(nonce),
      },
      update: {
        // A reconnect keeps the old token working until the new one lands.
        oauth_nonce: sha256Hex(nonce),
        connected_by: userId,
        updated_at: new Date(),
      },
    });
    const url = new URL(`https://${shop}/admin/oauth/authorize`);
    url.searchParams.set('client_id', cfg.apiKey);
    url.searchParams.set('scope', cfg.scopes);
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('state', `${row.id}.${nonce}`);
    return {
      connection: publicConnection(row),
      install_url: url.toString(),
      enabled: true,
      verified: false as const,
      note: 'Open the install link, approve the app in Shopify, then come back and tap Sync now.',
    };
  }

  /** Returns where to send the browser next. Never throws to the browser. */
  async completeShopifyInstall(
    query: Record<string, string | string[] | undefined>,
  ): Promise<{ redirect: string; ok: boolean; reason?: string }> {
    const cfg = shopifyConfig();
    const back = (ok: boolean, reason?: string) => {
      const u = new URL(cfg.returnUrl);
      u.searchParams.set('store_connect', 'shopify');
      u.searchParams.set('status', ok ? 'connected' : 'error');
      if (reason) u.searchParams.set('reason', reason);
      return { redirect: u.toString(), ok, reason };
    };
    try {
      if (!cfg.enabled || !cfg.configured) return back(false, 'disabled');
      if (!verifyShopifyQuery(cfg.apiSecret, query))
        return back(false, 'signature');
      const get = (k: string) => (typeof query[k] === 'string' ? query[k] : '');
      const shop = normalizeShopDomain(get('shop'));
      const code = get('code');
      const [connectionId, nonce] = get('state').split('.');
      const ts = Number(get('timestamp'));
      if (!shop || !code || !connectionId || !nonce)
        return back(false, 'request');
      if (
        !Number.isFinite(ts) ||
        Math.abs(Date.now() / 1000 - ts) > CALLBACK_SKEW_S
      )
        return back(false, 'expired');
      const row = await this.prisma.external_store_connections.findUnique({
        where: { id: connectionId },
      });
      if (
        !row ||
        row.platform !== 'shopify' ||
        row.shop_domain !== shop ||
        !row.oauth_nonce ||
        row.oauth_nonce !== sha256Hex(nonce) ||
        Date.now() - row.updated_at.getTime() > OAUTH_WINDOW_MS
      )
        return back(false, 'state');
      // Single use: burn the nonce before the network call.
      const burned = await this.prisma.external_store_connections.updateMany({
        where: { id: row.id, oauth_nonce: row.oauth_nonce },
        data: { oauth_nonce: null },
      });
      if (!burned.count) return back(false, 'state');
      const token = await this.shopify.exchangeCode(shop, code);
      const missing = missingScopes(cfg.scopes, token.scope);
      if (missing.length) {
        await this.prisma.external_store_connections.update({
          where: { id: row.id },
          data: {
            status: 'error',
            last_error: `Missing Shopify permissions: ${missing.join(', ')}`,
          },
        });
        return back(false, 'scopes');
      }
      let currency: string | null = null;
      let locationId: string | null = null;
      let lastError: string | null = null;
      try {
        const info = await this.shopify.shopInfo(shop, token.accessToken);
        currency = info.currency;
        locationId = info.locationId;
        const hooks = await this.shopify.registerWebhooks(
          shop,
          token.accessToken,
          cfg.webhookUrl,
        );
        if (hooks.failed.length)
          lastError = `Webhook setup failed for ${hooks.failed.join(', ')}`;
      } catch (e) {
        lastError = (e as Error).message;
      }
      await this.prisma.external_store_connections.update({
        where: { id: row.id },
        data: {
          status: 'connected',
          access_token_enc: sealSecret(token.accessToken),
          scopes: token.scope.slice(0, 500),
          currency: currency?.slice(0, 5) ?? null,
          location_id: locationId,
          last_error: lastError,
          uninstalled_at: null,
        },
      });
      return back(true);
    } catch (e) {
      this.logger.warn(
        `Shopify install failed: ${redact((e as Error).message)}`,
      );
      return back(false, 'provider');
    }
  }

  /** App URL opened from Shopify admin. Sends the merchant to FARM to finish. */
  launchRedirect(query: Record<string, string | string[] | undefined>) {
    const cfg = shopifyConfig();
    const u = new URL(cfg.returnUrl);
    u.searchParams.set('store_connect', 'shopify');
    if (cfg.configured && verifyShopifyQuery(cfg.apiSecret, query)) {
      const shop = normalizeShopDomain(
        typeof query.shop === 'string' ? query.shop : '',
      );
      if (shop) u.searchParams.set('shop', shop);
    }
    return u.toString();
  }

  // ------------------------------------------------------------ WooCommerce

  async connectWoo(
    businessId: string,
    userId: string,
    input: { storeUrl: string; consumerKey: string; consumerSecret: string },
  ) {
    this.requireEnabled('woocommerce');
    const cfg = wooConfig();
    if (!cfg.configured)
      throw new ServiceUnavailableException(
        'The server public URL is not set, so WooCommerce cannot send webhooks.',
      );
    const key = input.consumerKey.trim();
    const secret = input.consumerSecret.trim();
    if (
      !/^ck_[A-Za-z0-9]{20,}$/.test(key) ||
      !/^cs_[A-Za-z0-9]{20,}$/.test(secret)
    )
      throw new BadRequestException(
        'Paste the WooCommerce consumer key (ck_...) and consumer secret (cs_...).',
      );
    let baseUrl: string;
    try {
      baseUrl = normalizeStoreUrl(input.storeUrl);
      await this.woo.assertPublic(baseUrl);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const domain =
      new URL(baseUrl).host + new URL(baseUrl).pathname.replace(/\/$/, '');
    const creds: WooCredentials = {
      baseUrl,
      consumerKey: key,
      consumerSecret: secret,
    };
    let currency: string | null;
    try {
      currency = await this.woo.currency(creds);
    } catch (e) {
      throw new BadRequestException(
        `Could not reach the WooCommerce API: ${(e as Error).message}`,
      );
    }
    const webhookSecret = newNonce();
    const row = await this.prisma.external_store_connections.upsert({
      where: {
        business_id_platform_shop_domain: {
          business_id: businessId,
          platform: 'woocommerce',
          shop_domain: domain.slice(0, 255),
        },
      },
      create: {
        business_id: businessId,
        platform: 'woocommerce',
        shop_domain: domain.slice(0, 255),
        status: 'pending',
        connected_by: userId,
      },
      update: { status: 'pending', connected_by: userId },
    });
    try {
      await this.woo.createWebhook(
        creds,
        'order.created',
        cfg.webhookUrl(row.id),
        webhookSecret,
      );
    } catch (e) {
      await this.prisma.external_store_connections.update({
        where: { id: row.id },
        data: {
          status: 'error',
          last_error:
            'Webhook setup failed. The key needs Read/Write permission.',
        },
      });
      throw new BadRequestException(
        `WooCommerce webhook setup failed (${(e as Error).message}). Create the key with Read/Write permission.`,
      );
    }
    const saved = await this.prisma.external_store_connections.update({
      where: { id: row.id },
      data: {
        status: 'connected',
        consumer_key_enc: sealSecret(key),
        consumer_secret_enc: sealSecret(secret),
        webhook_secret_enc: sealSecret(webhookSecret),
        currency: currency?.slice(0, 5) ?? null,
        last_error: null,
        uninstalled_at: null,
      },
    });
    return {
      connection: publicConnection(saved),
      enabled: true,
      verified: true as const,
      note: 'WooCommerce is connected. Tap Sync now to import products.',
    };
  }

  private wooCreds(row: Connection): WooCredentials {
    return {
      baseUrl: `https://${row.shop_domain}`,
      consumerKey: openSecret(row.consumer_key_enc),
      consumerSecret: openSecret(row.consumer_secret_enc),
    };
  }

  // ------------------------------------------------------------------ Sync

  private async ownConnection(businessId: string, connectionId: string) {
    const row = await this.prisma.external_store_connections.findFirst({
      where: { id: connectionId, business_id: businessId },
    });
    if (!row) throw new NotFoundException('Connection not found');
    return row;
  }

  private async supplierFor(row: Connection) {
    const supplier = await this.prisma.supplier_profiles.findFirst({
      where: {
        OR: [
          ...(row.connected_by ? [{ user_id: row.connected_by }] : []),
          { business_id: row.business_id },
        ],
      },
    });
    if (!supplier)
      throw new BadRequestException(
        'Set up a supplier profile in the Merchant Portal first. Imported products are added to it.',
      );
    if (['rejected', 'suspended'].includes(supplier.status))
      throw new ForbiddenException('This supplier cannot add products');
    return supplier;
  }

  /** Store price -> FARM (1 FARM = 1 KES at the default rate). */
  async toFarm(amount: number, currency: string | null) {
    const code = (currency ?? 'KES').toUpperCase();
    if (code === 'KES') {
      const farmKes = this.fx ? await this.fx.farmToKes(1) : 1;
      return farmKes > 0 ? Math.round((amount / farmKes) * 1e8) / 1e8 : null;
    }
    if (code === 'USD' && this.fx) return this.fx.usdToFarm(amount);
    return null;
  }

  async sync(businessId: string, connectionId: string) {
    const row = await this.ownConnection(businessId, connectionId);
    const platform = row.platform as StorePlatform;
    this.requireEnabled(platform);
    if (
      row.status !== 'connected' ||
      (!row.access_token_enc && !row.consumer_key_enc)
    ) {
      const reason = 'Finish connecting this store before syncing.';
      await this.prisma.external_store_sync_jobs.create({
        data: { connection_id: row.id, status: 'refused', reason },
      });
      throw new BadRequestException(reason);
    }
    const supplier = await this.supplierFor(row);
    try {
      const pulled = await this.pull(row);
      const result = await this.applyImport(row, supplier.id, pulled.variants);
      const pushed = await this.pushStock(row, result.pushes);
      const summary = {
        imported: result.created,
        updated: result.updated,
        skipped: result.skipped,
        stock_pushed: pushed.ok,
        stock_push_failed: pushed.failed,
        truncated: pulled.truncated,
      };
      await this.prisma.external_store_connections.update({
        where: { id: row.id },
        data: {
          last_synced_at: new Date(),
          last_error: pushed.error ?? null,
        },
      });
      await this.prisma.external_store_sync_jobs.create({
        data: {
          connection_id: row.id,
          status: 'completed',
          reason: JSON.stringify(summary).slice(0, 1000),
        },
      });
      return { data: summary, verified: true as const };
    } catch (e) {
      const message =
        e instanceof StoreProviderError ? e.message : 'Sync failed. Try again.';
      if (!(e instanceof StoreProviderError))
        this.logger.warn(`store sync failed: ${redact((e as Error).message)}`);
      await this.prisma.external_store_connections.update({
        where: { id: row.id },
        data: { last_error: message },
      });
      await this.prisma.external_store_sync_jobs.create({
        data: { connection_id: row.id, status: 'failed', reason: message },
      });
      if (
        e instanceof StoreProviderError &&
        (e.status === 401 || e.status === 403)
      ) {
        await this.prisma.external_store_connections.update({
          where: { id: row.id },
          data: { status: 'error' },
        });
      }
      throw new ServiceUnavailableException(message);
    }
  }

  private async pull(row: Connection) {
    const limit = syncLimit();
    if (row.platform === 'shopify') {
      const token = openSecret(row.access_token_enc);
      const res = await this.shopify.products(row.shop_domain, token, limit);
      return {
        variants: mapShopifyProducts(res.nodes).slice(0, limit),
        truncated: res.truncated,
      };
    }
    const creds = this.wooCreds(row);
    await this.woo.assertPublic(creds.baseUrl);
    const res = await this.woo.products(creds, limit);
    const variants = res.items.flatMap((x) =>
      mapWooProduct(x.product, x.variations),
    );
    return { variants: variants.slice(0, limit), truncated: res.truncated };
  }

  /** Writes external variants into the FARM supplier catalogue. */
  async applyImport(
    row: Connection,
    supplierId: string,
    variants: ExternalVariant[],
  ) {
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const pushes: {
      mappingId: string;
      variantId: string;
      externalProductId: string;
      externalVariantId: string;
      inventoryItemId: string | null;
      quantity: number;
    }[] = [];
    const productIds = new Map<string, string>();
    for (const ext of variants) {
      const price = await this.toFarm(ext.price, row.currency);
      if (price == null || !(price > 0)) {
        skipped++;
        continue;
      }
      const mapping = await this.prisma.external_store_products.findUnique({
        where: {
          connection_id_external_variant_id: {
            connection_id: row.id,
            external_variant_id: ext.externalVariantId,
          },
        },
      });
      if (mapping) {
        const variant = await this.prisma.product_variants.findUnique({
          where: { id: mapping.variant_id },
        });
        if (!variant) {
          skipped++;
          continue;
        }
        productIds.set(ext.externalProductId, variant.product_id);
        const merged = mergeStock({
          external: ext.stock,
          farm: variant.stock,
          last: mapping.last_synced_stock,
          reserved: variant.reserved,
        });
        await this.prisma.supplier_products.update({
          where: { id: variant.product_id },
          data: {
            name: ext.productName,
            description: ext.description,
            category: ext.category,
            ...(ext.active ? {} : { status: 'draft' }),
          },
        });
        await this.prisma.product_variants.update({
          where: { id: variant.id },
          data: {
            wholesale_price: price,
            stock: merged.farm,
            image_url: ext.imageUrl,
          },
        });
        if (merged.pushToStore && merged.store != null) {
          pushes.push({
            mappingId: mapping.id,
            variantId: variant.id,
            externalProductId: ext.externalProductId,
            externalVariantId: ext.externalVariantId,
            inventoryItemId: ext.inventoryItemId ?? mapping.inventory_item_id,
            quantity: merged.store,
          });
        } else {
          await this.prisma.external_store_products.update({
            where: { id: mapping.id },
            data: {
              last_synced_stock: merged.store ?? merged.farm,
              inventory_item_id: ext.inventoryItemId,
            },
          });
        }
        updated++;
        continue;
      }
      let productId = productIds.get(ext.externalProductId);
      if (!productId) {
        const sibling = await this.prisma.external_store_products.findFirst({
          where: {
            connection_id: row.id,
            external_product_id: ext.externalProductId,
          },
        });
        if (sibling) {
          const v = await this.prisma.product_variants.findUnique({
            where: { id: sibling.variant_id },
          });
          productId = v?.product_id;
        }
      }
      if (!productId) {
        const product = await this.prisma.supplier_products.create({
          data: {
            supplier_id: supplierId,
            name: ext.productName,
            category: ext.category,
            description: ext.description,
            // Imported items are drafts. The supplier reviews, then publishes.
            status: 'draft',
          },
        });
        productId = product.id;
      }
      productIds.set(ext.externalProductId, productId);
      const stock = Math.max(0, ext.stock ?? 0);
      const baseSku = (
        ext.sku ??
        `${row.platform.slice(0, 4)}-${ext.externalVariantId.split('/').pop()}`
      ).slice(0, 60);
      let variant: { id: string } | null = null;
      for (let attempt = 0; attempt < 3 && !variant; attempt++) {
        const sku = attempt ? `${baseSku}-${attempt + 1}` : baseSku;
        try {
          variant = await this.prisma.product_variants.create({
            data: {
              product_id: productId,
              sku,
              wholesale_price: price,
              stock,
              image_url: ext.imageUrl,
            },
          });
        } catch (e) {
          if (!isUnique(e)) throw e;
        }
      }
      if (!variant) {
        skipped++;
        continue;
      }
      try {
        await this.prisma.external_store_products.create({
          data: {
            connection_id: row.id,
            external_product_id: ext.externalProductId,
            external_variant_id: ext.externalVariantId,
            inventory_item_id: ext.inventoryItemId,
            variant_id: variant.id,
            last_synced_stock: stock,
          },
        });
        created++;
      } catch (e) {
        if (!isUnique(e)) throw e;
        // A parallel sync mapped it first. Drop our duplicate variant.
        await this.prisma.product_variants.delete({
          where: { id: variant.id },
        });
        skipped++;
      }
    }
    return { created, updated, skipped, pushes };
  }

  private async pushStock(
    row: Connection,
    pushes: Awaited<ReturnType<ExternalStoresService['applyImport']>>['pushes'],
  ) {
    let ok = 0;
    let failed = 0;
    let error: string | undefined;
    const done: typeof pushes = [];
    if (row.platform === 'shopify') {
      const items = pushes.filter((p) => p.inventoryItemId);
      failed += pushes.length - items.length;
      if (items.length && row.location_id) {
        try {
          await this.shopify.setInventory(
            row.shop_domain,
            openSecret(row.access_token_enc),
            row.location_id,
            items.map((p) => ({
              inventoryItemId: p.inventoryItemId as string,
              quantity: p.quantity,
            })),
          );
          done.push(...items);
        } catch (e) {
          failed += items.length;
          error = (e as Error).message;
        }
      } else if (items.length) {
        failed += items.length;
        error = 'Shopify has no location for stock updates.';
      }
    } else {
      const creds = this.wooCreds(row);
      for (const p of pushes) {
        try {
          await this.woo.setStock(
            creds,
            p.externalProductId,
            p.externalVariantId,
            p.quantity,
          );
          done.push(p);
        } catch (e) {
          failed++;
          error = (e as Error).message;
        }
      }
    }
    for (const p of done) {
      await this.prisma.external_store_products.update({
        where: { id: p.mappingId },
        data: { last_synced_stock: p.quantity },
      });
      ok++;
    }
    return { ok, failed, error };
  }

  // ---------------------------------------------------------------- Orders

  async listOrders(businessId: string, connectionId: string) {
    const row = await this.ownConnection(businessId, connectionId);
    const orders = await this.prisma.external_store_orders.findMany({
      where: { connection_id: row.id },
      orderBy: { created_at: 'desc' },
      take: 50,
    });
    return {
      data: orders.map((o) => ({
        id: o.id,
        external_order_id: o.external_order_id,
        order_number: o.order_number,
        status: o.status,
        currency: o.currency,
        total: o.total == null ? null : Number(o.total),
        items: o.items,
        tracking: o.tracking,
        fulfilled_at: o.fulfilled_at,
        created_at: o.created_at,
      })),
    };
  }

  async fulfil(
    businessId: string,
    connectionId: string,
    orderId: string,
    tracking: { number: string; company?: string; url?: string },
  ) {
    const row = await this.ownConnection(businessId, connectionId);
    this.requireEnabled(row.platform as StorePlatform);
    const number = tracking.number?.trim();
    if (!number) throw new BadRequestException('A tracking number is required');
    if (tracking.url && !/^https:\/\//.test(tracking.url))
      throw new BadRequestException('Tracking link must be https');
    const order = await this.prisma.external_store_orders.findFirst({
      where: { id: orderId, connection_id: row.id },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status === 'fulfilled')
      return { replayed: true, data: { status: 'fulfilled' } };
    const claim = await this.prisma.external_store_orders.updateMany({
      where: { id: order.id, status: 'received' },
      data: { status: 'fulfilling' },
    });
    if (!claim.count)
      throw new ConflictException('This order is already being fulfilled');
    try {
      if (row.platform === 'shopify') {
        await this.shopify.fulfil(
          row.shop_domain,
          openSecret(row.access_token_enc),
          shopifyGid('Order', order.external_order_id) as string,
          { ...tracking, number },
        );
      } else {
        await this.woo.completeOrder(
          this.wooCreds(row),
          order.external_order_id,
          {
            ...tracking,
            number,
          },
        );
      }
    } catch (e) {
      await this.prisma.external_store_orders.update({
        where: { id: order.id },
        data: { status: 'received' },
      });
      throw new ServiceUnavailableException((e as Error).message);
    }
    await this.prisma.external_store_orders.update({
      where: { id: order.id },
      data: { status: 'fulfilled', tracking: number, fulfilled_at: new Date() },
    });
    return { replayed: false, data: { status: 'fulfilled' } };
  }

  async disconnect(businessId: string, connectionId: string) {
    const row = await this.ownConnection(businessId, connectionId);
    await this.prisma.external_store_connections.update({
      where: { id: row.id },
      data: {
        status: 'disconnected',
        access_token_enc: null,
        consumer_key_enc: null,
        consumer_secret_enc: null,
        webhook_secret_enc: null,
        oauth_nonce: null,
      },
    });
    const note =
      row.platform === 'shopify'
        ? 'Also remove the FARM app in your Shopify admin under Settings > Apps.'
        : 'Also delete the FARM key and webhook in WooCommerce > Settings > Advanced.';
    // meta survives the global response wrapper; a top-level note does not.
    return { data: { status: 'disconnected' }, note, meta: { note } };
  }

  /**
   * Records one external order and lowers FARM stock for mapped variants.
   * Runs inside the caller's transaction. A repeated order id is a no-op.
   */
  async recordOrder(tx: Tx, row: Connection, order: ExternalOrder) {
    try {
      await tx.external_store_orders.create({
        data: {
          connection_id: row.id,
          external_order_id: order.externalOrderId,
          order_number: order.orderNumber,
          currency: order.currency,
          total: order.total,
          items: order.lines.map((l) => ({
            external_variant_id: l.externalVariantId,
            quantity: l.quantity,
            sku: l.sku,
            title: l.title,
            price: l.price,
          })),
        },
      });
    } catch (e) {
      if (isUnique(e)) return { duplicate: true, stock_lowered: 0 };
      throw e;
    }
    let lowered = 0;
    for (const line of order.lines) {
      const mapping = await tx.external_store_products.findUnique({
        where: {
          connection_id_external_variant_id: {
            connection_id: row.id,
            external_variant_id: line.externalVariantId,
          },
        },
      });
      if (!mapping) continue;
      const variant = await tx.product_variants.findUnique({
        where: { id: mapping.variant_id },
      });
      if (!variant) continue;
      await tx.product_variants.update({
        where: { id: variant.id },
        data: {
          stock: Math.max(variant.reserved, variant.stock - line.quantity),
        },
      });
      // The store lowered its count too, so the agreed baseline moves with it.
      await tx.external_store_products.update({
        where: { id: mapping.id },
        data: {
          last_synced_stock: Math.max(
            0,
            mapping.last_synced_stock - line.quantity,
          ),
        },
      });
      lowered++;
    }
    return { duplicate: false, stock_lowered: lowered };
  }

  /** Inserts the delivery key. False means this delivery was already handled. */
  private async claimEvent(
    tx: Tx,
    platform: StorePlatform,
    key: string,
    topic: string,
    shop: string,
  ) {
    try {
      await tx.external_store_webhook_events.create({
        data: {
          platform,
          event_key: key.slice(0, 200),
          topic: topic.slice(0, 80),
          shop_domain: shop.slice(0, 255),
        },
      });
      return true;
    } catch (e) {
      if (isUnique(e)) return false;
      throw e;
    }
  }

  async handleShopifyWebhook(
    headers: Headers,
    rawBody: string | undefined,
    body: unknown,
  ) {
    const cfg = shopifyConfig();
    if (
      !cfg.apiSecret ||
      !verifyBodySignature(
        cfg.apiSecret,
        rawBody,
        headers['x-shopify-hmac-sha256'],
      )
    )
      throw new UnauthorizedException('Invalid Shopify signature');
    const topic = header(headers, 'x-shopify-topic');
    const shop =
      normalizeShopDomain(header(headers, 'x-shopify-shop-domain')) ?? '';
    const deliveryId =
      header(headers, 'x-shopify-webhook-id') ||
      header(headers, 'x-shopify-event-id') ||
      `${topic}:${sha256Hex(rawBody ?? '')}`;
    if (!shop) return { ok: true, ignored: 'shop' };

    if (topic === 'customers/data_request' || topic === 'customers/redact') {
      // FARM keeps no Shopify customer data: orders hold items and totals only.
      return { ok: true, customer_data_held: false };
    }
    if (topic === 'shop/redact') {
      await this.prisma.external_store_connections.deleteMany({
        where: { platform: 'shopify', shop_domain: shop },
      });
      await this.prisma.external_store_webhook_events.deleteMany({
        where: { platform: 'shopify', shop_domain: shop },
      });
      return { ok: true, redacted: true };
    }

    return this.prisma.$transaction(async (tx) => {
      const fresh = await this.claimEvent(
        tx,
        'shopify',
        deliveryId,
        topic,
        shop,
      );
      if (!fresh) return { ok: true, duplicate: true };
      if (topic === 'app/uninstalled') {
        const rows = await tx.external_store_connections.findMany({
          where: { platform: 'shopify', shop_domain: shop },
        });
        await tx.external_store_connections.updateMany({
          where: { platform: 'shopify', shop_domain: shop },
          data: {
            status: 'uninstalled',
            access_token_enc: null,
            uninstalled_at: new Date(),
          },
        });
        // Imported items cannot stay in sync, so they go back to draft.
        const ids = rows.map((r) => r.id);
        if (ids.length) {
          const maps = await tx.external_store_products.findMany({
            where: { connection_id: { in: ids } },
            select: { variant_id: true },
          });
          const variants = await tx.product_variants.findMany({
            where: { id: { in: maps.map((m) => m.variant_id) } },
            select: { product_id: true },
          });
          await tx.supplier_products.updateMany({
            where: {
              id: { in: [...new Set(variants.map((v) => v.product_id))] },
            },
            data: { status: 'draft' },
          });
        }
        return { ok: true, uninstalled: rows.length };
      }
      if (topic === 'orders/create') {
        if (!storeEnabled('shopify')) return { ok: true, ignored: 'disabled' };
        const order = mapShopifyOrder(body);
        if (!order) return { ok: true, ignored: 'payload' };
        const row = await tx.external_store_connections.findFirst({
          where: {
            platform: 'shopify',
            shop_domain: shop,
            status: 'connected',
          },
        });
        if (!row) return { ok: true, ignored: 'connection' };
        const res = await this.recordOrder(tx, row, order);
        if (!res.duplicate) this.notifyOrder(row, order);
        return { ok: true, ...res };
      }
      return { ok: true, ignored: 'topic' };
    });
  }

  async handleWooWebhook(
    connectionId: string,
    headers: Headers,
    rawBody: string | undefined,
    body: unknown,
  ) {
    const topic = header(headers, 'x-wc-webhook-topic');
    const signature = headers['x-wc-webhook-signature'];
    // WooCommerce sends an unsigned `webhook_id=N` ping when a hook is created.
    if (!topic && !signature) return { ok: true, ping: true };
    const row = await this.prisma.external_store_connections.findFirst({
      where: { id: connectionId, platform: 'woocommerce' },
    });
    const secret = row?.webhook_secret_enc
      ? openSecret(row.webhook_secret_enc)
      : '';
    if (!row || !secret || !verifyBodySignature(secret, rawBody, signature))
      throw new UnauthorizedException('Invalid WooCommerce signature');
    if (row.status !== 'connected') return { ok: true, ignored: 'connection' };
    if (!storeEnabled('woocommerce')) return { ok: true, ignored: 'disabled' };
    const deliveryId =
      header(headers, 'x-wc-webhook-delivery-id') || sha256Hex(rawBody ?? '');
    return this.prisma.$transaction(async (tx) => {
      const fresh = await this.claimEvent(
        tx,
        'woocommerce',
        `${row.id}:${deliveryId}`,
        topic,
        row.shop_domain,
      );
      if (!fresh) return { ok: true, duplicate: true };
      if (topic !== 'order.created') return { ok: true, ignored: 'topic' };
      const order = mapWooOrder(body);
      if (!order) return { ok: true, ignored: 'payload' };
      const res = await this.recordOrder(tx, row, order);
      if (!res.duplicate) this.notifyOrder(row, order);
      return { ok: true, ...res };
    });
  }

  private notifyOrder(row: Connection, order: ExternalOrder) {
    const name = row.platform === 'shopify' ? 'Shopify' : 'WooCommerce';
    this.notify
      ?.once(
        row.connected_by,
        `store-order:${row.id}:${order.externalOrderId}`,
        `New ${name} order`,
        `Order ${order.orderNumber ?? order.externalOrderId} came in from ${row.shop_domain}.`,
      )
      .catch(() => undefined);
  }
}
