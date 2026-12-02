# Portal Genus — veracidad de pedidos y entregas

Regla: **solo se muestra como entregado lo que tiene evidencia de entrega al cliente.** Solicitado, programado, fabricado o entregado
*entre sectores* nunca es «entregado al cliente», y la fecha de una entrega interna nunca es la fecha de una entrega al cliente.

## Causa raíz (encontrada en el código; verificar en producción con `scripts/sql/portal-veracidad-auditoria.sql`)
1. **Cierre automático histórico.** Antes de #278, `closePedidoIfAllDelivered` dejaba el pedido en `ENTREGADO` (evento `ALL_WORK_DELIVERED`) en cuanto
   el último sector registraba su **entrega final interna**. El Portal trata `ENTREGADO` como «lo declaró Producción», así que esos pedidos
   figuraban entregados al cliente sin que nadie lo hubiera entregado, con `pedido_estado_at` = el instante del evento automático.
2. **Historial con entregas internas.** Para un pedido cerrado sin entregas al cliente registradas, el historial del Portal mostraba las
   *entregas finales del último sector* (movimientos internos) como entregas al cliente, con su fecha y cantidad (p. ej. «6.000 el 01/12»), y la
   fecha «entregado» caía en la última entrega interna. El filtro/orden por «fecha de entrega» y el Excel usaban esa misma fecha.
No se pudo contrastar con datos reales (sin acceso a producción): la consulta A del SQL lista exactamente qué pedidos tienen `SIN_EVIDENCIA`.

## Qué cambió
- **Evidencia** (`isClosureWithoutEvidence`, `lib/circuito/rules.ts`; la usa el Portal y GENUS OS vía `loadFacts`): `ENTREGADO` por cierre automático, sin entregas al cliente,
  sin regularización, sin cierre con merma autorizado y sin edición posterior ⇒ **no es entregado** (queda «Listo para entregar» con lo producido disponible), sin fecha ni historial.
  Un cierre manual de Producción, una entrega al cliente, una regularización o un cierre con merma autorizado SÍ son evidencia.
- **Fechas**: «entregado» = última entrega al cliente o fecha del cierre de Producción; nunca la de una entrega final interna. El historial lista solo `production_pedido_client_deliveries`.
- **Pestañas, resumen, filtros por fecha de entrega, orden y Excel** leen lo mismo (una sola fuente), por lo que heredan la corrección.
- **Detector** (`/api/cron/circuito-integridad`): R12 (ENTREGADO sin evidencia, ALTA → alerta interna a Producción/Administración/Dirección), R13 (trabajo asociado a un pedido de otro
  producto/cliente), R14 (pedidos duplicados: mismo cliente, OP, producto y cantidad). Solo marcan; no corrigen ni borran nada.
- No se modifica ni borra ningún dato histórico. Para dar por entregado un pedido marcado por R12: registrar la entrega al cliente o regularizar (`POST /api/v1/production-pedidos/{id}/regularize`).

## Pruebas
`rules.test.ts` (evidencia, R12–R14), `overview.test.ts`, `portal-veracidad.db.integration.test.ts` (Postgres, en CI), E2E del Portal.

## Cómo verificar en producción (solo lectura)
1. Ejecutar la consulta **A** de `scripts/sql/portal-veracidad-auditoria.sql`: las filas `SIN_EVIDENCIA` son las que el Portal dejó de mostrar como entregadas (ahora «Listo para entregar»).
2. Consultas **B** (duplicados), **C** (cruces) y **E** (todo lo de 6.000 u.) para ubicar el pedido que no debería existir; **D** con el id de un pedido para comparar entregas internas vs al cliente.
3. El detector (R12–R14) deja el mismo listado como alertas internas con el cron `circuito-integridad`.
4. Para dar un pedido por entregado: registrar la entrega al cliente o regularizar; para anular un duplicado: anularlo desde Pedidos. Nada de esto se hace automáticamente.
