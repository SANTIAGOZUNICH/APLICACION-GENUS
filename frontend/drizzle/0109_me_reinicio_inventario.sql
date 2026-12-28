-- genus:reconcile-safe
-- Migración 0109 — REINICIO AUDITABLE Y REVERSIBLE DE INVENTARIO ME (autorizado expresamente por el responsable; respaldo externo ya realizado).
--
-- Resultado: Inventario ME queda vacío (sin materiales activos, sin existencias y sin ocupaciones ME en el mapa) y se vuelve a cargar a mano / con los ingresos nuevos.
--   · NO se borra ningún registro: Ingresos ME, Egresos ME, OA y ajustes quedan como HISTORIAL (payload.preReinicio = id del reinicio). El cálculo de stock
--     (computeMeStock) ignora los registros marcados, así que los movimientos anteriores NUNCA vuelven a generar existencias.
--   · Los materiales se ARCHIVAN (misma identidad e id; un ingreso nuevo con su código los reactiva) y se les limpia ubicación y cantidad pendiente.
--   · Se quitan SOLO las asignaciones de ME del mapa (renglones vinculados a un material/código ME). Las 36 posiciones y todo lo ajeno a ME se conservan.
--   · Stock MP, PEDIDOS, Portal, OE y demás: no se tocan.
--   · Respaldo en la misma base (inv_me_reinicios.snapshot): materiales, ids marcados y asignaciones del mapa tal como estaban. Reversible: scripts/sql/me-reinicio-revertir.sql.
--   · Idempotente: corre una sola vez (si el reinicio ya figura en inv_me_reinicios no hace nada).
CREATE TABLE IF NOT EXISTS "inv_me_reinicios" (
  "id" text PRIMARY KEY,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "reason" text NOT NULL DEFAULT '',
  "summary" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "reverted_at" timestamptz
);
--> statement-breakpoint
DO $reinicio$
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
$reinicio$;
