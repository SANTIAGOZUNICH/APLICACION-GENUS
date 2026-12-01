-- genus:reconcile-safe
-- Migración 0104 — Detector periódico de inconsistencias del circuito productivo (ADITIVA / IDEMPOTENTE).
-- No modifica ninguna tabla operativa. Tres tablas nuevas, solo escritas por el cron `/api/cron/circuito-integridad`:
--  - circuit_integrity_runs: una fila por corrida (modo, resultado, resumen). Sirve de latido y de candado liviano.
--  - circuit_integrity_findings: un hallazgo por inconsistencia detectada. `dedupe_key` identifica el problema (regla + sujeto + huella de los
--    valores que lo definen); el índice único PARCIAL impide dos hallazgos ABIERTOS iguales (2 corridas = 1 hallazgo, 1 alerta).
--    Un hallazgo que deja de cumplirse pasa solo a RESUELTO; IGNORADO lo decide una persona (p. ej. merma aceptada).
--  - circuit_integrity_corrections: bitácora de cada autocorrección (qué había, qué quedó, quién y cuándo). Solo con CIRCUITO_INTEGRIDAD_AUTOFIX=on.
CREATE TABLE IF NOT EXISTS "circuit_integrity_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "started_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finished_at" timestamp with time zone,
  "mode" text NOT NULL DEFAULT 'light' CHECK ("mode" IN ('light', 'full')),
  "ok" boolean,
  "error" text,
  "summary" jsonb
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "circuit_integrity_runs_started_idx" ON "circuit_integrity_runs" ("started_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "circuit_integrity_findings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "rule_code" text NOT NULL,
  "severity" text NOT NULL CHECK ("severity" IN ('BAJA', 'MEDIA', 'ALTA', 'CRITICA')),
  "subject_type" text NOT NULL,
  "subject_id" text NOT NULL,
  "client_id" uuid,
  "title" text NOT NULL DEFAULT '',
  "dedupe_key" text NOT NULL,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "status" text NOT NULL DEFAULT 'ABIERTO' CHECK ("status" IN ('ABIERTO', 'RESUELTO', 'IGNORADO')),
  "first_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_seen_at" timestamp with time zone NOT NULL DEFAULT now(),
  "occurrences" integer NOT NULL DEFAULT 1,
  "alert_id" uuid,
  "last_alerted_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "resolved_by" text,
  "resolution" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "circuit_integrity_findings_open_uidx" ON "circuit_integrity_findings" ("dedupe_key") WHERE "status" = 'ABIERTO';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "circuit_integrity_findings_status_idx" ON "circuit_integrity_findings" ("status", "rule_code");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "circuit_integrity_findings_subject_idx" ON "circuit_integrity_findings" ("subject_type", "subject_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "circuit_integrity_findings_key_idx" ON "circuit_integrity_findings" ("dedupe_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "circuit_integrity_corrections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "finding_id" uuid NOT NULL REFERENCES "circuit_integrity_findings"("id"),
  "rule_code" text NOT NULL,
  "action" text NOT NULL,
  "before" jsonb,
  "after" jsonb,
  "applied_at" timestamp with time zone NOT NULL DEFAULT now(),
  "applied_by" text NOT NULL DEFAULT 'cron'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "circuit_integrity_corrections_finding_idx" ON "circuit_integrity_corrections" ("finding_id");
