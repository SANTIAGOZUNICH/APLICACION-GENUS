# Portal Genus — veracidad de pedidos y entregas

Regla: lo **nuevo** se separa por evidencia: solicitado, programado, fabricado o entregado *entre sectores* nunca es «entregado al cliente», y la fecha de una entrega
interna nunca es la fecha de una entrega al cliente. Lo **histórico** conserva su estado; ante la duda se alerta, no se reescribe.

## Causa raíz (encontrada en el código; verificar en producción con `scripts/sql/portal-veracidad-auditoria.sql`)
1. **Cierre automático histórico.** Antes de #278, `closePedidoIfAllDelivered` dejaba el pedido en `ENTREGADO` (evento `ALL_WORK_DELIVERED`) en cuanto
   el último sector registraba su **entrega final interna**. El Portal trata `ENTREGADO` como «lo declaró Producción», así que esos pedidos
   figuraban entregados al cliente sin que nadie lo hubiera entregado, con `pedido_estado_at` = el instante del evento automático.
2. **Historial con entregas internas.** Para un pedido cerrado sin entregas al cliente registradas, el historial del Portal mostraba las
   *entregas finales del último sector* (movimientos internos) como entregas al cliente, con su fecha y cantidad (p. ej. «6.000 el 01/12»), y la
   fecha «entregado» caía en la última entrega interna. El filtro/orden por «fecha de entrega» y el Excel usaban esa misma fecha.
No se pudo contrastar con datos reales (sin acceso a producción): la consulta A del SQL lista exactamente qué pedidos tienen `SIN_EVIDENCIA`.

## Qué cambió
- **Estados históricos PRESERVADOS (corrección del #294).** El #294 reinterpretaba como «Listo para entregar» a todo pedido `ENTREGADO` sin entregas al cliente: una regresión
  masiva sobre pedidos legítimos. Ahora el estado `ENTREGADO` se respeta siempre. Lo que NO se inventa: fecha de entrega (un pedido cerrado solo por el cierre automático histórico
  no muestra fecha), filas de historial ni unidades «para retirar» (disponible = producido − entregado, y un pedido cerrado no tiene disponible).
- **Incertidumbre ⇒ alerta, no cambio.** `isClosureWithoutEvidence` (`lib/circuito/rules.ts`) identifica los `ENTREGADO` que solo tienen el cierre automático histórico; el detector (R12) abre una
  alerta interna. No cambia estados ni cantidades.
- **Fechas**: «entregado» = última entrega al cliente o fecha del cierre de Producción; nunca la de una entrega final interna. El historial lista solo `production_pedido_client_deliveries`.
- **Pestañas, resumen, filtros por fecha de entrega, orden y Excel** leen lo mismo (una sola fuente), por lo que heredan la corrección.
- **Detector** (`/api/cron/circuito-integridad`): R12 (ENTREGADO solo por cierre automático, ALTA → alerta interna a Producción/Administración/Dirección), R13 (trabajo asociado a un pedido de otro
  producto/cliente), R14 (pedidos duplicados: mismo cliente, OP, producto y cantidad). Solo marcan; no corrigen ni borran nada.
- No se modifica ni borra ningún dato histórico. Para dar por entregado un pedido marcado por R12: registrar la entrega al cliente o regularizar (`POST /api/v1/production-pedidos/{id}/regularize`).

## Pruebas
`rules.test.ts` (evidencia, R12–R14), `overview.test.ts`, `portal-veracidad.db.integration.test.ts` (Postgres, en CI), E2E del Portal.

## Cómo verificar en producción (solo lectura)
1. Ejecutar la consulta **A** de `scripts/sql/portal-veracidad-auditoria.sql`: las filas `SIN_EVIDENCIA` son las que el Portal dejó de mostrar como entregadas (ahora «Listo para entregar»).
2. Consultas **B** (duplicados), **C** (cruces) y **E** (todo lo de 6.000 u.) para ubicar el pedido que no debería existir; **D** con el id de un pedido para comparar entregas internas vs al cliente.
3. El detector (R12–R14) deja el mismo listado como alertas internas con el cron `circuito-integridad`.
4. Para dar un pedido por entregado: registrar la entrega al cliente o regularizar; para anular un duplicado: anularlo desde Pedidos. Nada de esto se hace automáticamente.

## Pedido de 6.000 u. que no debería existir
Sin acceso a producción no se corrigió nada especulativo. `scripts/sql/portal-pedido-6000-diagnostico.sql` (solo lectura) devuelve por cada pedido de 6.000 u. su trazabilidad completa (quién y cuándo lo cargó, vínculo con el cliente por ID o alias, pedidos idénticos, historial de estados, trabajos, entregas internas, entregas al cliente) para distinguir alta repetida, trabajo cruzado, cierre automático o entrega interna.
