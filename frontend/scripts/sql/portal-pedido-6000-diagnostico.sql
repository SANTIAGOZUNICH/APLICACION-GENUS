-- SOLO LECTURA. Diagnóstico del pedido de 6.000 unidades que el Portal muestra y no debería existir.
-- Pegar en el SQL editor de Neon. Reemplazar el patrón del cliente (línea «CLIENTE») por parte de su nombre, p. ej. '%acme%'.
-- Devuelve UNA fila por pedido de 6.000 u. con TODA su trazabilidad: de dónde viene, quién lo cargó, qué trabajos y entregas tiene,
-- a qué cliente del Portal está vinculado y por qué (ID o nombre). Con esto se distingue: alta repetida, trabajo cruzado,
-- cierre automático histórico o entrega interna tomada como entrega al cliente. No cambia nada.

with cli as (select '%CLIENTE%'::text as pat)   -- CLIENTE: parte del nombre del cliente (en minúsculas)
select
  p.id                                  as pedido_id,
  p.op, p.cliente, p.producto, p.q, p.estado, p.fecha as fecha_pedido,
  p.created_at, p.created_by, p.created_by_sector, p.updated_at, p.updated_by, p.deleted_at,
  p.portal_client_id,
  (select c.display_name from portal_clients c where c.id = p.portal_client_id) as cliente_portal_por_id,
  (select string_agg(distinct c.display_name, ' | ') from portal_clients c join portal_client_aliases a on a.client_id = c.id and a.removed_at is null
    where a.name_key = lower(regexp_replace(coalesce(p.cliente, ''), '\s+', ' ', 'g'))) as clientes_portal_por_alias,
  -- ¿hay otro pedido vivo igual (alta repetida)?
  (select count(*) from production_pedidos d where d.deleted_at is null and d.id <> p.id and lower(btrim(d.op)) = lower(btrim(p.op))
      and lower(btrim(coalesce(d.producto, ''))) = lower(btrim(coalesce(p.producto, ''))) and d.q = p.q) as pedidos_identicos,
  -- historial de estados (quién/cuándo/por qué evento)
  (select json_agg(json_build_object('cuando', e.created_at, 'de', e.from_estado, 'a', e.to_estado, 'evento', e.event, 'quien', e.actor_email, 'motivo', e.motivo) order by e.created_at)
     from production_pedido_status_events e where e.pedido_id = p.id) as historial_estados,
  -- trabajos de producción colgados de este pedido
  (select json_agg(json_build_object('trabajo', w.id, 'sector', w.sector, 'estado', w.operational_status, 'cliente', w.client, 'producto', w.product,
                                     'planificado', w.planned_quantity, 'finalizado', w.finished_qty, 'fecha_prog', w.planned_date, 'creado', w.created_at, 'origen', w.source, 'borrado', w.deleted_at) order by w.created_at)
     from work_items w where w.production_pedido_id = p.id) as trabajos,
  -- entregas FINALES INTERNAS (último sector): NO son entregas al cliente
  (select json_agg(json_build_object('fecha', l.actual_delivered_at, 'cantidad', l.quantity, 'sector', w.sector, 'estado', l.status) order by l.actual_delivered_at)
     from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.production_pedido_id = p.id) as entregas_internas,
  -- entregas AL CLIENTE (la única evidencia) y regularizaciones
  (select json_agg(json_build_object('fecha', c.delivered_at, 'cantidad', c.quantity, 'origen', c.origin, 'anulada', c.voided_at, 'por', c.registered_by) order by c.delivered_at)
     from production_pedido_client_deliveries c where c.production_pedido_id = p.id) as entregas_al_cliente,
  (select json_agg(json_build_object('cantidad', a.quantity, 'anulada', a.voided_at, 'por', a.registered_by)) from production_pedido_production_adjustments a where a.production_pedido_id = p.id) as regularizaciones
from production_pedidos p, cli
where p.q = 6000 and (p.cliente ilike (select pat from cli) or p.producto ilike (select pat from cli) or (select pat from cli) = '%CLIENTE%')
order by p.created_at;

-- Trabajos de 6.000 u. SIN pedido (se agrupan por nombre y podrían verse como un «pedido sin número»):
select w.id, w.sector, w.operational_status, w.client, w.product, w.planned_quantity, w.finished_qty, w.created_at, w.source, w.production_pedido_id
  from work_items w
 where w.deleted_at is null and w.production_pedido_id is null and regexp_replace(coalesce(w.planned_quantity, ''), '[^0-9]', '', 'g') = '6000'
 order by w.created_at desc;
