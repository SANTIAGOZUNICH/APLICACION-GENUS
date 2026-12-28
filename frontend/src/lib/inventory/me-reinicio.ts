/**
 * Reinicio auditable de Inventario ME (migración 0109) — copia EXACTA del SQL de `drizzle/0109_me_reinicio_inventario.sql`
 * (un test lo verifica). Se aplica por la migración en el build; si en Production la migración no corrió (el build sin DATABASE_URL),
 * la primera operación de Inventario ME en Production la aplica UNA sola vez (idempotente, con candado). Fuera de Production nunca corre sola.
 */
import "server-only";
import { sql } from "drizzle-orm";
import { getDb, isDatabaseConfigured } from "@/lib/db/client";

export const ME_REINICIO_ID = "me-reinicio-20261228";
export const ME_REINICIO_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS "inv_me_reinicios" (
  "id" text PRIMARY KEY,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "reason" text NOT NULL DEFAULT '',
  "summary" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "reverted_at" timestamptz
);`,
  `DO $reinicio$
DECLARE
  rid constant text := 'me-reinicio-20261228';
  n_mat int; n_ing int; n_sal int; n_aj int; n_items int; n_locs int; n_reg int; unidades numeric;
  snap jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('inv_me_reinicio'));
  IF EXISTS (SELECT 1 FROM inv_me_reinicios WHERE id = rid) THEN
    RETURN;
  END IF;

  -- Unidades de ME ubicadas en el mapa (informativo).
  SELECT count(*), count(DISTINCT location_id), coalesce(sum(quantity), 0)
    INTO n_items, n_locs, unidades
    FROM deposito_ubicacion_items WHERE me_material_id IS NOT NULL OR codigo IS NOT NULL;

  -- RESPALDO recuperable dentro de la base.
  snap := jsonb_build_object(
    'materiales', coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, 'payload', payload, 'load_seq', load_seq)) FROM inv_me_materials WHERE coalesce((payload->>'archived')::boolean, false) = false), '[]'::jsonb),
    'ingresosIds', coalesce((SELECT jsonb_agg(id) FROM inv_me_ingresos WHERE coalesce(payload->>'preReinicio', '') = ''), '[]'::jsonb),
    'salidasIds', coalesce((SELECT jsonb_agg(id) FROM inv_me_salidas WHERE coalesce(payload->>'preReinicio', '') = ''), '[]'::jsonb),
    'ajustesIds', coalesce((SELECT jsonb_agg(id) FROM inv_ajustes WHERE payload->>'module' = 'ME' AND coalesce(payload->>'preReinicio', '') = ''), '[]'::jsonb),
    'mapaItems', coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM deposito_ubicacion_items i WHERE i.me_material_id IS NOT NULL OR i.codigo IS NOT NULL), '[]'::jsonb),
    'mapaRegistros', coalesce((SELECT jsonb_agg(to_jsonb(r)) FROM deposito_ingreso_ubicacion r WHERE r.status = 'UBICADO'), '[]'::jsonb)
  );

  -- 1) HISTORIAL: los movimientos actuales siguen visibles pero dejan de sumar/restar.
  UPDATE inv_me_ingresos SET payload = payload || jsonb_build_object('preReinicio', rid) WHERE coalesce(payload->>'preReinicio', '') = '';
  GET DIAGNOSTICS n_ing = ROW_COUNT;
  UPDATE inv_me_salidas SET payload = payload || jsonb_build_object('preReinicio', rid) WHERE coalesce(payload->>'preReinicio', '') = '';
  GET DIAGNOSTICS n_sal = ROW_COUNT;
  UPDATE inv_ajustes SET payload = payload || jsonb_build_object('preReinicio', rid) WHERE payload->>'module' = 'ME' AND coalesce(payload->>'preReinicio', '') = '';
  GET DIAGNOSTICS n_aj = ROW_COUNT;

  -- 2) Materiales: archivados (misma identidad), sin ubicación ni cantidad.
  UPDATE inv_me_materials SET payload = payload || jsonb_build_object(
      'archived', true, 'archivedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'archivedBy', 'sistema:reinicio', 'archivedReason', 'Reinicio de Inventario ME (' || rid || ')',
      'stockActual', 0, 'stockPendiente', NULL, 'ubicacion', ''),
    updated_at = now()
  WHERE coalesce((payload->>'archived')::boolean, false) = false;
  GET DIAGNOSTICS n_mat = ROW_COUNT;

  -- 3) Mapa: fuera las asignaciones de ME (las posiciones y el resto del contenido quedan).
  UPDATE deposito_ubicaciones SET version = version + 1, updated_at = now()
    WHERE id IN (SELECT DISTINCT location_id FROM deposito_ubicacion_items WHERE me_material_id IS NOT NULL OR codigo IS NOT NULL);
  DELETE FROM deposito_ubicacion_items WHERE me_material_id IS NOT NULL OR codigo IS NOT NULL;
  UPDATE deposito_ingreso_ubicacion SET status = 'RETIRADO', applied_quantity = 0, rev = rev + 1, updated_at = now() WHERE status = 'UBICADO';
  GET DIAGNOSTICS n_reg = ROW_COUNT;

  INSERT INTO inv_me_reinicios (id, reason, summary, snapshot) VALUES (
    rid, 'Reinicio completo de Inventario ME autorizado por el responsable (respaldo externo previo).',
    jsonb_build_object('materiales', n_mat, 'ingresosMarcados', n_ing, 'salidasMarcadas', n_sal, 'ajustesMarcados', n_aj, 'asignacionesMapa', n_items, 'posicionesAfectadas', n_locs, 'unidadesEnMapa', unidades, 'registrosIngresoMapa', n_reg),
    snap);

  INSERT INTO inv_audit (id, payload, created_at) VALUES (
    gen_random_uuid(),
    jsonb_build_object('id', gen_random_uuid()::text, 'module', 'me_stock', 'entityId', rid, 'action', 'reinicio_inventario', 'actor', 'sistema:reinicio', 'actorSector', 'SISTEMA',
      'reason', 'Reinicio completo de Inventario ME (respaldo en inv_me_reinicios)', 'before', NULL,
      'after', jsonb_build_object('materiales', n_mat, 'ingresosMarcados', n_ing, 'salidasMarcadas', n_sal, 'ajustesMarcados', n_aj, 'asignacionesMapa', n_items),
      'createdAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    now());
END
$reinicio$;`,
];

let applied: Promise<void> | null = null;
/** Garantiza (una vez por proceso) que el reinicio autorizado esté aplicado en Production. No-op en cualquier otro entorno. */
export function ensureMeReinicio(): Promise<void> {
  if (process.env.VERCEL_ENV !== "production" || !isDatabaseConfigured()) return Promise.resolve();
  applied ??= (async () => {
    const db = getDb();
    try {
      await db.transaction(async (tx) => {
        for (const stmt of ME_REINICIO_STATEMENTS) await tx.execute(sql.raw(stmt));
      });
    } catch (err) {
      applied = null; // se reintenta en la próxima operación; nunca rompe la planilla
      console.error("[me-reinicio]", err);
    }
  })();
  return applied;
}
