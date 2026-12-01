-- genus:reconcile-safe
-- Migración 0101 — Insumos: BORRADORES de filas incompletas de las hojas de Depósito/MP persistidos en PostgreSQL (ADITIVA / IDEMPOTENTE).
-- Tabla nueva `inv_sheet_drafts`: NO toca ninguna tabla de inventario, stock, ingresos ni auditoría de stock. Un borrador no es un ingreso:
-- no suma stock, no aparece en el inventario y no genera movimientos. Al confirmarse (fila completa) se crea el registro real con el
-- MISMO id (clave de fila generada en el cliente) y el borrador pasa a CONFIRMED. Eliminar = borrado lógico (DELETED), nunca físico.
CREATE TABLE IF NOT EXISTS "inv_sheet_drafts" (
  "resource" text NOT NULL,
  "id" uuid NOT NULL,
  "values" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "version" integer NOT NULL DEFAULT 1,
  "status" text NOT NULL DEFAULT 'DRAFT' CHECK ("status" in ('DRAFT', 'CONFIRMING', 'CONFIRMED', 'DELETED')),
  "created_by" text NOT NULL,
  "updated_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "claimed_by" text,
  "claimed_at" timestamp with time zone,
  "confirmed_at" timestamp with time zone,
  "confirmed_by" text,
  "deleted_at" timestamp with time zone,
  "deleted_by" text,
  "imported_from" text,
  PRIMARY KEY ("resource", "id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inv_sheet_drafts_open_idx" ON "inv_sheet_drafts" ("resource", "status", "created_at");
