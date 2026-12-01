-- ESTADOS PRODUCTIVOS — BACKFILL IDEMPOTENTE (escribe: correr SOLO con aprobación, de preferencia con el dry-run de abajo antes).
-- Corrige únicamente pedidos cuyo estado EN_ENVASADO / EN_CODIFICADO fue escrito por una ASIGNACIÓN (último evento WORK_ITEM_ASSIGNED)
-- y no tiene ninguna entrega real que lo respalde (misma evidencia que scripts/sql/estados-productivos-auditoria.sql, bloque A).
--   · vuelve al estado previo registrado en ese evento (from_estado); si no hay, EN_ELABORACION si tiene trabajo de Elaboración, si no INGRESO;
--   · deja un evento BACKFILL_ESTADOS_PRODUCTIVOS (auditable);
--   · NO toca trabajos, entregas, líneas, marcas ni estados editados a mano; NO genera avisos (el Portal calcula el estado desde la evidencia
--     y el estado ya notificado por pedido nunca baja ni reenvía);
--   · idempotente: una segunda corrida no encuentra nada que corregir.
-- Dry-run: reemplazá el COMMIT final por ROLLBACK.
begin;

with live as (
  select w.* from work_items w where w.deleted_at is null and w.operational_cancelled_at is null
     and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'
), cand as (
  select p.id, p.estado,
    (select e.from_estado from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado and e.event = 'WORK_ITEM_ASSIGNED' order by e.created_at desc limit 1) as previo,
    exists (select 1 from live w where w.production_pedido_id = p.id and w.sector = 'ELABORACION') as tiene_elaboracion
  from production_pedidos p
  where p.deleted_at is null and p.estado in ('EN_ENVASADO', 'EN_CODIFICADO')
    -- escrito por una asignación: el ÚLTIMO evento hacia ese estado es WORK_ITEM_ASSIGNED
    and (select e.event from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado order by e.created_at desc limit 1) = 'WORK_ITEM_ASSIGNED'
    -- sin evidencia real
    and not exists (select 1 from live w join operational_events e on e.work_item_id = w.id and e.type in ('SENT_TO_ENVASADO', 'RECEIVED_FROM_ELABORACION') where w.production_pedido_id = p.id)
    and not exists (select 1 from live w where w.production_pedido_id = p.id and (w.sent_to_codificado_at is not null
          or exists (select 1 from work_item_delivery_lines l where l.work_item_id = w.id and l.status = 'ACTIVA')))
    and not (not exists (select 1 from live w where w.production_pedido_id = p.id and w.sector = 'ELABORACION')
             and exists (select 1 from live w where w.production_pedido_id = p.id and w.sector <> 'ELABORACION'
                           and (w.operational_status in ('en_curso', 'revision', 'completo', 'entregado') or w.progress_updated_at is not null)))
), fixed as (
  update production_pedidos p
     set estado = coalesce(nullif(c.previo, ''), case when c.tiene_elaboracion then 'EN_ELABORACION' else 'INGRESO' end),
         updated_by = 'backfill-estados-productivos', updated_at = now()
    from cand c
   where p.id = c.id
  returning p.id, c.estado as desde, p.estado as hacia
)
insert into production_pedido_status_events (pedido_id, from_estado, to_estado, actor_email, actor_sector, event, motivo)
select id, desde, hacia, 'backfill-estados-productivos', 'SISTEMA', 'BACKFILL_ESTADOS_PRODUCTIVOS',
       'Estado adelantado por una asignación, sin entrega real entre sectores: se restablece el estado previo.'
  from fixed;

-- Resumen de lo corregido en esta corrida.
select count(*) as pedidos_corregidos from production_pedido_status_events
 where event = 'BACKFILL_ESTADOS_PRODUCTIVOS' and created_at >= now() - interval '1 minute';

commit;
