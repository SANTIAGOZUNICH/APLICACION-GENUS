-- genus:reconcile-safe
-- Migración 0106 — Parciales de entrega al cliente: número correlativo por pedido, snapshot del OP y lote (ADITIVA / IDEMPOTENTE).
-- Solo AGREGA columnas e índice a `production_pedido_client_deliveries` y completa `partial_no` / `pedido_op` de las filas existentes
-- (cantidades, fechas y estados históricos NO se tocan). Anular sigue siendo borrado lógico; una corrección anula el parcial y crea otro con el MISMO número.
--  - partial_no: número de parcial dentro del pedido (1, 2, 3…), asignado en el alta bajo el bloqueo del pedido (nunca se reutiliza, salvo una corrección autorizada).
--  - pedido_op:  OP del pedido al registrar el parcial (trazabilidad; el vínculo real es siempre production_pedido_id).
--  - lot:        lote correspondiente, opcional.
--  - replaces_id: parcial anulado que este reemplaza (corrección autorizada).
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "partial_no" integer;
--> statement-breakpoint
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "pedido_op" text;
--> statement-breakpoint
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "lot" text;
--> statement-breakpoint
ALTER TABLE "production_pedido_client_deliveries" ADD COLUMN IF NOT EXISTS "replaces_id" uuid;
--> statement-breakpoint
UPDATE "production_pedido_client_deliveries" c SET "partial_no" = n.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY production_pedido_id ORDER BY created_at, delivered_at, id)::int AS rn
          FROM "production_pedido_client_deliveries") n
 WHERE c.id = n.id AND c."partial_no" IS NULL;
--> statement-breakpoint
UPDATE "production_pedido_client_deliveries" c SET "pedido_op" = p.op
  FROM "production_pedidos" p WHERE p.id = c.production_pedido_id AND c."pedido_op" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "pedido_client_deliveries_partial_uidx" ON "production_pedido_client_deliveries" ("production_pedido_id", "partial_no") WHERE "voided_at" IS NULL AND "partial_no" IS NOT NULL;
