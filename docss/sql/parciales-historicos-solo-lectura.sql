-- SOLO LECTURA. Trabajos de Codificado nacidos de traspasos parciales cuyo «total declarado» no coincide con lo recibido
-- (quedaron con la cantidad PEDIDA antes de la corrección). No corrige nada: decidir caso por caso.
select c.id as trabajo_codificado, c.client as cliente, c.product as producto, c.order_number as op,
       c.planned_quantity as solicitada, c.packaging_total_units as total_declarado,
       coalesce(sum(t.quantity) filter (where t.status = 'ACTIVA'), 0) as recibida_real,
       c.operational_status as estado
  from work_items c
  join work_item_codificado_transfers t on t.work_item_id = c.parent_work_item_id
 where c.parent_work_item_id is not null and c.deleted_at is null
 group by c.id
having c.packaging_total_units is distinct from coalesce(sum(t.quantity) filter (where t.status = 'ACTIVA'), 0)
 order by cliente, producto;
