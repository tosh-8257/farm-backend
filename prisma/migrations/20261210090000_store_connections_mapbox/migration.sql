-- Shopify / WooCommerce store connections and Mapbox route data. Additive only.
ALTER TABLE "external_store_connections"
  ADD COLUMN IF NOT EXISTS "connected_by" UUID,
  ADD COLUMN IF NOT EXISTS "access_token_enc" TEXT,
  ADD COLUMN IF NOT EXISTS "consumer_key_enc" TEXT,
  ADD COLUMN IF NOT EXISTS "consumer_secret_enc" TEXT,
  ADD COLUMN IF NOT EXISTS "webhook_secret_enc" TEXT,
  ADD COLUMN IF NOT EXISTS "scopes" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "oauth_nonce" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "location_id" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "currency" VARCHAR(5),
  ADD COLUMN IF NOT EXISTS "last_synced_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "last_error" TEXT,
  ADD COLUMN IF NOT EXISTS "uninstalled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "external_store_connections_platform_shop_domain_idx"
  ON "external_store_connections"("platform", "shop_domain");

CREATE TABLE IF NOT EXISTS "external_store_products" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "connection_id" UUID NOT NULL,
  "external_product_id" VARCHAR(120) NOT NULL,
  "external_variant_id" VARCHAR(120) NOT NULL,
  "inventory_item_id" VARCHAR(120),
  "variant_id" UUID NOT NULL,
  "last_synced_stock" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "external_store_products_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "external_store_products_connection_id_fkey" FOREIGN KEY ("connection_id")
    REFERENCES "external_store_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "external_store_products_connection_id_external_variant_id_key"
  ON "external_store_products"("connection_id", "external_variant_id");
CREATE INDEX IF NOT EXISTS "external_store_products_variant_id_idx"
  ON "external_store_products"("variant_id");

CREATE TABLE IF NOT EXISTS "external_store_orders" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "connection_id" UUID NOT NULL,
  "external_order_id" VARCHAR(120) NOT NULL,
  "order_number" VARCHAR(60),
  "status" VARCHAR(20) NOT NULL DEFAULT 'received',
  "currency" VARCHAR(5),
  "total" DECIMAL(30,8),
  "items" JSONB NOT NULL,
  "tracking" TEXT,
  "fulfilled_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "external_store_orders_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "external_store_orders_connection_id_fkey" FOREIGN KEY ("connection_id")
    REFERENCES "external_store_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "external_store_orders_connection_id_external_order_id_key"
  ON "external_store_orders"("connection_id", "external_order_id");

CREATE TABLE IF NOT EXISTS "external_store_webhook_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "platform" VARCHAR(20) NOT NULL,
  "event_key" VARCHAR(200) NOT NULL,
  "topic" VARCHAR(80) NOT NULL,
  "shop_domain" VARCHAR(255) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "external_store_webhook_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "external_store_webhook_events_platform_event_key_key"
  ON "external_store_webhook_events"("platform", "event_key");

ALTER TABLE "cargo_rates" ADD COLUMN IF NOT EXISTS "per_km_farm" DECIMAL(30,8);

ALTER TABLE "cargo_shipments"
  ADD COLUMN IF NOT EXISTS "pickup_lat" DECIMAL(9,6),
  ADD COLUMN IF NOT EXISTS "pickup_lng" DECIMAL(9,6),
  ADD COLUMN IF NOT EXISTS "delivery_lat" DECIMAL(9,6),
  ADD COLUMN IF NOT EXISTS "delivery_lng" DECIMAL(9,6),
  ADD COLUMN IF NOT EXISTS "distance_km" DECIMAL(10,2),
  ADD COLUMN IF NOT EXISTS "eta_minutes" INTEGER;
