-- REVERSIÓN del reinicio de Inventario ME (0109). Restaura desde inv_me_reinicios.snapshot:
--   · los movimientos vuelven a contar (se quita payload.preReinicio),
--   · los materiales recuperan su payload anterior (activos, con ubicación y cantidad),
--   · las asignaciones de ME vuelven al mapa.
-- ATENCIÓN: lo cargado DESPUÉS del reinicio (ingresos/salidas/ajustes nuevos) se suma al stock restaurado; revisar antes de aplicar.
-- Uso: psql "$DATABASE_URL" -f scripts/sql/me-reinicio-revertir.sql
BEGIN;
DO $revertir$
DECLARE
  rid constant text := 'me-reinicio-20261228';
  s jsonb;
BEGIN
  SELECT snapshot INTO s FROM inv_me_reinicios WHERE id = rid AND reverted_at IS NULL;
  IF s IS NULL THEN RAISE EXCEPTION 'No hay un reinicio % pendiente de revertir.', rid; END IF;
  UPDATE inv_me_ingresos SET payload = payload - 'preReinicio' WHERE payload->>'preReinicio' = rid;
  UPDATE inv_me_salidas SET payload = payload - 'preReinicio' WHERE payload->>'preReinicio' = rid;
  UPDATE inv_ajustes SET payload = payload - 'preReinicio' WHERE payload->>'preReinicio' = rid;
  UPDATE inv_me_materials m SET payload = x.payload, updated_at = now()
    FROM jsonb_to_recordset(s->'materiales') AS x(id uuid, payload jsonb) WHERE m.id = x.id;
  INSERT INTO deposito_ubicacion_items SELECT * FROM jsonb_populate_recordset(NULL::deposito_ubicacion_items, s->'mapaItems') ON CONFLICT DO NOTHING;
  UPDATE deposito_ingreso_ubicacion r SET status = x.status, applied_quantity = x.applied_quantity, rev = r.rev + 1, updated_at = now()
    FROM jsonb_populate_recordset(NULL::deposito_ingreso_ubicacion, s->'mapaRegistros') x WHERE r.ingreso_id = x.ingreso_id;
  UPDATE deposito_ubicaciones SET version = version + 1, updated_at = now();
  UPDATE inv_me_reinicios SET reverted_at = now() WHERE id = rid;
END
$revertir$;
COMMIT;
