-- ⛔ CANCELADA — NO EJECUTAR. Producción confirmó que las 6.000 u. históricas de PIELLE sí existieron físicamente; en su lugar el Portal aplica una fecha de corte (ver docs/portal-corte.md). Se conserva solo como referencia.
-- SOLO LECTURA. IMPACTO EXACTO de anular el pedido inexistente (PIELLE · OP 26422 · 6.000 u.) ANTES de ejecutar la regularización.
-- Pegar en el SQL editor de Neon y ejecutar cada bloque por separado. No modifica nada.
-- Identificadores (SIEMPRE por UUID): reemplazar solo si Producción indica otros.
--   PEDIDO   = 42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3
--   ENTREGA  = ad40ee89-ec09-4bd9-bf0f-b56613c7bddf

-- 1) El pedido: confirmar que es el que Producción describió (OP 26422, PIELLE, 6.000) y su estado/versión.
select id, op, cliente, producto, q, estado, fecha, created_at, created_by, updated_at, deleted_at, portal_client_id
  from production_pedidos where id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3';

-- 2) Los OTROS pedidos con esos OP (NO se tocan): THELMA Y LOUISE 26422 y PIELLE 26589 — confirmar que son otros UUID.
select id, op, cliente, producto, q, estado, deleted_at from production_pedidos where op in ('26422', '26589') order by op, created_at;

-- 3) Trabajos vinculados a ese UUID (los que se anularían) y a quién más podrían estar ligados.
select w.id, w.sector, w.operational_status, w.client, w.product, w.planned_quantity, w.finished_qty, w.planned_date, w.created_at, w.source,
       w.parent_work_item_id, (select count(*) from work_items c where c.parent_work_item_id = w.id) as hijos,
       (select count(*) from work_items c where c.parent_work_item_id = w.id and c.production_pedido_id is distinct from w.production_pedido_id) as hijos_de_otro_pedido,
       w.deleted_at, w.operational_cancelled_at
  from work_items w where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3' order by w.created_at;

-- 4) La entrega ad40ee89…: ¿en qué tabla vive y de qué trabajo es? (debe pertenecer a un trabajo del bloque 3)
select 'work_item_deliveries' as tabla, d.id, d.work_item_id, d.quantity::text as cantidad, d.actual_delivered_at, d.status::text as estado, d.delivered_by, w.production_pedido_id as pedido_del_trabajo
  from work_item_deliveries d left join work_items w on w.id = d.work_item_id where d.id = 'ad40ee89-ec09-4bd9-bf0f-b56613c7bddf'
union all
select 'work_item_delivery_lines', l.id, l.work_item_id, l.quantity::text, l.actual_delivered_at, l.status, l.delivered_by, w.production_pedido_id
  from work_item_delivery_lines l left join work_items w on w.id = l.work_item_id where l.id = 'ad40ee89-ec09-4bd9-bf0f-b56613c7bddf'
union all
select 'work_item_codificado_transfers', t.id, t.work_item_id, null, null, t.status, null, w.production_pedido_id
  from work_item_codificado_transfers t left join work_items w on w.id = t.work_item_id where t.id = 'ad40ee89-ec09-4bd9-bf0f-b56613c7bddf';

-- 5) TODAS las entregas (internas) de los trabajos del pedido: lo que dejaría de contarse.
select 'header' as tipo, d.id, d.work_item_id, d.quantity::text as cantidad, d.actual_delivered_at, d.status::text as estado from work_item_deliveries d join work_items w on w.id = d.work_item_id where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all
select 'linea', l.id, l.work_item_id, l.quantity::text, l.actual_delivered_at, l.status from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
order by 5;

-- 6) Evidencia al cliente y Portal: entregas al cliente, regularizaciones, constancias de recepción, avisos push (si hay filas, REVISAR antes de anular).
select 'entregas_al_cliente' as que, count(*) as filas from production_pedido_client_deliveries where production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3' and voided_at is null
union all select 'regularizaciones', count(*) from production_pedido_production_adjustments where production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3' and voided_at is null
union all select 'constancias_recepcion_portal', count(*) from portal_receipt_confirmations where delivery_key like any (array['%ad40ee89-ec09-4bd9-bf0f-b56613c7bddf%'])
union all select 'avisos_push_pendientes_u_enviados (cliente del pedido, OP 26422)', count(*) from portal_push_outbox o join production_pedidos p on p.id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3' where o.client_id = p.portal_client_id and o.order_ref = p.op
union all select 'notificaciones_portal (cliente del pedido)', count(*) from portal_notifications n join production_pedidos p on p.id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3' where n.client_id = p.portal_client_id and (n.body ilike '%26422%' or n.title ilike '%26422%');

-- 7) IMPACTO SOBRE STOCK, LOTES, CALIDAD Y OTROS MOVIMIENTOS: filas, por tabla, que referencian los trabajos o el pedido. NO se revierte nada automáticamente:
--    cada fila con datos acá es un movimiento que Producción debe revisar a mano.
with ids as (select coalesce(array_agg(id::text), '{}') || array['42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'] as arr from work_items where production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'),
cols as (
  select c.table_name, c.column_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
   where c.table_schema = 'public' and c.column_name in ('work_item_id', 'production_pedido_id', 'pedido_id', 'parent_work_item_id', 'source_work_item_id', 'envasado_work_item_id', 'elaboracion_work_item_id')
     and c.table_name not in ('work_items', 'production_pedidos'))
select table_name, column_name,
       (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I where %I::text = any (%L::text[])', table_name, column_name, (select arr from ids)::text), false, true, '')))[1]::text::int as filas
  from cols order by 3 desc, 1;

-- 8) Lotes compartidos: trabajos del pedido cuyo lote/vínculo también usan trabajos de OTROS pedidos (esos lotes NO se tocan).
select table_name, column_name from information_schema.columns where table_schema = 'public' and (column_name ilike '%lote%') and table_name in (select table_name from information_schema.columns where column_name = 'work_item_id' and table_schema = 'public') order by 1;

-- 9) PROCEDENCIA (cómo nació): cronología del pedido, de sus trabajos y de la entrega, y si vino de un email importado. Solo lectura.
select 'pedido_creado' as cuando_que, p.created_at as cuando, p.created_by || ' (' || coalesce(p.created_by_sector, '') || ')' as quien, 'alta del pedido OP ' || coalesce(p.op, '') as detalle from production_pedidos p where p.id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all select 'estado: ' || coalesce(e.from_estado, '') || ' → ' || e.to_estado, e.created_at, e.actor_email || ' (' || e.actor_sector || ')', e.event || coalesce(' · ' || e.motivo, '') from production_pedido_status_events e where e.pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all select 'trabajo_creado ' || w.sector::text, w.created_at, w.created_by, coalesce(w.product, '') || ' · plan ' || coalesce(w.planned_quantity, '') || ' · origen ' || w.source::text from work_items w where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all select 'evento_operativo ' || o.type, o.created_at, o.actor_email || ' (' || o.actor_sector || ')', '' from operational_events o join work_items w on w.id = o.work_item_id where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all select 'entrega_registrada', l.actual_delivered_at, l.delivered_by || ' (' || l.delivered_by_sector || ') · creada ' || l.created_at::text, l.kind || ' ' || l.quantity::text || ' · remito ' || coalesce(l.remito, '-') from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.production_pedido_id = '42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3'
union all select 'borrador_email ' || d.status, d.created_at, coalesce(d.reviewed_by, '-'), left(d.payload::text, 200) from email_order_drafts d where d.payload::text ilike '%26422%' and d.payload::text ilike '%pielle%'
order by 2;
