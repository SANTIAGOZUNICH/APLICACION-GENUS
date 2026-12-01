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
