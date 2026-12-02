-- SOLO LECTURA. Diagnóstico de veracidad del Portal Genus: ¿de dónde sale un pedido «entregado» o una entrega que no ocurrió?
-- Ejecutar en el SQL editor de Neon (no modifica nada). Reemplazar :cliente por una parte del nombre del cliente (p. ej. 'ACME') o quitar el filtro.
-- Orden sugerido: A (pedidos ENTREGADO y su evidencia) → B (duplicados) → C (cruces) → D (entregas finales internas del pedido) → E (6.000 u.).

-- A) Pedidos ENTREGADO y de dónde viene ese estado. «sin_evidencia» = solo cierre automático histórico (el Portal ya NO lo muestra como entregado).
select p.id, p.op, p.cliente, p.producto, p.q, p.estado, p.updated_at,
       (select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED') as cierre_automatico_at,
       (select count(*) from production_pedido_status_events e where e.pedido_id = p.id and e.event = 'PEDIDO_CERRADO_CON_MERMA') as cierres_con_merma,
       (select count(*) from production_pedido_client_deliveries c where c.production_pedido_id = p.id and c.voided_at is null) as entregas_al_cliente,
       (select coalesce(sum(c.quantity), 0) from production_pedido_client_deliveries c where c.production_pedido_id = p.id and c.voided_at is null) as unidades_al_cliente,
       (select count(*) from production_pedido_production_adjustments a where a.production_pedido_id = p.id and a.voided_at is null) as regularizaciones,
       case when exists (select 1 from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED')
             and not exists (select 1 from production_pedido_client_deliveries c where c.production_pedido_id = p.id and c.voided_at is null)
             and not exists (select 1 from production_pedido_production_adjustments a where a.production_pedido_id = p.id and a.voided_at is null)
             and not exists (select 1 from production_pedido_status_events e where e.pedido_id = p.id and e.event = 'PEDIDO_CERRADO_CON_MERMA')
            then 'SIN_EVIDENCIA' else 'con_evidencia' end as evidencia
  from production_pedidos p
 where p.deleted_at is null and upper(coalesce(p.estado, '')) = 'ENTREGADO'
   -- and p.cliente ilike '%ACME%'
 order by p.updated_at desc limit 200;

-- B) Pedidos duplicados: mismo cliente (o ID de cliente), OP, producto y cantidad.
select min(p.op) as op, min(p.cliente) as cliente, min(p.producto) as producto, p.q, count(*) as cantidad,
       array_agg(p.id order by p.created_at) as ids, array_agg(p.estado order by p.created_at) as estados, array_agg(p.created_at order by p.created_at) as creados
  from production_pedidos p
 where p.deleted_at is null and coalesce(btrim(p.op), '') <> ''
 group by lower(btrim(p.op)), lower(btrim(coalesce(p.producto, ''))), p.q, coalesce(p.portal_client_id::text, lower(btrim(coalesce(p.cliente, ''))))
having count(*) > 1;

-- C) Trabajos colgados de un pedido de OTRO producto o cliente (cruces).
select w.id as trabajo, w.sector, w.client as cliente_trabajo, w.product as producto_trabajo, p.id as pedido, p.op, p.cliente as cliente_pedido, p.producto as producto_pedido, w.created_at
  from work_items w join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
 where w.deleted_at is null and w.sector::text <> 'ELABORACION'
   and lower(btrim(w.product)) <> lower(btrim(p.producto))
   and not exists (select 1 from regexp_split_to_table(lower(w.product), '[^a-z0-9áéíóúñ]+') a(w) join regexp_split_to_table(lower(p.producto), '[^a-z0-9áéíóúñ]+') b(w) on a.w = b.w and length(a.w) >= 3)
 order by w.created_at desc limit 200;

-- D) Para UN pedido (reemplazar el uuid): entregas FINALES internas (último sector) vs entregas AL CLIENTE. Solo las segundas son entregas al cliente.
-- \set pedido '...'
select 'final_interna' as tipo, l.id, l.actual_delivered_at as fecha, l.quantity, w.sector::text as sector, w.id as trabajo
  from work_item_delivery_lines l join work_items w on w.id = l.work_item_id
 where w.production_pedido_id = '00000000-0000-0000-0000-000000000000'::uuid and l.status = 'ACTIVA'
union all
select 'al_cliente', c.id, c.delivered_at, c.quantity, c.origin, null
  from production_pedido_client_deliveries c
 where c.production_pedido_id = '00000000-0000-0000-0000-000000000000'::uuid and c.voided_at is null
 order by 3;

-- E) Todo lo de 6.000 unidades (pedidos y trabajos), con su estado guardado y su última entrega interna.
select 'pedido' as origen, p.id, p.op, p.cliente, p.producto, p.q::text as cantidad, p.estado, p.updated_at as fecha
  from production_pedidos p where p.deleted_at is null and p.q = 6000
union all
select 'trabajo', w.id, null, w.client, w.product, w.planned_quantity, w.operational_status, w.updated_at
  from work_items w where w.deleted_at is null and regexp_replace(coalesce(w.planned_quantity, ''), '[^0-9]', '', 'g') = '6000'
 order by 8 desc;
