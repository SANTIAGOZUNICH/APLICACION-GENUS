# Pedidos — identidad, correlatividad y cantidades (GENUS OS + Portal)

## Identidad y numeración
- Cada pedido tiene un `id` (uuid) único e inmutable; **todos los movimientos se vinculan por ese id** (trabajos `production_pedido_id`, entregas al cliente `production_pedido_id`, regularizaciones, eventos), nunca por nombre, producto, fecha o cantidad. El OP viaja con el pedido en todos los sectores y en el Portal (se lee del pedido; el parcial guarda además un *snapshot* `pedido_op`).
- OP automático: `MAX+1` bajo `pg_advisory_xact_lock` (altas simultáneas no repiten ni dejan huecos). **Nuevo:** un OP + cliente + producto identifica UN pedido; no se aceptan dos pedidos vivos iguales (`PEDIDO_DUPLICADO`), también en altas simultáneas y al editar. Un mismo OP con otros productos (otra línea del pedido), el mismo producto con otro OP o con otro cliente **sí** son válidos.
- No se renumera ni se toca nada histórico: los duplicados que ya existan los marca el detector (R14).

## Cantidades (una sola fuente: `quantities.ts` / `resolveProductGroup`)
Solicitada = `production_pedidos.q`. Terminada = entregas finales del último sector (sin tránsito a Codificado, sin duplicados) + regularizaciones. Entregada al cliente = suma de parciales vigentes. Disponible = terminada − entregada. Pendiente = solicitada − terminada. **Excedente** = max(terminada, entregada) − solicitada (solo se muestra si existe). Una entrega interna nunca es entrega al cliente.

## Parciales (migración 0106, aditiva)
- `partial_no` correlativo por pedido (MAX+1 sobre todos, anulados incluidos, bajo el bloqueo del pedido; índice único parcial entre vigentes), `pedido_op`, `lot` opcional, `replaces_id`. Responsable = `registered_by`; fecha real = `delivered_at`; id propio.
- **El límite de una entrega es lo realmente terminado y disponible, no lo solicitado.** Si el total supera lo solicitado el servidor exige `confirmExcess` (`EXCESS_REQUIRES_CONFIRMATION`) y la pantalla avisa y pide confirmar. 6.000 solicitadas · 2.500 + 2.000 + 1.700 = 6.200 · excedente 200 · pendiente 0 es válido. No se pueden entregar unidades inexistentes.
- Corrección autorizada (`PATCH …/client-deliveries`, Producción/Administración/Dirección): anula el parcial con motivo y crea su reemplazo con el **mismo número**, en una transacción, idempotente por clave y auditada.
- Idempotencia por clave (una clave de otro pedido se rechaza), serialización por pedido (`for update`).
- No se cierra un pedido por alcanzar lo solicitado mientras haya trabajos abiertos o unidades disponibles (el estado se deriva de la evidencia); el cierre con merma sigue siendo el mecanismo autorizado.

## PEDIDOS para todos los sectores
Pestaña única «Pedidos» en el registro de sectores (Producción la conserva primera con la vista completa; el resto recibe `PedidosReadonlyView`; Depósito pasa de la consulta mínima a esta). Datos: `GET /api/v1/production-pedidos/readonly` (cualquier actor con sesión y sector válido; sin POST/PATCH/DELETE). Las escrituras no cambian: crear/editar/eliminar = Producción; entregas = Producción/Administración/Depósito/Dirección; corregir/regularizar = Producción/Administración/Dirección, todo exigido en el servidor. El Portal no usa esta ruta ni sus permisos.

## Detector (cron `circuito-integridad`, sin sistema paralelo)
R02 ahora solo marca entregado > **producido** (excedente legítimo ya no alerta); R03 pasa a BAJA «excedente legítimo» (solo registro); nuevos R12–R15 (entregado sin evidencia, cruce, duplicados, trabajos huérfanos). Solo alertan; no corrigen históricos.

## Auditoría de datos reales (solo lectura)
`scripts/sql/pedidos-integridad-auditoria.sql` (13 consultas: OP duplicados, mismo OP con clientes distintos, huecos de numeración, pedidos sin vínculo, huérfanos, cruces, parciales duplicados/numeración, entregado > producido, excedentes, cerrados con trabajos abiertos, cantidades modificadas) + `portal-veracidad-auditoria.sql` + `portal-pedido-6000-diagnostico.sql`. Ejecutarlas en el SQL editor de Neon, una por vez; vacío = sin hallazgos de ese tipo.
