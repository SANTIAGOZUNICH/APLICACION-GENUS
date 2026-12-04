-- Migración 0107 — DEPÓSITO › UBICACIONES: cambio SOLO VISUAL de distribución del mapa.
-- C01, D01 y E01 pasan al espacio vacío superior izquierdo, en la misma columna vertical que A01–A11 (x=10, ancho 54).
-- Solo cambia la geometría (x, y, w, h) y solo si la posición sigue en su lugar de siembra original (no pisa un cambio hecho desde la configuración).
-- NO cambia códigos, ids, zonas, orden, versión, contenido (materiales/clientes/stock) ni estado de ocupación. Las demás 33 posiciones no se tocan.
UPDATE "deposito_ubicaciones" AS u SET "x" = 10, "y" = v.y, "w" = 54, "h" = 30
FROM (VALUES ('ubi-c01', 4::double precision), ('ubi-d01', 38::double precision), ('ubi-e01', 72::double precision)) AS v(id, y)
WHERE u."id" = v.id AND u."x" = 98 AND u."w" = 52 AND u."h" = 36 AND u."y" IN (18, 72, 126);
