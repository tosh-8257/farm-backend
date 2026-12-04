/** Provider-neutral shapes. All provider payload parsing lives here. */
export interface ExternalVariant {
  externalProductId: string;
  externalVariantId: string;
  inventoryItemId: string | null;
  productName: string;
  description: string | null;
  category: string | null;
  sku: string | null;
  price: number;
  /** Null when the store does not track stock for this variant. */
  stock: number | null;
  imageUrl: string | null;
  active: boolean;
}

export interface ExternalOrderLine {
  externalVariantId: string;
  quantity: number;
  sku: string | null;
  title: string | null;
  price: number | null;
}

export interface ExternalOrder {
  externalOrderId: string;
  orderNumber: string | null;
  currency: string | null;
  total: number | null;
  lines: ExternalOrderLine[];
}

type Json = Record<string, unknown>;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== ''
    ? v.trim()
    : typeof v === 'number' && Number.isFinite(v)
      ? String(v)
      : null;

const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const obj = (v: unknown): Json =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function plainText(html: unknown, max = 5000): string | null {
  const raw = str(html);
  if (!raw) return null;
  const text = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function httpsOrNull(v: unknown): string | null {
  const s = str(v);
  if (!s || s.length > 500) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.username && !u.password
      ? u.toString()
      : null;
  } catch {
    return null;
  }
}

export function shopifyGid(kind: string, id: unknown): string | null {
  const s = str(id);
  if (!s) return null;
  return s.startsWith('gid://') ? s : `gid://shopify/${kind}/${s}`;
}

/** Shopify GraphQL `products.nodes` -> variants. */
export function mapShopifyProducts(nodes: unknown[]): ExternalVariant[] {
  const out: ExternalVariant[] = [];
  for (const raw of nodes) {
    const p = obj(raw);
    const productId = str(p.id);
    const title = str(p.title);
    if (!productId || !title) continue;
    const productImage = httpsOrNull(obj(p.featuredImage).url);
    const status = (str(p.status) ?? 'ACTIVE').toUpperCase();
    for (const rawVariant of arr(obj(p.variants).nodes)) {
      const v = obj(rawVariant);
      const variantId = str(v.id);
      const price = num(v.price);
      if (!variantId || price == null || price <= 0) continue;
      const item = obj(v.inventoryItem);
      const tracked = item.tracked !== false;
      const variantTitle = str(v.title);
      out.push({
        externalProductId: productId,
        externalVariantId: variantId,
        inventoryItemId: str(item.id),
        productName:
          variantTitle && variantTitle !== 'Default Title'
            ? `${title} - ${variantTitle}`.slice(0, 255)
            : title.slice(0, 255),
        description: plainText(p.descriptionHtml),
        category: str(p.productType)?.slice(0, 80) ?? null,
        sku: str(v.sku)?.slice(0, 64) ?? null,
        price,
        stock: tracked
          ? Math.max(0, Math.floor(num(v.inventoryQuantity) ?? 0))
          : null,
        imageUrl: httpsOrNull(obj(v.image).url) ?? productImage,
        active: status === 'ACTIVE',
      });
    }
  }
  return out;
}

/** WooCommerce product (and its variations when variable) -> variants. */
export function mapWooProduct(
  product: unknown,
  variations: unknown[] = [],
): ExternalVariant[] {
  const p = obj(product);
  const productId = str(p.id);
  const name = str(p.name);
  if (!productId || !name) return [];
  const category = str(obj(arr(p.categories)[0]).name);
  const image = httpsOrNull(obj(arr(p.images)[0]).src);
  const active = str(p.status) === 'publish';
  const description =
    plainText(p.description) ?? plainText(p.short_description);
  const stockOf = (row: Json) =>
    row.manage_stock === true
      ? Math.max(0, Math.floor(num(row.stock_quantity) ?? 0))
      : null;
  if (str(p.type) === 'variable') {
    const out: ExternalVariant[] = [];
    for (const raw of variations) {
      const v = obj(raw);
      const id = str(v.id);
      const price = num(v.price) ?? num(v.regular_price);
      if (!id || price == null || price <= 0) continue;
      const attrs = arr(v.attributes)
        .map((a) => str(obj(a).option))
        .filter((x): x is string => Boolean(x))
        .join(' / ');
      out.push({
        externalProductId: productId,
        externalVariantId: `v${id}`,
        inventoryItemId: null,
        productName: (attrs ? `${name} - ${attrs}` : name).slice(0, 255),
        description,
        category: category?.slice(0, 80) ?? null,
        sku: str(v.sku)?.slice(0, 64) ?? null,
        price,
        stock: stockOf(v),
        imageUrl: httpsOrNull(obj(v.image).src) ?? image,
        active: active && str(v.status) !== 'private',
      });
    }
    return out;
  }
  const price = num(p.price) ?? num(p.regular_price);
  if (price == null || price <= 0) return [];
  return [
    {
      externalProductId: productId,
      externalVariantId: `p${productId}`,
      inventoryItemId: null,
      productName: name.slice(0, 255),
      description,
      category: category?.slice(0, 80) ?? null,
      sku: str(p.sku)?.slice(0, 64) ?? null,
      price,
      stock: stockOf(p),
      imageUrl: image,
      active,
    },
  ];
}

/** Shopify `orders/create` webhook body (REST shape). */
export function mapShopifyOrder(body: unknown): ExternalOrder | null {
  const o = obj(body);
  const id = str(o.id);
  if (!id) return null;
  const lines: ExternalOrderLine[] = [];
  for (const raw of arr(o.line_items)) {
    const l = obj(raw);
    const variant = shopifyGid('ProductVariant', l.variant_id);
    const qty = Math.floor(num(l.quantity) ?? 0);
    if (!variant || qty <= 0) continue;
    lines.push({
      externalVariantId: variant,
      quantity: qty,
      sku: str(l.sku),
      title: str(l.title),
      price: num(l.price),
    });
  }
  return {
    externalOrderId: id,
    orderNumber: str(o.name) ?? str(o.order_number),
    currency: str(o.currency)?.slice(0, 5) ?? null,
    total: num(o.total_price),
    lines,
  };
}

/** WooCommerce `order.created` webhook body. */
export function mapWooOrder(body: unknown): ExternalOrder | null {
  const o = obj(body);
  const id = str(o.id);
  if (!id) return null;
  const lines: ExternalOrderLine[] = [];
  for (const raw of arr(o.line_items)) {
    const l = obj(raw);
    const variation = num(l.variation_id);
    const product = str(l.product_id);
    const ext =
      variation && variation > 0
        ? `v${variation}`
        : product
          ? `p${product}`
          : null;
    const qty = Math.floor(num(l.quantity) ?? 0);
    if (!ext || qty <= 0) continue;
    lines.push({
      externalVariantId: ext,
      quantity: qty,
      sku: str(l.sku),
      title: str(l.name),
      price: num(l.price),
    });
  }
  return {
    externalOrderId: id,
    orderNumber: str(o.number),
    currency: str(o.currency)?.slice(0, 5) ?? null,
    total: num(o.total),
    lines,
  };
}

/**
 * Two-way stock merge. `last` is the value both sides agreed on at the
 * previous sync. FARM-side sales since then (farm - last) are applied on top
 * of the store's current count, and the result is written to both sides.
 */
export function mergeStock(input: {
  external: number | null;
  farm: number;
  last: number;
  reserved?: number;
}) {
  if (input.external == null) {
    return { farm: input.farm, store: null, pushToStore: false };
  }
  const farmDelta = input.farm - input.last;
  const next = Math.max(0, input.external + farmDelta);
  const farm = Math.max(next, input.reserved ?? 0);
  return { farm, store: next, pushToStore: next !== input.external };
}
