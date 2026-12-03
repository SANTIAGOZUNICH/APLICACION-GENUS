-- ⛔ CANCELADA — NO EJECUTAR. Producción confirmó que las 6.000 u. históricas de PIELLE sí existieron físicamente; en su lugar el Portal aplica una fecha de corte (ver docs/portal-corte.md). Se conserva solo como referencia.
-- REGULARIZACIÓN TRANSACCIONAL E IDEMPOTENTE — pedido inexistente PIELLE · OP 26422 · 6.000 u. (confirmado por Producción).
-- Se ejecuta MANUALMENTE en el SQL editor de Neon, DESPUÉS de revisar el impacto (anular-pedido-inexistente-impacto.sql).
--
--  · Opera SIEMPRE por UUID (nunca por número de OP). Todo es borrado LÓGICO: no se elimina ninguna fila; la trazabilidad queda íntegra
--    (production_pedido_status_events, operational_events, deliveries, lotes y movimientos de stock NO se tocan).
--  · Es UNA sola sentencia DO: o se aplica todo o no se aplica nada (cualquier verificación fallida revierte).
--  · Por defecto corre en SIMULACRO (dry_run = true): valida, aplica, verifica y REVIERTE mostrando el resumen en el mensaje de error
--    «SIMULACRO OK …». Para aplicar de verdad, cambiar dry_run a false y ejecutar de nuevo.
--  · Idempotente: si ya se aplicó (evento REGULARIZACION_PEDIDO_INEXISTENTE para ese UUID) no hace nada y lo informa.
--  · NO revierte stock, lotes ni calidad: solo informa cuántos movimientos los referencian (revisión humana, bloque 7 del impacto).
--  · NO toca la OP 26422 de THELMA Y LOUISE ni la OP 26589 de PIELLE: se verifica con una huella antes/después.
do $$
declare
  dry_run     constant boolean := true;   -- ← cambiar a false para APLICAR
  c_pedido    constant uuid := '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3';
  c_entrega   constant uuid := 'ad40ee89-ec09-4bd9-bf0f-b56613c7bddf';
  c_actor     constant text := 'regularizacion-sql@genus (Producción confirmó: el pedido nunca existió)';
  c_motivo    constant text := 'Pedido inexistente: Producción confirmó que el pedido de PIELLE OP 26422 (6.000 u., octubre) nunca existió. Regularización por UUID; se conserva la trazabilidad.';
  c_evento    constant text := 'REGULARIZACION_PEDIDO_INEXISTENTE';
  p           record;
  work_ids    uuid[];
  n_works     int;  n_lines int; n_headers int; n_transfers int; n_events int;
  deliv_found boolean := false;
  fp_before   text; fp_after text; v int;
begin
  -- 0) Idempotencia
  if exists (select 1 from production_pedido_status_events where pedido_id = c_pedido and event = c_evento) then
    raise notice 'YA APLICADA: el pedido % ya fue regularizado (evento %). No se hace nada.', c_pedido, c_evento;
    return;
  end if;

  -- 1) PRECONDICIONES (cualquier fallo aborta sin cambiar nada)
  select * into p from production_pedidos where id = c_pedido;
  if not found then raise exception 'ABORTADO: no existe el pedido %', c_pedido; end if;
  if p.deleted_at is not null then raise exception 'ABORTADO: el pedido ya figura eliminado (deleted_at=%), sin evento de regularización: revisar a mano', p.deleted_at; end if;
  if btrim(coalesce(p.op, '')) <> '26422' or p.q is distinct from 6000 or coalesce(p.cliente, '') !~* 'pielle' then
    raise exception 'ABORTADO: el pedido % no coincide con lo confirmado (OP %, cliente %, q %). No se anula.', c_pedido, p.op, p.cliente, p.q;
  end if;
  select coalesce(array_agg(id), '{}') into work_ids from work_items where production_pedido_id = c_pedido;
  n_works := coalesce(array_length(work_ids, 1), 0);
  -- La entrega indicada debe pertenecer a un trabajo de ESTE pedido (en cualquiera de las tres tablas de entregas).
  deliv_found := exists (select 1 from work_item_deliveries where id = c_entrega and work_item_id = any (work_ids))
              or exists (select 1 from work_item_delivery_lines where id = c_entrega and work_item_id = any (work_ids))
              or exists (select 1 from work_item_codificado_transfers where id = c_entrega and work_item_id = any (work_ids));
  if not deliv_found then
    raise exception 'ABORTADO: la entrega % no pertenece a ningún trabajo del pedido % (o ya no existe). No se anula nada.', c_entrega, c_pedido;
  end if;
  -- Evidencia al cliente: si existe, hay que revisarla a mano (no se anula a ciegas).
  select count(*) into v from production_pedido_client_deliveries where production_pedido_id = c_pedido and voided_at is null;
  if v > 0 then raise exception 'ABORTADO: el pedido tiene % entrega(s) al cliente vigentes: revisar a mano.', v; end if;
  select count(*) into v from production_pedido_production_adjustments where production_pedido_id = c_pedido and voided_at is null;
  if v > 0 then raise exception 'ABORTADO: el pedido tiene % regularización(es) de producción vigentes: revisar a mano.', v; end if;
  select count(*) into v from portal_receipt_confirmations where work_item_id::text = any (select unnest(work_ids)::text);
  if v > 0 then raise exception 'ABORTADO: el cliente ya confirmó % recepción(es) sobre estos trabajos: revisar a mano.', v; end if;
  -- Trabajos hijos que pertenecen a OTRO pedido: no se tocan; se aborta para revisión.
  select count(*) into v from work_items c where c.parent_work_item_id = any (work_ids) and c.production_pedido_id is distinct from c_pedido;
  if v > 0 then raise exception 'ABORTADO: % trabajo(s) de OTRO pedido dependen de trabajos de este pedido (parent_work_item_id): revisar a mano.', v; end if;

  -- 2) Huella de lo que NO debe cambiar: los otros pedidos con OP 26422 / 26589 (y sus trabajos y entregas).
  select md5(coalesce(string_agg(x, '|' order by x), '')) into fp_before from (
    select 'P:' || id || ':' || coalesce(estado, '') || ':' || coalesce(q::text, '') || ':' || coalesce(deleted_at::text, '') || ':' || updated_at::text as x from production_pedidos where op in ('26422', '26589') and id <> c_pedido
    union all select 'W:' || w.id || ':' || w.operational_status || ':' || coalesce(w.deleted_at::text, '') || ':' || coalesce(w.operational_cancelled_at::text, '') from work_items w join production_pedidos o on o.id = w.production_pedido_id where o.op in ('26422', '26589') and o.id <> c_pedido
    union all select 'L:' || l.id || ':' || l.status from work_item_delivery_lines l join work_items w on w.id = l.work_item_id join production_pedidos o on o.id = w.production_pedido_id where o.op in ('26422', '26589') and o.id <> c_pedido
  ) f;

  -- 3) APLICAR (borrado/anulación lógica; nunca DELETE)
  -- 3a) Entregas internas de los trabajos del pedido (incluye la ad40ee89…).
  update work_item_delivery_lines set status = 'ANULADA', annulled_at = coalesce(annulled_at, now()), annulled_by = coalesce(annulled_by, c_actor)
   where work_item_id = any (work_ids) and status <> 'ANULADA';
  get diagnostics n_lines = row_count;
  update work_item_deliveries set status = 'ANULADO', annulled_at = coalesce(annulled_at, now()), annulled_by = coalesce(annulled_by, c_actor), annul_reason = coalesce(annul_reason, c_motivo), updated_at = now()
   where work_item_id = any (work_ids) and status = 'ENTREGADO';
  get diagnostics n_headers = row_count;
  update work_item_codificado_transfers set status = 'ANULADA' where work_item_id = any (work_ids) and status <> 'ANULADA';
  get diagnostics n_transfers = row_count;
  -- 3b) Trabajos: cancelados y dados de baja lógica (las filas, eventos y entregas quedan).
  update work_items set operational_status = 'cancelado', operational_cancelled_at = coalesce(operational_cancelled_at, now()), operational_cancelled_by = coalesce(operational_cancelled_by, c_actor),
                        operational_cancel_reason = coalesce(operational_cancel_reason, c_motivo), deleted_at = coalesce(deleted_at, now()), deleted_by = coalesce(deleted_by, c_actor),
                        delete_reason = coalesce(delete_reason, c_motivo), updated_at = now()
   where id = any (work_ids);
  -- 3c) El pedido: baja lógica.
  update production_pedidos set deleted_at = now(), deleted_by = c_actor, delete_reason = c_motivo, updated_at = now(), updated_by = c_actor where id = c_pedido and deleted_at is null;
  -- 3d) Auditoría (conserva la trazabilidad y hace la operación idempotente).
  insert into production_pedido_status_events (id, pedido_id, from_estado, to_estado, actor_email, actor_sector, event, motivo)
  values (gen_random_uuid(), c_pedido, p.estado, coalesce(p.estado, ''), c_actor, 'PRODUCCION', c_evento,
          c_motivo || ' [trabajos anulados: ' || n_works || '; líneas de entrega: ' || n_lines || '; entregas: ' || n_headers || '; traspasos: ' || n_transfers || '; entrega indicada: ' || c_entrega || ']');

  -- 4) VERIFICACIONES POSTERIORES (cualquier fallo revierte todo)
  if exists (select 1 from production_pedidos where id = c_pedido and deleted_at is null) then raise exception 'VERIFICACIÓN: el pedido sigue vivo'; end if;
  if exists (select 1 from work_items where production_pedido_id = c_pedido and (deleted_at is null or operational_cancelled_at is null or operational_status <> 'cancelado')) then raise exception 'VERIFICACIÓN: quedaron trabajos vivos'; end if;
  if exists (select 1 from work_item_delivery_lines where work_item_id = any (work_ids) and status <> 'ANULADA') then raise exception 'VERIFICACIÓN: quedaron líneas de entrega activas'; end if;
  if exists (select 1 from work_item_deliveries where work_item_id = any (work_ids) and status = 'ENTREGADO' and deleted_at is null) then raise exception 'VERIFICACIÓN: quedaron entregas activas'; end if;
  select md5(coalesce(string_agg(x, '|' order by x), '')) into fp_after from (
    select 'P:' || id || ':' || coalesce(estado, '') || ':' || coalesce(q::text, '') || ':' || coalesce(deleted_at::text, '') || ':' || updated_at::text as x from production_pedidos where op in ('26422', '26589') and id <> c_pedido
    union all select 'W:' || w.id || ':' || w.operational_status || ':' || coalesce(w.deleted_at::text, '') || ':' || coalesce(w.operational_cancelled_at::text, '') from work_items w join production_pedidos o on o.id = w.production_pedido_id where o.op in ('26422', '26589') and o.id <> c_pedido
    union all select 'L:' || l.id || ':' || l.status from work_item_delivery_lines l join work_items w on w.id = l.work_item_id join production_pedidos o on o.id = w.production_pedido_id where o.op in ('26422', '26589') and o.id <> c_pedido
  ) f;
  if fp_before <> fp_after then raise exception 'VERIFICACIÓN: cambió algo de los OTROS pedidos 26422/26589 (THELMA Y LOUISE / PIELLE 26589). Se revierte todo.'; end if;

  select count(*) into n_events from operational_events where work_item_id = any (work_ids);
  raise notice 'RESUMEN: pedido % anulado (baja lógica) · trabajos anulados % · líneas de entrega anuladas % · entregas anuladas % · traspasos anulados % · eventos operativos conservados % · stock/lotes/calidad NO modificados.', c_pedido, n_works, n_lines, n_headers, n_transfers, n_events;
  if dry_run then
    raise exception 'SIMULACRO OK (nada se guardó): trabajos %, líneas %, entregas %, traspasos %. Cambiar dry_run a false para aplicar.', n_works, n_lines, n_headers, n_transfers;
  end if;
end $$;
