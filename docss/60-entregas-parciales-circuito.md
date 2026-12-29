# 60 · Entregas parciales: causas raíz y plan

## Causas raíz (verificadas en código)

| # | Síntoma | Causa |
|---|---|---|
| R1 | Codificado opera con 5.000 habiendo recibido 500 | `transferToCodificadoDurable` crea el trabajo receptor con `plannedQuantity` y `packagingTotalUnits` = cantidad asignada en Envasado; las entregas siguientes no los actualizan. |
| R2 | No se puede declarar sobreproducción al entregar a Codificado | Sin «realizadas», el tope es la cantidad asignada y no existe confirmación (`confirmProduced`) en esa vía. |
| R3 | Un parcial cierra el trabajo | La entrega que completa lo asignado pone `completo` (a Codificado) o `entregado` (a Producción). |
| R4 | Una entrega a Codificado mal cargada no se puede corregir | No existe anulación ni corrección de `work_item_codificado_transfers`. |
| R5 | No hay aviso push de parcial listo | El push solo se emite por cambio de estado del pedido (un único LISTO). |

## Reglas

- Productor (Envasado): la cantidad pedida no es tope. Superar lo registrado como realizado exige confirmación y lo declara.
- Receptor (Codificado): solo opera sobre lo recibido (suma de entregas ACTIVAS). `packagingTotalUnits` = recibido. `plannedQuantity` queda como «solicitado».
- Un parcial nunca cierra el trabajo. Cerrar es una acción explícita, con la diferencia auditada; reabrir es trazable.
- Anular o corregir un parcial nunca deja al receptor por debajo de lo que ya procesó o entregó.
- Sin migraciones nuevas: se reutilizan las tablas 0077/0080/0102/0106 y `operational_events`.

## Orden de implementación (TDD)

1. Prueba de integración del ejemplo 5.000 (falla).
2. Servicios: R1, R2, R3, anulación/corrección (R4), cierre y reapertura.
3. API única `GET/POST /api/v1/work-items/[id]/partials`.
4. Sección «ENTREGAS PARCIALES [+]» en la tarjeta principal y en Codificado.
5. Portal: faltante definitivo y push `LISTO_PARCIAL` (R5).
6. Playwright, revisión, fusión.
