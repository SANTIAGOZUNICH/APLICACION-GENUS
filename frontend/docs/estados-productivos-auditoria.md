# Estados productivos: «asignar NO es entregar» — auditoría y corrección

Alcance: estado productivo de GENUS OS (`production_pedidos.estado`, Producción / Elaboración / Envasado / Codificado / Entregas, indicadores)
y del Portal de Clientes (estado comercial, barra del camioncito, avisos push). Referencias `archivo:línea` = código **antes** del cambio
(commit `7d13d62`); entre corchetes, dónde quedó la corrección.

## 1. Causa raíz

El sistema trataba **asignación/planificación** como **avance real**. Había cinco señales paralelas que adelantaban el estado sin que
ningún sector hubiera entregado nada:

| # | Dónde | Qué hacía mal |
|---|---|---|
| 1 | `src/lib/planning/work-assignment-service.ts:185-230` (`targetPedidoStatusForSector` + `touchPedidoOnAssign`) | Al **asignar** un trabajo a Envasado/Codificado escribía `production_pedidos.estado = EN_ENVASADO / EN_CODIFICADO` (evento `WORK_ITEM_ASSIGNED`). Es el punto exacto donde se confundía asignación con entrega. |
| 2 | `src/lib/portal/stage-rules.ts:184,193` (`down.length === 0`) | El Portal pasaba a «En envasado» apenas **existía** un trabajo de Envasado/Codificado (aunque fuera una asignación sin entrega de Elaboración). |
| 3 | `src/lib/portal/overview.ts:296` (`started`) | `r.sector !== "ELABORACION" \|\| …` y `pedidoSentToSector(EN_ENVASADO…)`: un trabajo asignado a Envasado ya contaba como «iniciado». |
| 4 | `src/lib/portal/stage-rules.ts:243-273` (`marks`, `allReady`) y `src/lib/portal/availability-service.ts` | «Listo para entregar» salía de una **marca manual** («Marcar listo») del sector, posible con el trabajo recién terminado y **antes** de que el último sector registrara su entrega. |
| 5 | `src/lib/portal/client-link-rules.ts:66-79` + `overview.ts:300-302` (`manualStageOf`, `pedidoEstadoOverride`) | El estado del pedido editado a mano (`LISTO_PARA_ENTREGAR`, `EN_ENVASADO`, `EN_CODIFICADO`) **forzaba** «Listo» y «En envasado» en el Portal, incluso sin trabajos. |
| 6 | `src/lib/planning/circuit/delivery-core.ts:755` (`closePedidoIfAllDelivered`) | La entrega final del último sector marcaba el pedido **ENTREGADO** (no «listo»): se mezclaban «el sector terminó y entregó» con «el cliente recibió». |
| 7 | `src/lib/portal/notify-service.ts:36` | Los avisos internos «Tu producto está listo» salían por **marca**, y «Registramos una entrega» por cada línea de entrega del sector. |

Además, el estado `EN_CODIFICADO` solo se escribía por asignación; el traspaso real Envasado → Codificado dejaba `EN_ENVASADO`
(`codificado-handoff-service.ts:175-205`).

## 2. Eventos reales que usa cada estado (fuente única)

Una sola derivación pura: `deriveProductStage` (`src/lib/portal/stage-rules.ts`) → `deriveClientProductStatus` →
`deriveClientOrderStatus` (`src/lib/portal/order-status.ts`, sin cambios de fondo). Ningún cálculo paralelo: el push
(`push-service.ts`), el seguimiento del portal (`overview.ts`) y los avisos internos (`notify-service.ts`) llaman a `buildOverview`.
GENUS OS persiste `production_pedidos.estado` con escritores que usan **los mismos eventos**:

| Evento real (tabla / campo) | Quién lo escribe | Efecto en `production_pedidos.estado` | Estado del Portal |
|---|---|---|---|
| Asignar a Elaboración (`work_items`, `ITEM_ASSIGNED`) | `work-assignment-service` | `EN_ELABORACION` (Producción envió el pedido a Elaboración) | «En elaboración» |
| **Elaboración entrega a Envasado** (`operational_events` `SENT_TO_ENVASADO` en Elaboración + `RECEIVED_FROM_ELABORACION` en Envasado) | `elaboracion-handoff.ts:194-` | `EN_ENVASADO` | «En envasado» |
| **Envasado entrega a Codificado** (`work_item_codificado_transfers`, `sent_to_codificado_at`, `via_codificado`) | `codificado-handoff-service.ts`, `codificado-transfer-service.ts` | `EN_CODIFICADO` (interno) | «En envasado» (se mantiene hasta que Codificado entrega) |
| **Entrega final del último sector** (`work_item_deliveries` + `work_item_delivery_lines` ACTIVAS: Envasado en circuito A, Codificado en B) | `delivery-core.ts` (`recordDeliveryInTx`) | `LISTO_PARA_ENTREGAR` cuando **todos** los trabajos del último sector entregaron | «Listo para entregar» |
| **Entrega efectiva al cliente** (`production_pedidos.estado = ENTREGADO`, registrada por Producción) | Producción (edición del pedido) | `ENTREGADO` | «Entregado» |
| «Rehacer» sobre Elaboración (`rework_requested_at`) | `reworkWorkItemDurable` | vuelve a `EN_ELABORACION` (desde `EN_ENVASADO`/`EN_CODIFICADO`) | «En elaboración» |

**No** mueven el estado: asignar a un sector, programación semanal (`weekly_plans`/`planned_date`), reprogramar, crear la orden de envasado
(OA), aparecer en la tabla de Envasado/Codificado, ni «Marcar listo para entregar» (queda como constancia/auditoría).

## 3. Matriz ANTES / DESPUÉS

| Situación | ANTES (Portal / GENUS OS) | DESPUÉS (Portal / GENUS OS) |
|---|---|---|
| Asignar a Envasado sin entrega de Elaboración | «En envasado» / `EN_ENVASADO` | «En elaboración» / sin cambio |
| Reprogramar o crear la OA de Envasado | cambiaba el cálculo del inicio | sin cambio |
| Elaboración entrega a Envasado | «En envasado» (ya estaba) | «En envasado» / `EN_ENVASADO` + push (único disparo) |
| Producto sin Elaboración, asignado a Envasado | «En envasado» | «Pedido programado» hasta que el sector ejecuta (avance/entrega/traspaso); luego «En envasado» |
| Asignar a Codificado | `EN_CODIFICADO` / «En envasado» | sin cambio |
| Envasado entrega a Codificado | «En envasado», `EN_ENVASADO` | «En envasado» (portal) / `EN_CODIFICADO` (interno) |
| «Marcar listo» sin entrega final | «Listo para entregar» + push | sin cambio (la marca no cuenta) |
| Estado del pedido editado a `LISTO_PARA_ENTREGAR` a mano | «Listo para entregar» | no es evidencia: se calcula desde las entregas |
| Envasado (circuito A) entrega final completa | «Entregado» + `ENTREGADO` | **«Listo para entregar»** + `LISTO_PARA_ENTREGAR` + push |
| Codificado (circuito B) entrega final completa | «Entregado» | **«Listo para entregar»** + `LISTO_PARA_ENTREGAR` |
| Entrega parcial del último sector | «Listo» con lo marcado | «En envasado» con disponible = lo entregado y pendiente = el resto |
| Entrega efectiva al cliente | (era la misma entrega final) | «Entregado» + `ENTREGADO` + push |
| «Rehacer» sobre Elaboración | seguía «En envasado» | vuelve a «En elaboración» (sin push) |
| Entregas listadas al cliente / «Confirmar recepción» | desde la entrega final | solo cuando el producto está «Entregado» |

## 4. Decisiones

- **Circuito** (A sin Codificado / B con Codificado) se determina por relaciones reales: trabajo en sector `CODIFICADO`, `via_codificado`,
  `sent_to_codificado_at` o trabajo hijo vinculado (`parent_work_item_id`). Nunca por nombre de producto.
- **Producto sin Elaboración**: ingreso real a Envasado = el sector ya ejecutó (estado en curso/avance/entrega/traspaso). La asignación no cuenta.
- **Trabajo de tránsito**: un trabajo de Envasado cuyo total pasó a Codificado por traspasos (tiene hijo de Codificado y terminó) no cuenta de nuevo;
  un trabajo de Codificado **solo asignado** (sin avance) no bloquea el «Listo» si otro de Codificado ya recibió el traspaso real.
- **Entregas parciales / varios lotes / varios productos**: el producto es «Listo» solo con todo cubierto por entregas finales; un pedido es «Listo»
  solo si todos sus productos vigentes lo están (se conserva el progreso por producto). Con varios lotes de Elaboración se avanza cuando **todos** entregaron.
- **Rehacer** sobre Elaboración retira la entrega: Portal y GENUS OS vuelven a Elaboración; al re-entregar no se repite el aviso (el estado ya notificado no baja).
- **Anular/corregir una entrega final**: el pedido vuelve de `LISTO_PARA_ENTREGAR` a su estado previo (`reopenPedidoIfNotAllDelivered`); el Portal retrocede sin reenviar.
- **Histórico**: los pedidos que el cierre automático anterior dejó `ENTREGADO` siguen `ENTREGADO` (no se modifican registros históricos ni se avisa de nuevo).
- **Sin campos nuevos**: no hay migración 0101; todo se deriva de eventos/registros ya persistidos.

## 5. Datos existentes y notificaciones

- El Portal **deriva** el estado al leer: el estado guardado en `production_pedidos` ya no adelanta nada, así que se corrige solo al desplegar.
- GENUS OS (estado persistido): `scripts/sql/estados-productivos-backfill.sql` (idempotente, transaccional, solo corrige estados escritos por una
  asignación sin entrega real; deja el evento `BACKFILL_ESTADOS_PRODUCTIVOS`; no toca entregas ni estados editados a mano). Auditoría de solo lectura:
  `scripts/sql/estados-productivos-auditoria.sql`.
- **Sin notificaciones retroactivas**: el estado ya notificado por pedido (`portal_push_order_state`) solo sube, nunca baja ni reenvía; los pedidos que
  aparecen ya en Listo/Entregado se registran en silencio; el baseline al habilitar un cliente no avisa. Consecuencia conocida: un cliente que ya recibió
  un aviso adelantado (p. ej. «Listo» por una marca) **no** recibirá otro aviso de «Listo» en el momento real (evita duplicados).
- Avisos internos del portal (`notify-service.ts`): «listo» por entrega final (una por línea, clave `ready:line:<id>`; las de más de 48 h se registran
  leídas); «Registramos una entrega» solo para productos ya «Entregados».

## 6. Pruebas

- Unitarias: `stage-rules.test.ts`, `overview.test.ts`, `client-link-rules.test.ts`, `demo-data.test.ts`, `work-assignment-service.test.ts`.
- Integración Postgres descartable: `estados-productivos.db.integration.test.ts` (pruebas 1-11 con servicios reales + backfill + piloto sin retroactivos),
  `portal-clientes`, `portal-disponibilidad`, `portal-push`, `portal-notificaciones`, `portal-real-flow`, `delivery-group-sync`, `remitos-entregas-parciales`.
- E2E Chromium: `npm run test:e2e:estados-productivos` (usuarios ADMINISTRACION y PRODUCCION), `test:e2e:portal`, `test:e2e:circuito`.
- Pruebas viejas que codificaban la lógica anterior y se actualizaron: ver el informe de la entrega (marcas ⇒ Listo; entrega final ⇒ Entregado;
  asignación a Envasado ⇒ `EN_ENVASADO`; estado manual LISTO/EN_ENVASADO como vía de Portal).

## 7. Pendientes conocidos (no verificados)

- Scripts E2E Chromium que todavía codifican la lógica anterior (marca ⇒ Listo, entrega final ⇒ Entregado) y NO se actualizaron ni corrieron:
  `portal-disponibilidad-validate.mjs` (ya fallaba en `main`), `portal-notificaciones-validate.mjs` (pasos 4b, 5a/5b y 6).
  `portal-vinculo-validate.mjs` y `portal-usuarios-validate.mjs` se actualizaron (entrega final en lugar de marca) pero no se corrieron.
- `circuito-validate.mjs`: 9 comprobaciones de la sección «Envasado → entrega final con cajas / parciales» fallan igual en `main` (pre-existente).
- Consulta de auditoría y backfill: verificados contra Postgres descartable, nunca contra producción.

## 8. Vista derivada en GENUS OS (caso real PIELLE) — sin depender de SQL manual

**Caso:** cliente PIELLE, SERUM AH+NIA+PDRN, 6.000 u, Envasado Premium: figuraba «EN ENVASADO» en GENUS OS sin que Elaboración hubiera entregado
(el código anterior escribía `production_pedidos.estado` al asignar). El Portal ya lo mostraba bien; GENUS OS seguía leyendo el valor guardado.

**Resolver único (servidor, solo lectura).** `resolveProductGroup` (`src/lib/portal/overview.ts`) arma el estado de un pedido-producto con
`deriveProductStage` + `deriveClientProductStatus` desde los trabajos vivos, entregas reales, eventos (`SENT_TO_ENVASADO`, `RECEIVED_FROM_ELABORACION`)
y traspasos a Codificado. Lo usan **igual** el Portal (`buildOverview`) y GENUS OS (`resolvePedidoEstados`, `src/lib/production-pedidos/estado-real.ts`;
mapeo puro en `estado-real-rules.ts`): `ELABORACION→EN_ELABORACION`, `ENVASADO→EN_ENVASADO`, `CODIFICADO→EN_CODIFICADO` (el Portal lo muestra «En envasado»),
`LISTO→LISTO_PARA_ENTREGAR`, `ENTREGADO→ENTREGADO`; recibido/programado → `INGRESO`. El valor guardado se **ignora al mostrar** (no se reescribe nada);
solo cuentan las dos declaraciones explícitas de Producción (`ENTREGADO`, `EN_ELABORACION`). Un pedido **sin trabajos vivos** conserva el estado cargado
(no hay evidencia que lo contradiga).

**Lecturas corregidas (GENUS OS):**

| Lectura | Dónde | Cambio |
|---|---|---|
| Pedidos de Producción (tabla, tarjetas, formulario) y buscador de «Asignar trabajo» (`GET /api/v1/production-pedidos`) | `src/lib/production-pedidos/service.ts` (`withRealEstado`, `listUnchecked`) | `estado` = real; `estadoPersistido` expone lo guardado cuando difiere; el filtro por estado se aplica sobre el estado real (antes era SQL sobre el guardado) |
| Respuesta de editar pedido y de edición por celda | `service.ts` (`update`, `patchCells`) | devuelven el estado real; guardar el formulario con el estado mostrado **no** reescribe el guardado (solo un cambio explícito, p. ej. `ENTREGADO`, se persiste) |
| Dashboard / indicadores (Pedidos activos, en despacho, entregados) | `src/lib/dashboard/data-source.ts`, `kpi-definitions.ts` | los pedidos se cargan con el estado real |
| Elaboración, Envasado Masivo/Premium, Codificado, Entregas, seguimiento | — | no leían `production_pedidos.estado` (muestran el estado operativo del trabajo); sin cambios |
| Escritores (asignación, entrega, traspaso, anulación) | `work-assignment-service`, `delivery-core`, `codificado-*` | siguen usando el guardado solo para decidir si escriben (monotonía); no se mostraba |

Además se endureció `elaboracionHandedOff` (`stage-rules.ts`): con varios lotes de Elaboración, si algún lote ya registró `SENT_TO_ENVASADO`, los lotes
**terminados pero sin entregar** ya no se dan por entregados por la regla heredada (antes bastaba un `RECEIVED_FROM_ELABORACION`).

**Auto-corrección persistida: NO se implementó (decisión).** La derivación en lectura cubre Producción, Asignar, indicadores y el Portal; una escritura
automática agregaría riesgo (carreras con los escritores, eventos de auditoría masivos) sin cambiar nada de lo que se ve. El valor guardado adelantado queda
en la base como dato inerte (no genera avisos: el push y los avisos internos salen de `buildOverview`, que no lo usa como evidencia). Si se quiere limpiarlo,
`scripts/sql/estados-productivos-backfill.sql` sigue siendo un complemento **opcional** (idempotente, con evento de auditoría); ya no es necesario para ver el estado correcto.

**Sin notificaciones.** Ni derivar ni recargar escriben ni encolan nada; las pruebas comparan el conteo de `portal_push_outbox`, `portal_notifications`,
`os_notifications` y entregas push antes/después de mostrar un pedido con estado adelantado (idéntico). Los avisos siguen saliendo solo por transición real
(el estado ya notificado nunca baja ni reenvía).

**Pruebas del caso PIELLE:** `estado-real-rules.test.ts` (unitaria: mismo resultado GENUS OS = Portal para la secuencia de 5 pasos, estado adelantado,
varios lotes, parcial, A/B, Rehacer, entrega anulada, sin trabajos); `estados-productivos.db.integration.test.ts` (Postgres: los 5 pasos con servicios reales,
lectura por `pedidos.list` y Dashboard, estado guardado `EN_ENVASADO`/`LISTO_PARA_ENTREGAR` simulado, conteos de notificaciones sin cambio, formulario que
no reescribe lo guardado); `estados-productivos-validate.mjs` (E2E Chromium: bloque PIELLE por API de Producción + Portal).

**Qué comprobar en producción con PIELLE:** al desplegar, el pedido debe verse «EN ELABORACIÓN» en Producción y «En elaboración» en el Portal sin ejecutar SQL;
cuando Elaboración registre la entrega a Envasado Premium pasa a «EN ENVASADO» (un solo aviso al cliente si su piloto está habilitado). Ningún pedido existente
debe generar avisos al desplegar.

## 9. EN ELABORACIÓN al llegar la fecha programada de Elaboración

**Regla.** Asignar Elaboración ya no alcanza (el #278 la dejaba «En elaboración» desde la asignación). El campo es `work_items.planned_date`
(fecha programada, día calendario). Para un producto en la etapa Elaboración (sin entrega a Envasado):

- fecha futura, sin avance real: estado inicial existente, «Pedido programado» (Portal) / `INGRESO` (GENUS OS, Dashboard);
- hoy >= fecha programada: «En elaboración» automáticamente (sin botones ni estados nuevos);
- avance real (trabajo de Elaboración fuera de `pendiente` o con avance registrado): «En elaboración» aunque se reprograme a futuro; sin avance ni entrega, reprogramar a futuro vuelve al estado inicial;
- se mantiene «En elaboración» hasta que Elaboración entrega a Envasado (`SENT_TO_ENVASADO`), igual que antes; el resto de transiciones del #278 no cambia.
- **Varios lotes:** «En elaboración» si ALGÚN lote con fecha ya llegó a ella. Un lote sin fecha no cuenta cuando otros sí tienen fecha.
- **Sin fecha programada** en ningún lote de Elaboración: se conserva la regla anterior (pedido enviado a Elaboración = elaborando desde la asignación).
- «Hoy» = fecha calendario de `America/Argentina/Buenos_Aires` (`buenosAiresToday(now)`, no UTC): 23:59 BA del 1/12 sigue siendo 1/12; 00:00 BA del 2/12 ya es 2/12.

**Fuente única.** `deriveProductStage(works, { today })` expone `scheduleReached` (`elaboracionScheduleReached`); `resolveProductGroup(rows, facts, today)`
decide `started`. Lo usan Portal (`buildOverview`, `today` sale de `now`), GENUS OS y Dashboard (`resolvePedidoEstados(db, pedidos, now)`). `now` es inyectable.

**Aviso «se está elaborando».** No hay lógica nueva de envío: el cron `/api/cron/portal-push` (cada 2 min) recalcula el Portal con `now`, ve el salto Recibido a Elaboración
y `detectTransitions` emite UN evento `ELABORACION` (índice único del outbox). El estado ya notificado por pedido (`portal_push_order_state`) solo sube:
reprogramar a futuro no baja lo notificado y volver a la misma fecha no reenvía. **Sin retroactivos:** pedidos que el cálculo anterior ya avisó como elaborando
(rango 3) no reenvían al llegar la fecha; el envío general a clientes reales sigue gobernado por el piloto/interruptor, sin cambios.

**Pruebas.** Nueva `src/lib/portal/estado-elaboracion-fecha.test.ts` (borde BA, PIELLE, lotes, reprogramación, worker simulado). Las pruebas del #278 que
codificaban «asignado/enviado = en elaboración» siguen válidas solo para trabajos SIN fecha programada (regla heredada).

## 10. Entregas parciales al cliente y cantidades disponibles para retirar (migración 0102)

**Cuatro cantidades distintas** (una sola fuente: `src/lib/portal/quantities.ts`, vía `resolveProductGroup`; la usan tarjeta, detalle, historial, `/entregas/api/overview`, push, GENUS OS y Dashboard):

| Cantidad | Fórmula |
|---|---|
| Solicitado | `production_pedidos.q` |
| Finalizado productivo | entregas finales del último sector (`work_item_delivery_lines`/`work_item_deliveries`), sin tránsitos internos, sin Elaboración, sin duplicados |
| Entregado (al cliente) | suma de `production_pedido_client_deliveries` no anuladas. Pedido cerrado por Producción (ENTREGADO manual) = `max(registradas, finalizado)` |
| Disponible para retirar | `max(0, finalizado − entregado)`; 0 si el pedido está cerrado |
| Pendiente de fabricación | `max(0, solicitado − finalizado)`; 0 si está cerrado (la merma no es pendiente) |

**Estado.** LISTO PARA ENTREGAR cuando el último sector terminó y queda disponible (o aún no se retiró nada). ENTREGADO cuando el cliente retiró todo lo producido y no hay fabricación pendiente
(disponible = 0 y pendiente = 0, con al menos una entrega registrada) o cuando Producción cierra el pedido (`estado = ENTREGADO`, con o sin merma). Un pedido puede tener unidades entregadas y listas a la vez.
Las demás transiciones de #278/#279 no cambian.

**Fuente de «entregado al cliente».** No existía un registro vinculado por ID: `deposito_despachos` solo se vincula por texto (`pedido_op`, cliente, producto) y `work_item_deliveries` son entregas entre sectores.
Tabla nueva `production_pedido_client_deliveries` (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key único, voided_at/by/reason). No se migran ni inventan entregas históricas; no toca stock.
Un pedido ENTREGADO histórico sin registros conserva lo que mostraba (entregas finales del último sector).

**Registrar la entrega (GENUS OS).** Producción → Pedidos → «Entrega al cliente» (cantidad + fecha, nota opcional, historial y «Anular»). API: `GET/POST/DELETE /api/v1/production-pedidos/{id}/client-deliveries`
(sectores PRODUCCION, ADMINISTRACION, DEPOSITO, DIRECCION y superadmin). Idempotente por clave, serializa por pedido (`for update`) y rechaza lo que supere el disponible. Anular es borrado lógico y devuelve lo disponible.

**Cargar entregas ya hechas fuera del sistema (p. ej. 26492: 2.640 el 30/11).** Abrir «Entrega al cliente» del pedido, cantidad 2640, fecha 30/11, Registrar. El pedido queda 5.000 / 2.640 entregado / 2.360 listo / 0 pendiente de fabricación, LISTO PARA ENTREGAR.
Equivalente por SQL (solo si hace falta; reemplazar el id del pedido y el usuario):
`insert into production_pedido_client_deliveries (production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key) values ('<id pedido>', 2640, '2026-11-30T12:00:-03:00', '<email>', 'carga histórica', 'hist-26492-20261130');`

**Notificaciones.** Sin cambios de motor: «LISTO» sale en la transición real del último sector; «ENTREGADO» cuando el estado pasa a ENTREGADO (una vez; el estado ya notificado nunca baja ni reenvía). Una entrega parcial no reenvía «listo» ni marca ENTREGADO, y no genera el aviso interno «Registramos una entrega»
(solo productos ya Entregados). Recargar/desplegar no emite nada. Sin la migración 0102 aplicada, la lectura ignora las entregas al cliente (no rompe).

## 11. Reabrir pedidos cerrados por error, entregas históricas y regularización de producción (migración 0103)

**Causa en el 26492.** Pedido cerrado a mano como ENTREGADO con finalizado productivo registrado de 2.640 sobre 5.000 solicitadas. En un pedido cerrado, `entregado = max(registradas, finalizado)` toma el finalizado del último sector como «entregado»
y disponible/pendiente se anulan por «cerrado» (Solicitado 5.000 · Entregado 2.640 · Disponible 0 · Pendiente 0). El formulario decía «no hay entregas» porque no existían filas en `production_pedido_client_deliveries`.
Las 2.360 restantes estaban fabricadas pero el sistema nunca lo registró.

**Diseño (fuente única `quantities.ts` + `resolveProductGroup`).**
- **Reabrir pedido** (`POST /api/v1/production-pedidos/{id}/regularize` `{action:"reopen",reason}`; PRODUCCION/ADMINISTRACION/DIRECCION/superadmin; motivo obligatorio). Serializado por pedido (`for update`) e idempotente: si el pedido ya no está ENTREGADO no hace nada.
  Reconoce las entregas finales del último sector como entregas al cliente **históricas** (`origin='historico'`, fecha y cantidad originales, `source_key` único por registro de origen: nunca doble conteo, reabrir dos veces no duplica; si ya había entregas registradas solo completa hasta lo producido).
  Deja `production_pedidos.estado` en el estado DERIVADO de la evidencia (no inventa estados; el cierre manual deja de mandar). Auditoría en `production_pedido_status_events` (`PEDIDO_REABIERTO`). No toca stock, `q`, entregas entre sectores ni fechas. **Cerrado con merma legítima = no se reabre** (acción explícita; nunca automática).
- **Regularizar producción** (`{action:"adjust",quantity,reason,adjustedAt?,allowOverRequested?,idempotencyKey}`; tabla `production_pedido_production_adjustments`). Suma al finalizado productivo; **no es entrega al cliente** (no cuenta como entregada). Motivo obligatorio, idempotente por clave, anulable (`DELETE`, anulación lógica con motivo; eventos `PRODUCCION_REGULARIZADA` / `REGULARIZACION_ANULADA`).
  **Tope:** finalizado + regularizaciones vigentes ≤ solicitado; superarlo exige marcar «Superar lo solicitado» (con motivo). Con el pedido cerrado hay que reabrir antes.
- La validación «no entregar más que lo disponible» NO cambia: se corrigió la fuente (finalizado = último sector + regularizaciones).
- **Historial unificado:** una sola lista (históricas + nuevas) en el formulario, en GENUS OS y en el Portal. Un pedido cerrado que aún no se reabrió muestra sus entregas históricas derivadas (solo lectura).
- **Avisos:** reabrir/regularizar no dispara detección (la ruta no usa `withPortalPush`) y el estado ya notificado nunca baja ni se reenvía: no sale «listo» retroactivo; «entregado» sale una sola vez, salvo que el sistema ya lo hubiera avisado al cerrar (entonces no se repite). Criterio: silencioso.

**Procedimiento para regularizar el 26492 (y otros) en GENUS OS.** Producción → Pedidos → fila del pedido → «Entrega al cliente» → sección «Regularizar pedido».
1. Pedido figura cerrado: escribir el motivo («cerrado por error: quedan 2.360 listas para retirar») → «Reabrir pedido». Queda 5.000 / 2.640 / 0 / pendiente 2.360 (la entrega histórica del 30/11 aparece en el historial).
2. Cantidad 2360 + motivo → «Regularizar producción»: 5.000 / 2.640 / 2.360 / 0, LISTO PARA ENTREGAR (Portal web y app idénticos).
3. Cuando el cliente retira: «Registrar entrega» 2.360 con su fecha → ENTREGADO (entregado 5.000).

**SQL de solo lectura: pedidos ENTREGADO cuyo finalizado productivo < solicitado (a revisar por Producción).**
```sql
select p.id, p.op, p.cliente, p.producto, p.q as solicitado,
       coalesce(f.finalizado, 0) as finalizado_productivo, p.q - coalesce(f.finalizado, 0) as diferencia
  from production_pedidos p
  left join lateral (
    select sum(l.quantity) as finalizado
      from work_items w
      join work_item_delivery_lines l on l.work_item_id = w.id and l.status = 'ACTIVA'
     where w.production_pedido_id = p.id and w.deleted_at is null
       and w.sector::text not in ('ELABORACION') and not exists (select 1 from work_items c where c.parent_work_item_id = w.id and c.deleted_at is null)
  ) f on true
 where p.deleted_at is null and upper(p.estado) = 'ENTREGADO' and p.q is not null and coalesce(f.finalizado, 0) < p.q
 order by diferencia desc;
```
Cada caso: si hubo merma legítima se deja cerrado; si quedan unidades fabricadas listas, reabrir y regularizar. Es una aproximación (no excluye entregas duplicadas ni reproceso): confirmar en el formulario, que usa la misma función que el Portal.

**Pruebas:** `quantities.test.ts` (flujo 26492, históricas sin duplicar, tope, merma), `estados-productivos.db.integration.test.ts` (reabrir idempotente y concurrente, regularización, anulación, historial unificado, sin avisos, sin tocar stock/q).

## 12. Vínculo por nombre y silencio de avisos (Bloque D, cierra el límite del #285)

`silencePushStateForPedido` ya no sale en silencio cuando `production_pedidos.portal_client_id` es NULL. Criterio (`resolvePedidoClient`, `portal/client-link.ts`, mismo `resolveName` que usa el Portal, sin heurísticas nuevas):
- **ID guardado**: como antes.
- **Nombre ÚNICO**: se silencia igual y se auto-vincula `NULL→id` (idempotente, solo ese caso; propaga a trabajos sin ID; auditoría `PEDIDO_VINCULADO` con `origin: silencio-push`). `portalClientOfPedido` usa la misma resolución.
- **Nombre AMBIGUO o sin cliente**: no se vincula ni se silencia. Ningún cliente ve ese pedido (el Portal tampoco lo resuelve), así que el worker no puede emitir su aviso: no hay envío mientras esté sin vincular. Queda un hallazgo `PEDIDO_SIN_VINCULO` en `portal_audit_events` (una vez por pedido y motivo) y `listUnlinkedPedidos()` informa `name`/`ambiguous`/`none` para el detector R09 del Bloque B. Acción humana: elegir el cliente del pedido o quitar el alias duplicado.
- **D11 (editar el `op`)**: `planOrderRekeys` (`push/push-rekey.ts`) migra el estado notificado a la clave nueva solo si en el cliente desapareció exactamente UNA clave `op:` y apareció exactamente UNA, y el pedido del `op` nuevo existía antes del último movimiento del estado viejo y se editó después; si no, se comporta como antes. Auditoría `PUSH_ORDER_REKEY`. Límite: sin ID de pedido en el estado (requeriría migración) no cubre renombres simultáneos de varios pedidos del mismo cliente.

No cambia cuándo salen los avisos legítimos, ni el piloto/envío general (apagado), ni el cálculo de estados. Pruebas: `portal-vinculo-silencio.db.integration.test.ts`, `push-rekey.test.ts`.

## 13. Invariantes de escritura de cantidades (Circuito · Bloque C)

Cierra las 4 escrituras sin invariante del plan (`circuito-estabilizacion-plan.md` §3.3). Reglas puras en `production-pedidos/invariants.ts` (servidor autoritativo + mensajes previos en el frontend). Sin migración, sin cambiar fórmulas de estado/cantidad.
- **I1 entregado al cliente ≤ producido (+ regularizado):** anular o reducir una entrega FINAL (`cancelInternalDelivery`/`editInternalDelivery` y `annulDeliveryInTx`) se revisa dentro de la misma transacción (pedido bloqueado `for update`; si falla se revierte todo) y se rechaza con «Anulá primero la entrega al cliente».
- **Anular entrega al cliente** (`voidClientDelivery`): transacción única, `for update` del pedido (serializa con registrar), auditoría `ENTREGA_CLIENTE_ANULADA`, `silencePushStateForPedido` (0 avisos) y clave de idempotencia obligatoria en la API (también para registrar). Misma clave = mismo resultado; claves distintas sobre la misma entrega = una sola anulación.
- **Formulario de pedido (`update`):** control optimista por `updatedAt` (409; la API exige `expectedVersion`). `q` no baja por debajo de max(producido, entregado) sin `qOverrideReason` (formulario) / `overrideReason` (celda); queda auditado `PEDIDO_Q_REDUCIDA`.
- **Cierre manual ENTREGADO** con producción registrada y producido < `q`: rechazo `PEDIDO_CLOSURE_SHORTFALL` salvo `confirmClosureWithShortfall` + `closureReason`; queda `PEDIDO_CERRADO_CON_MERMA` en `production_pedido_status_events` (sin tocar `q`, stock ni entregas). Un pedido sin trabajos vivos no se bloquea.
- Pruebas: `circuito-invariantes.db.integration.test.ts` (12) + `invariants.test.ts`. Pendiente: `patchCells` evalúa el piso de `q` antes de la transacción de CAS (ventana mínima); «Rehacer» y bajas masivas no consultan entregas al cliente.
