-- genus:reconcile-safe
-- Migración 0103 — Regularización de pedidos cerrados (ADITIVA / IDEMPOTENTE).
-- (1) `production_pedido_production_adjustments`: regularización de PRODUCCIÓN TERMINADA (cantidad + motivo + fecha + quién). Suma al
--     «finalizado productivo»; NO es una entrega al cliente, NO toca stock ni los registros originales entre sectores. Anular = lógico.
-- (2) `production_pedido_client_deliveries.origin` / `.source_key`: entregas históricas reconocidas al reabrir un pedido (origen «historico»),
--     vinculadas a su registro de origen por clave única (nunca doble conteo). Las existentes quedan origin = 'registro'.
CREATE TABLE IF NOT EXISTS "production_pedido_production_adjustments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "production_pedido_id" uuid NOT NULL,
  "quantity" double precision NOT NULL CHECK ("quantity" > 0),
  "adjusted_at" timestamp with time zone NOT NULL,
  "registered_by" text NOT NULL,
  "reason" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "voided_at" timestamp with time zone,
  "voided_by" text,
  "void_reason" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pedido_production_adjustments_idem_uidx" ON "production_pedido_production_adjustments" ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pedido_production_adjustments_pedido_idx" ON "production_pedido_production_adjustments" ("production_pedido_id") WHERE "voided_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "origin" text NOT NULL DEFAULT 'registro';
--> statement-breakpoint
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "source_key" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pedido_client_deliveries_source_uidx" ON "production_pedido_client_deliveries" ("production_pedido_id", "source_key") WHERE "source_key" IS NOT NULL;
