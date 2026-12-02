-- genus:reconcile-safe
-- Migración 0105 — Pedidos archivados por el cliente en el Portal (ADITIVA / IDEMPOTENTE).
-- Solo guarda «este cliente ocultó este pedido ENTREGADO de su lista principal». No toca pedidos, estados, cantidades, stock ni
-- notificaciones. `order_id` es el id opaco del pedido para ESE cliente (hash de cliente + número de pedido): no revela nada interno.
CREATE TABLE IF NOT EXISTS "portal_archived_orders" (
  "client_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "archived_at" timestamp with time zone NOT NULL DEFAULT now(),
  "archived_by" text,
  PRIMARY KEY ("client_id", "order_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "portal_archived_orders_client_idx" ON "portal_archived_orders" ("client_id", "archived_at");
