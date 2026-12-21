-- genus:reconcile-safe
-- Migración 0108 — INSUMOS: agrega COFIAS al catálogo (unidad: unidades). ADITIVA e IDEMPOTENTE (ON CONFLICT DO NOTHING).
-- Solo crea el ítem del catálogo: SIN stock inicial y SIN movimientos (el stock se carga después con los Ingresos del circuito de Insumos).
-- No toca retiros, movimientos, stock ME/MP ni otros insumos.
INSERT INTO "insumo_items" ("id", "name", "sort_order", "unit") VALUES ('cofias', 'COFIAS', 7, 'unidades') ON CONFLICT DO NOTHING;
