-- ESTADOS PRODUCTIVOS — AUDITORÍA DE SOLO LECTURA (no escribe nada; seguro de correr en producción).
-- Identifica los pedidos cuyo estado guardado (production_pedidos.estado) o el que veía el Portal pudo estar ADELANTADO por una
-- asignación / marca de disponibilidad / edición manual, en lugar de por una entrega real entre sectores.
-- Uso:  psql "$DATABASE_URL" -f scripts/sql/estados-productivos-auditoria.sql
-- Cada consulta devuelve una fila por pedido-producto. «motivo» explica por qué figura.

-- ───────────── A) EN_ENVASADO / EN_CODIFICADO SIN ninguna entrega real que lo respalde ─────────────
-- Evidencia real: Elaboración registró su entrega (SENT_TO_ENVASADO / RECEIVED_FROM_ELABORACION), o ya hubo entregas finales o
-- traspasos a Codificado, o (producto sin Elaboración) el sector ya ejecutó. «escrito_por_asignacion» = el último cambio de estado
-- del pedido lo hizo una asignación (WORK_ITEM_ASSIGNED): son los que corrige el backfill.
with live as (
  select w.* from work_items w where w.deleted_at is null and w.operational_cancelled_at is null
     and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'
), ev as (
  select p.id as pedido_id, p.op, p.cliente, p.producto, p.estado,
    exists (select 1 from live w join operational_events e on e.work_item_id = w.id and e.type = 'SENT_TO_ENVASADO' where w.production_pedido_id = p.id) as elab_entrego,
    exists (select 1 from live w join operational_events e on e.work_item_id = w.id and e.type = 'RECEIVED_FROM_ELABORACION' where w.production_pedido_id = p.id) as envasado_recibio,
    exists (select 1 from live w where w.production_pedido_id = p.id and (w.sent_to_codificado_at is not null
              or exists (select 1 from work_item_delivery_lines l where l.work_item_id = w.id and l.status = 'ACTIVA'))) as entrega_aguas_abajo,
    exists (select 1 from live w where w.production_pedido_id = p.id and w.sector = 'ELABORACION') as tiene_elaboracion,
    exists (select 1 from live w where w.production_pedido_id = p.id and w.sector <> 'ELABORACION'
              and (w.operational_status in ('en_curso', 'revision', 'completo', 'entregado') or w.progress_updated_at is not null)) as sector_ejecuto,
    (select e.event from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado order by e.created_at desc limit 1) as ultimo_evento
  from production_pedidos p
  where p.deleted_at is null and p.estado in ('EN_ENVASADO', 'EN_CODIFICADO')
)
select pedido_id, op, cliente, producto, estado, ultimo_evento,
       (ultimo_evento = 'WORK_ITEM_ASSIGNED') as escrito_por_asignacion,
       'Estado ' || estado || ' sin entrega real de Elaboración a Envasado (probable asignación)' as motivo
  from ev
 where not (elab_entrego or envasado_recibio or entrega_aguas_abajo or (not tiene_elaboracion and sector_ejecuto))
 order by op, producto;

-- ───────────── B) LISTO_PARA_ENTREGAR / TERMINADO sin la entrega final completa del último sector ─────────────
-- (estado editado a mano o escrito antes de la separación Listo/Entregado). El Portal YA lo ignora; el backfill NO lo toca.
select p.id as pedido_id, p.op, p.cliente, p.producto, p.estado,
       'Estado ' || p.estado || ' pero hay trabajos de Envasado/Codificado sin entrega final completa' as motivo
  from production_pedidos p
 where p.deleted_at is null and p.estado in ('LISTO_PARA_ENTREGAR', 'TERMINADO')
   and exists (select 1 from work_items w where w.production_pedido_id = p.id and w.deleted_at is null
                 and w.sector in ('ENVASADO_MASIVO', 'ENVASADO_PREMIUM', 'CODIFICADO')
                 and w.operational_status not in ('cancelado', 'entregado'))
 order by p.op, p.producto;

-- ───────────── C) Pedidos que el Portal mostraba «Listo» por una MARCA de disponibilidad sin entrega final ─────────────
-- Si el cliente ya recibió el aviso «¡TU PEDIDO ESTÁ LISTO!» por esto, fue prematuro (no se reenvía: el estado ya notificado no baja).
select distinct p.id as pedido_id, p.op, p.cliente, p.producto, p.estado, m.marked_at as marca_vigente_desde,
       'Marca de disponibilidad vigente y el trabajo no tiene entrega final completa' as motivo
  from portal_availability_marks m
  join work_items w on w.id = m.work_item_id and w.deleted_at is null
  join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
 where m.retracted_at is null and w.operational_status <> 'entregado'
 order by p.op, p.producto;

-- ───────────── D) Informativo: pedidos ENTREGADO por el cierre automático anterior (ALL_WORK_DELIVERED) ─────────────
-- Antes la entrega final del último sector marcaba ENTREGADO. Siguen ENTREGADO (histórico intacto, sin avisos nuevos); desde ahora
-- la entrega final deja LISTO_PARA_ENTREGAR y el ENTREGADO lo registra Producción al entregar al cliente.
select p.id as pedido_id, p.op, p.cliente, p.producto, p.estado, e.created_at as cerrado_automaticamente_el
  from production_pedidos p
  join lateral (select * from production_pedido_status_events x where x.pedido_id = p.id order by x.created_at desc limit 1) e on true
 where p.deleted_at is null and p.estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED'
 order by e.created_at desc;
