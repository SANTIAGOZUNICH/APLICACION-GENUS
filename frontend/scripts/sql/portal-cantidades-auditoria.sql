-- PORTAL — AUDITORÍA DE CANTIDADES (SOLO LECTURA; no modifica pedidos ni stock).
-- Lista los pedidos-producto cuya cantidad «solicitada» que mostraba el Portal con la lógica VIEJA (suma de lo planificado en los
-- trabajos de la etapa vigente: Elaboración mientras no entregó, después los trabajos de Envasado/Codificado sin los de tránsito)
-- difiere de la cantidad del pedido ORIGINAL de Producción (production_pedidos.q, en unidades). Caso testigo: pedido 26589 / PIELLE.
-- Regla nueva: solicitado = q; entregado al cliente = suma de las entregas reales (líneas ACTIVAS / entregas históricas sin líneas) de los
-- trabajos finales, solo con el pedido ENTREGADO (si no, 0); pendiente = 0 si el pedido está cerrado (ENTREGADO), si no q − entregado.
-- Uso:  psql "$DATABASE_URL" -f scripts/sql/portal-cantidades-auditoria.sql
-- Aproximación de la lógica vieja: no reproduce reprocesos ni «target» por entregas (deliverable_units); la columna
-- «solicitado_mostrado_antes» es la suma de planned_quantity, el origen del 260.
BEGIN READ ONLY;

with live as (
  select w.id, w.production_pedido_id, w.sector::text as sector, w.planned_quantity, w.unit, w.status::text as status, w.operational_status,
         exists (select 1 from work_items c where c.parent_work_item_id = w.id and c.deleted_at is null and c.operational_cancelled_at is null
                   and c.operational_status <> 'cancelado' and c.status::text <> 'CANCELADO') as tiene_hijo_codificado
    from work_items w
   where w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'
     and w.production_pedido_id is not null
), per as (
  select p.id as pedido_id, p.op, p.cliente, p.producto, p.estado, p.q as cantidad_pedido,
         count(l.id) as trabajos_vivos,
         string_agg(distinct l.sector, ', ') as sectores,
         string_agg(distinct coalesce(nullif(trim(l.unit), ''), '(sin unidad)'), ', ') as unidades_trabajos,
         coalesce(sum((select sum(dl.quantity) from work_item_delivery_lines dl where dl.work_item_id = l.id and dl.status = 'ACTIVA')) filter (where l.sector <> 'ELABORACION' and not (l.tiene_hijo_codificado and l.status in ('completo', 'entregado'))), 0) as entregado_real,
         -- Vieja: con trabajos aguas abajo manda su suma (sin tránsito); si solo hay Elaboración, la suma de Elaboración.
         case when bool_or(l.sector <> 'ELABORACION')
              then sum(case when l.sector <> 'ELABORACION' and not (l.tiene_hijo_codificado and l.status in ('completo', 'entregado'))
                            then coalesce(nullif(regexp_replace(l.planned_quantity, '[^0-9.]', '', 'g'), '')::numeric, 0) end)
              else sum(coalesce(nullif(regexp_replace(l.planned_quantity, '[^0-9.]', '', 'g'), '')::numeric, 0)) end as solicitado_mostrado_antes
    from production_pedidos p
    join live l on l.production_pedido_id = p.id
   where p.deleted_at is null
   group by p.id
)
select per.op as nro_pedido, per.cliente, per.producto, per.estado as estado_pedido,
       per.cantidad_pedido as cantidad_pedido_un,
       per.solicitado_mostrado_antes,
       per.solicitado_mostrado_antes - per.cantidad_pedido as diferencia,
       per.trabajos_vivos, per.sectores, per.unidades_trabajos,
       -- Entregado AL CLIENTE (regla nueva): entregas reales de los trabajos finales (sin tránsito Envasado→Codificado ni Elaboración,
       -- sin entradas sin cantidad) y solo con el pedido ENTREGADO por Producción.
       case when per.estado = 'ENTREGADO' then per.entregado_real else 0 end as entregado_cliente,
       case when per.estado = 'ENTREGADO' then 0 else greatest(0, per.cantidad_pedido) end as pendiente_nuevo,
       case when per.estado = 'ENTREGADO' then greatest(0, per.cantidad_pedido - per.entregado_real) else 0 end as diferencia_produccion
  from per
 where per.cantidad_pedido is not null
   and per.solicitado_mostrado_antes is distinct from per.cantidad_pedido
 order by abs(per.solicitado_mostrado_antes - per.cantidad_pedido) desc nulls last, per.op;

ROLLBACK;
