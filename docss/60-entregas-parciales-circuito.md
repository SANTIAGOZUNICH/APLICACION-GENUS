# 60 · Entregas parciales: causas raíz y plan

## Causas raíz (verificadas en código)

| # | Síntoma | Causa |
|---|---|---|
| R1 | Codificado opera con 5.000 habiendo recibido 500 | `transferToCodificadoDurable` crea el trabajo receptor con `plannedQuantity` y `packagingTotalUnits` = cantidad asignada en Envasado; las entregas siguientes no los actualizan. |
| R2 | No se puede declarar sobreproducción al entregar a Codificado | Sin «realizadas», el tope es la cantidad asignada y no existe confirmación (`confirmProduced`) en esa vía. |
| R3 | Un parcial cierra el trabajo | La entrega que completa lo asignado pone `completo` (a Codificado) o `entregado` (a Producción). |
| R4 | La corrección/anulación (ya existente) tampoco actualizaba el total del receptor | `mutateTransfer` no tocaba el trabajo de Codificado. |
| R6 | El segundo aviso al cliente podía perderse | El trabajo de Codificado no heredaba `portal_client_id`: el disparo recorría todos los clientes y lo frenaba el antirrebote. |
| R5 | No hay aviso push de parcial listo | El push solo se emite por cambio de estado del pedido (un único LISTO). |

## Reglas

- Productor (Envasado): la cantidad pedida no es tope. Superar lo registrado como realizado exige confirmación y lo declara.
- Receptor (Codificado): solo opera sobre lo recibido (suma de entregas ACTIVAS). `packagingTotalUnits` = recibido. `plannedQuantity` queda como «solicitado».
- Un parcial nunca cierra el trabajo. Cerrar es una acción explícita, con la diferencia auditada; reabrir es trazable.
- Anular o corregir un parcial nunca deja al receptor por debajo de lo que ya procesó o entregó.
- Sin migraciones nuevas: se reutilizan las tablas 0077/0080/0102/0106 y `operational_events`.

## Cómo funciona

- Tarjeta (Envasado y Codificado): `ENTREGAS PARCIALES [+]`, historial, corregir/anular, finalizar y reabrir (Producción/Dirección).
- API: `GET /api/v1/work-partials?ids=` y `GET/POST /api/v1/work-items/[id]/partials`.
- Finalizar/reabrir: eventos `WORK_CLOSED` / `WORK_REOPENED`.
- Portal: listo = entregas del último sector − retiros; en producción = pedido − terminado; faltante solo con cierre explícito. Si lo pedido ya salió del último sector, figura «Listo» aunque falte finalizar.
- Push `LISTO_PARCIAL`: clave producto + acumulado.

## Límites

- Generar un remito registra la entrega al cliente (corregirlo o anularlo la ajusta); el borrador no. Nunca supera lo terminado sin entregar. La carga manual queda para lo que sale sin remito. Los remitos generados antes de esta función no se modificaron.
- Elaboración no tiene parciales en kg.
- Históricos: no se modificaron. Informe: `docss/sql/parciales-historicos-solo-lectura.sql`.

## Pruebas

`src/integration/parciales-circuito.db.integration.test.ts`, `scripts/e2e/run-parciales-circuito-local.sh`, `scripts/e2e/run-portal-parciales-e2e-local.sh`.
