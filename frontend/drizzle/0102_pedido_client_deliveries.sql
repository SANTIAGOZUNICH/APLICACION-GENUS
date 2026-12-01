-- genus:reconcile-safe
-- Migración 0102 — Entregas EFECTIVAS al cliente por pedido (ADITIVA / IDEMPOTENTE).
-- Tabla nueva `production_pedido_client_deliveries`: una fila por retiro/entrega al cliente (cantidad + fecha) vinculada al pedido POR ID.
-- NO toca stock, cantidades originales, entregas entre sectores ni fechas históricas. NO migra ni inventa entregas históricas
-- (las ya hechas fuera del sistema las carga el usuario con «Registrar entrega al cliente»). Anular = borrado lógico (voided_*), nunca físico.
CREATE TABLE IF NOT EXISTS "production_pedido_client_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "production_pedido_id" uuid NOT NULL,
  "quantity" double precision NOT NULL CHECK ("quantity" > 0),
  "delivered_at" timestamp with time zone NOT NULL,
  "registered_by" text NOT NULL,
  "note" text,
  "idempotency_key" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "voided_at" timestamp with time zone,
  "voided_by" text,
  "void_reason" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pedido_client_deliveries_idem_uidx" ON "production_pedido_client_deliveries" ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pedido_client_deliveries_pedido_idx" ON "production_pedido_client_deliveries" ("production_pedido_id") WHERE "voided_at" IS NULL;
