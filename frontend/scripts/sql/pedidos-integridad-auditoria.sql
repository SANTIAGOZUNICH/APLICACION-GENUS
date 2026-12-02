-- SOLO LECTURA. Auditoría de integridad de pedidos y cantidades (GENUS OS + Portal). Ejecutar en el SQL editor de Neon, de a UNA consulta por vez.
-- No modifica nada. Cada consulta devuelve las filas que requieren revisión humana (vacío = sin hallazgos de ese tipo).
-- Complementa: portal-veracidad-auditoria.sql (A–E) y portal-pedido-6000-diagnostico.sql (trazabilidad del pedido de 6.000 u.).

-- 1) NÚMEROS DE PEDIDO (OP) DUPLICADOS: mismo OP + cliente + producto en más de un pedido vivo (alta repetida).
select min(op) as op, min(cliente) as cliente, min(producto) as producto, count(*) as pedidos, array_agg(id order by created_at) as ids, array_agg(estado order by created_at) as estados, array_agg(q order by created_at) as cantidades
  from production_pedidos where deleted_at is null and coalesce(btrim(op), '') <> ''
 group by lower(btrim(op)), lower(btrim(coalesce(producto, ''))), lower(btrim(coalesce(cliente, ''))) having count(*) > 1;

-- 2) MISMO OP con CLIENTES distintos (posible cruce de numeración) — un OP debería pertenecer a un solo cliente.
select lower(btrim(op)) as op, count(distinct lower(btrim(coalesce(cliente, '')))) as clientes, array_agg(distinct cliente) as nombres
  from production_pedidos where deleted_at is null and coalesce(btrim(op), '') <> '' group by 1 having count(distinct lower(btrim(coalesce(cliente, '')))) > 1;

-- 3) HUECOS en la numeración correlativa (OP numéricos): números faltantes entre el mínimo y el máximo.
with n as (select distinct op::bigint as k from production_pedidos where op ~ '^[0-9]{1,9}$')
select g as faltante from generate_series((select min(k) from n), (select max(k) from n)) g where not exists (select 1 from n where n.k = g) order by 1 limit 200;

-- 4) PEDIDOS sin vínculo correcto con un cliente del Portal (sin ID y con nombre ambiguo o sin coincidencia).
select p.id, p.op, p.cliente, p.producto, p.estado, (select count(*) from portal_clients c where lower(btrim(c.display_name)) = lower(btrim(p.cliente))) as clientes_por_nombre
  from production_pedidos p where p.deleted_at is null and p.portal_client_id is null order by p.created_at desc limit 200;

-- 5) TRABAJOS HUÉRFANOS: vivos sin pedido, o con pedido eliminado.
select w.id, w.sector, w.operational_status, w.client, w.product, w.planned_quantity, w.production_pedido_id, (p.id is null and w.production_pedido_id is not null) as pedido_eliminado
  from work_items w left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
 where w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status <> 'cancelado' and p.id is null order by 7 desc, w.updated_at desc limit 200;

-- 6) CRUCES: trabajo de otro producto o cliente que el de su pedido (sin ninguna palabra en común).
select w.id as trabajo, w.sector, w.client as cliente_trabajo, w.product as producto_trabajo, p.id as pedido, p.op, p.cliente as cliente_pedido, p.producto as producto_pedido
  from work_items w join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
 where w.deleted_at is null and w.sector::text <> 'ELABORACION' and coalesce(w.product, '') <> '' and coalesce(p.producto, '') <> ''
   and not exists (select 1 from regexp_split_to_table(lower(w.product), '[^a-z0-9áéíóúñ]+') a(x) join regexp_split_to_table(lower(p.producto), '[^a-z0-9áéíóúñ]+') b(x) on a.x = b.x and length(a.x) >= 3)
 order by w.created_at desc limit 200;

-- 7) PARCIALES DUPLICADOS: misma cantidad en el mismo pedido y mismo instante (o mismo día), vigentes, con claves distintas.
select production_pedido_id, quantity, date_trunc('day', delivered_at) as dia, count(*) as veces, array_agg(id) as ids, array_agg(partial_no) as numeros
  from production_pedido_client_deliveries where voided_at is null group by 1, 2, 3 having count(*) > 1;

-- 8) PARCIALES: numeración repetida o con saltos dentro de un pedido (tras la migración 0106 no debería haber).
select production_pedido_id, array_agg(partial_no order by partial_no) as numeros, count(*) as vigentes
  from production_pedido_client_deliveries where voided_at is null group by 1
having count(*) <> count(distinct partial_no) or max(partial_no) > count(*) + (select count(*) from production_pedido_client_deliveries x where x.production_pedido_id = production_pedido_client_deliveries.production_pedido_id and x.voided_at is not null);

-- 9) ENTREGADO AL CLIENTE > PRODUCIDO (unidades que no existen). Producido = entregas finales del ÚLTIMO sector (sin tránsito a Codificado) + regularizaciones.
with fin as (
  select w.production_pedido_id as pid, sum(l.quantity)::float8 as producido
    from work_item_delivery_lines l join work_items w on w.id = l.work_item_id
   where l.status = 'ACTIVA' and w.deleted_at is null and w.sector::text in ('ENVASADO_MASIVO', 'ENVASADO_PREMIUM', 'CODIFICADO') and w.production_pedido_id is not null
   group by 1),
cli as (select production_pedido_id as pid, sum(quantity)::float8 as entregado from production_pedido_client_deliveries where voided_at is null group by 1),
adj as (select production_pedido_id as pid, sum(quantity)::float8 as regularizado from production_pedido_production_adjustments where voided_at is null group by 1)
select p.id, p.op, p.cliente, p.producto, p.q as solicitado, coalesce(fin.producido, 0) + coalesce(adj.regularizado, 0) as producido_aprox, cli.entregado
  from production_pedidos p join cli on cli.pid = p.id left join fin on fin.pid = p.id left join adj on adj.pid = p.id
 where p.deleted_at is null and cli.entregado > coalesce(fin.producido, 0) + coalesce(adj.regularizado, 0) + 0.000001;
-- (Aproximación: el sector final real depende del circuito; el detector R02 del cron usa la misma cuenta que el Portal y es la fuente exacta.)

-- 10) EXCEDENTES (informativo, normalmente legítimos): entregado al cliente por encima de lo solicitado.
select p.id, p.op, p.cliente, p.producto, p.q as solicitado, cli.entregado, cli.entregado - p.q as excedente
  from production_pedidos p join (select production_pedido_id as pid, sum(quantity)::float8 as entregado from production_pedido_client_deliveries where voided_at is null group by 1) cli on cli.pid = p.id
 where p.deleted_at is null and p.q is not null and cli.entregado > p.q + 0.000001 order by excedente desc limit 200;

-- 11) PEDIDOS CERRADOS (ENTREGADO) con unidades todavía disponibles o con trabajos abiertos.
select p.id, p.op, p.cliente, p.producto, p.q, p.estado,
       (select count(*) from work_items w where w.production_pedido_id = p.id and w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status not in ('entregado', 'cancelado', 'completo')) as trabajos_abiertos
  from production_pedidos p where p.deleted_at is null and upper(coalesce(p.estado, '')) = 'ENTREGADO'
   and exists (select 1 from work_items w where w.production_pedido_id = p.id and w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status not in ('entregado', 'cancelado', 'completo'));

-- 12) ENTREGAS INTERNAS tomadas como entrega al cliente: pedidos ENTREGADO cuyo único respaldo es el cierre automático histórico (ver portal-veracidad-auditoria.sql, consulta A).

-- 13) Cantidad solicitada modificada sin auditoría: pedidos cuya q cambió y no hay evento PEDIDO_Q_REDUCIDA (solo detecta reducciones auditadas; revisar manualmente los demás).
select p.id, p.op, p.cliente, p.producto, p.q, p.updated_at, p.updated_by from production_pedidos p
 where p.deleted_at is null and p.updated_at > p.created_at + interval '1 minute'
   and not exists (select 1 from production_pedido_status_events e where e.pedido_id = p.id and e.event = 'PEDIDO_Q_REDUCIDA')
 order by p.updated_at desc limit 50;
