# Circuito productivo GENUS OS ⇄ Portal Genus — auditoría estructural y plan de estabilización

Base: rama `claude/modest-volta-lb8fsf` (incluye #278-#285). Parte de `docs/estados-productivos-auditoria.md` §1-§11 (NO se repite: asignar≠entregar,
derivación en lectura, fecha programada, cantidades 0102, reabrir/regularizar 0103). Todo `archivo:línea` es de esta rama. Solo lectura de código;
lo no ejecutado se marca **[no ejecutado]**. Este documento es el brief de los agentes de implementación.

> **Limitación de la auditoría.** No se pudieron correr E2E/DB: otra sesión del mismo equipo mantiene ocupados el puerto 443 (proxy WebSocket→Postgres,
> fijo por el driver Neon) y un Postgres en `55443` (`/tmp/genus-ci-pg`). `run-portal-real-flow-db-local.sh` abortó con «el puerto 443 ya está en uso».
> La clasificación de E2E (§6.2) es por lectura de código + logs previos en `/tmp` (fechas 27/11-1/12). Consecuencia de diseño: **dos agentes no pueden correr
> E2E/DB a la vez en la misma máquina** (ver §6.4).

---

## 1. Mapa de la fuente única hoy

### 1.1 Cadena canónica (correcta, una sola)
`deriveProductStage` (`portal/stage-rules.ts:283`) → `resolveProductGroup` (`portal/overview.ts:282`, arma estado + cantidades) → `deriveClientProductStatus` /
`deriveClientOrderStatus` (`portal/order-status.ts`). Cantidades: `portal/quantities.ts` (`resolvePortalQuantities:92`, `finalDeliveriesOf:35`).
Consumidores que SÍ la usan: `buildOverview` (Portal web/PWA, `/entregas/api/overview`), `loadOrderSnapshots` (push, `push-service.ts:91`),
`scanPortalNotifications` (`notify-service.ts:34`), GENUS OS Pedidos/Asignar/Dashboard (`production-pedidos/estado-real.ts:15`, `estado-real-rules.ts`),
`client-deliveries.ts` (validación/reabrir, vía `loadPedidoQuantities`/`resolvePedidoEstadosFromFacts`).

### 1.2 Implementaciones duplicadas o contradictorias de una regla de negocio (verificadas leyendo el código)

| # | Regla | Canónica | Duplicado / contradictorio | Efecto real |
|---|---|---|---|---|
| D1 | «Todo entregado por el último sector» → `LISTO_PARA_ENTREGAR` persistido | `stage-rules.ts:330` (`isDeliveredComplete`, por **cantidad**) | `delivery-core.ts:765-767` `closePedidoIfAllDelivered`: `final.every(operationalStatus==='entregado')` (por **estado**, sin cantidad) | El persistido puede decir LISTO y el derivado ENVASADO (o al revés). Lo ven reportes/me-link/`pedidoCellProtection`. |
| D2 | Trabajo «de tránsito» (Envasado→Codificado) | `stage-rules.ts:216` `hasCodificadoChild && (completo\|entregado)` | `delivery-core.ts:755` `parents.has(id) && status==='completo'` | Padre de Envasado en `entregado` con hijo de Codificado: stage-rules lo ignora (tránsito); delivery-core lo cuenta como final. Cierre divergente. |
| D3 | «Stub» de planificación de Codificado | `stage-rules.ts:223` (sin `viaCodificado`, sin `sentToCodificadoAt`, `pendiente`, sin avance, **sin entregas**, otro Codificado recibió) | `delivery-core.ts:759` (`!via && !parentWorkItemId`, `pendiente`, `!progressAt`, hay receptor); no mira entregas ni `sent_to_codificado_at` | Casos límite distintos entre estado persistido y derivado. |
| D4 | Cantidad objetivo de un trabajo | `stage-rules.ts:187-198` `workTarget`: (en curso) planificada → entregables → embaladas → final → planificada | `circuit/delivery-math.ts:36-47` `resolveDeliveryTarget`: entregables → **max(embaladas, final)** → planificada | Con `packaging_total_units < finished_qty` el Portal exige menos que la entrega real: LISTO antes de tiempo o `allFinalDelivered` falso. |
| D5 | Parser de cantidades | `lib/entregas/rules.ts:82` `parseQuantity` (heurística «1.200»→1200) | `circuit/delivery-math.ts:20` `parseQuantity` (por unidad, `parseArInteger/Decimal`) | `"5.000"` kg: 5000 (portal) vs 5 (delivery). Riesgo sobre unidades no enteras. |
| D6 | Solicitado / entregado / pendiente | `quantities.ts` (solicitado = `production_pedidos.q`) | `entregas/rules.ts:205-218` (calendario Entregas: pendiente = **planificado − entregado**); `billing/billing-service.ts:128-137` + `billing-state.ts:65` (solicitado = `pedido_q` o suma de planificadas; entregado = líneas); `work-item-drawer.tsx:189,363` (`planned - finished`, `max(planned,finished) - delivered`) | Cuatro «pendientes» distintos para el mismo pedido. |
| D7 | Semántica de «entregado» | Portal: entrega final del último sector = **LISTO**; ENTREGADO = cliente retiró (`client_deliveries`) | `notifications/billing-notification-builder.ts:150-163,170`: «PEDIDO ENTREGADO COMPLETO», «ENTREGA REGISTRADA — YA SE PUEDE FACTURAR» al completar la entrega **entre sectores**; Facturación (`billing-service.ts`) usa `work_item_delivery_lines` como «entregado» | Administración lee «entregado completo» cuando el Portal dice «Listo para entregar». **Decisión humana** (hay remito y factura de por medio). |
| D8 | Estado manual como evidencia | derivado ignora el guardado salvo ENTREGADO/EN_ELABORACION | `overview.ts:285` (`clientDelivered` = guardado ENTREGADO); `overview.ts:297-300` (rama sin fecha programada lee `pedidoPastElaboracion/pedidoSentToElaboracion` = guardado); `data-service.ts:95-103` (`loadClientPedidos` filtra por `p.estado`); `overview.ts:437-460` (renglones sin trabajo: `available = q` si `manual==='LISTO'`, rama hoy inalcanzable porque `manualStageOf` solo devuelve ELABORACION/ENTREGADO) | El guardado sigue siendo entrada. ENTREGADO manual sin producción cierra (caso 26492). |
| D9 | Duplicado de entrega final | `quantities.ts:35-55` dedupe por `key` y, **solo para renglones sin cantidad**, por (instante) | — | Dos líneas ACTIVAS con misma cantidad e instante (reintento con otra clave) se **suman dos veces**: producido inflado. Sin detector. |
| D10 | Disponible negativo | `quantities.ts:90` `availableToPickUp = max(0, produced − delivered)` | — | Oculta `entregado al cliente > producido` (ver C-1 §3.3). |
| D11 | Orden/estado por OP | `push-service.ts:84` `orderKeyOf` = `op:<clave(OP)>`; `silencePushStateForPedido:866-873` filtra por OP | Dos pedidos-producto de la misma OP comparten `order_key` | Silenciar un pedido silencia toda la OP. Editar el campo `op` crea otro `order_key`: `detectTransitions:99-108` lo trata como pedido nuevo y **emite el aviso del estado actual** (duplicado). Verificado por lectura; **[no ejecutado]**. |
| D12 | LISTO con fabricación pendiente | `stage-rules.ts:330-336,363` LISTO si los trabajos finales entregaron su *target* (producido), aunque `pedidoQ − producido > 0` | `overview.ts:315` luego muestra `pending = q − producido` | Producto «Listo para entregar» con mensaje «¡Tu producto está listo!» (STAGE_MESSAGES) y push «Finalizamos la producción de tu pedido» con 2.360 u sin fabricar. Hoy lo atenúa `PARTIAL_READY_MESSAGE` solo en ENVASADO. **A confirmar con producto** (¿LISTO parcial o ENVASADO+disponible?). |

### 1.3 Lectores que aún usan estado persistido o recalculan por su cuenta

| Lector | Dónde | Qué lee | Real? |
|---|---|---|---|
| Reportes «Pedidos por estado» | `reports/data-fetch.ts:122-136` → `reports/analytics.ts:280` | `production_pedidos.estado` crudo | Sí (sin `withRealEstado`). |
| Candidatos de ME/diferencia | `inventory/me-producto-link.ts:22` (`pedidoActivo = estado <> 'ENTREGADO'`), `me-diferencia-db.ts:111` | persistido | Sí: un pedido derivado-ENTREGADO por `client_deliveries` (persistido LISTO) sigue «activo». |
| Protección de celdas | `production-pedidos/cell-edit.ts:30` | `record.estado==='ENTREGADO'` persistido; `patchCells` usa `mapRow` (persistido), no el real (`service.ts:~552`) | Sí: un pedido derivado-ENTREGADO es editable (incluida `q`). |
| `loadClientPedidos` | `portal/data-service.ts:99-103` | `p.estado` ∈ vacío/INGRESO para pedidos sin ID | Sí, solo históricos por nombre. |
| Escritores monótonos | `elaboracion-handoff.ts:162-169`, `work-assignment-service.ts:206,337`, `codificado-handoff-service.ts:191`, `work-item-progress-repository.ts:1426`, `delivery-core.ts:744` | persistido para decidir si escriben | Sí (6 escritores independientes; ver §3.3). |
| Facturación | `billing-service.ts:100-134` | `pedido_q` + líneas | Cálculo propio (D6/D7). |
| Calendario Entregas | `entregas/rules.ts:205-218`, `entregas/derive.ts` | planificado vs entregado | Cálculo propio (D6). |
| Drawer del trabajo | `work-item-drawer.tsx:189,363` | planificado/finished | Cálculo propio (D6). |
| `assign-work-dialog.tsx:601` | `p.estado` de `GET /production-pedidos` | real (OK) | No es brecha. |
| Dashboard/Pedidos/Asignar/Portal/push | ver §1.1 | derivado | OK. |

**Quién escribe `production_pedidos.estado` (6 + manual):** `work-assignment-service` (→EN_ELABORACION), `elaboracion-handoff.ts:170-176` (→EN_ENVASADO), `codificado-handoff-service.ts:191`/`codificado-transfer-service.ts:312` (→EN_CODIFICADO),
`delivery-core.ts:744-775` (→LISTO), `delivery-core.ts:786-819` (reversa), `work-item-progress-repository.ts:1426-1428` (Rehacer→EN_ELABORACION), `client-deliveries.ts:188-196` (reabrir),
formulario `production-pedidos/service.ts:~499-516` (cualquier valor, p. ej. ENTREGADO). Ninguno actualiza el guardado cuando llega la fecha programada ni cuando el derivado pasa a ENTREGADO por `client_deliveries`.

---

## 2. Causas estructurales de las inconsistencias

1. **Dos verdades (guardado vs derivado) con 7 escritores y 4 lectores del guardado.** La derivación en lectura corrige lo que se *ve*, pero el guardado diverge (D1-D3, D8) y sigue alimentando reportes, ME y protección de celdas. #278/#279 apagaron los síntomas sin unificar el modelo.
2. **Reglas de dominio copiadas a mano** (D1-D6): cada módulo (circuito, portal, billing, calendario, drawer) reimplementó tránsito/stub/objetivo/pendiente. Cada fix debe replicarse N veces: el estado adelantado de #278 existió porque `touchPedidoOnAssign` y el Portal tenían reglas paralelas.
3. **Estados adelantados / cierres sin evidencia.** El formulario acepta `ENTREGADO` sin comparar con producción ni cantidades (`service.ts:~505`): caso 26492 (finalizado 2.640 de 5.000, cerrado a mano ⇒ `entregado = max(registradas, finalizado)`, disponible/pendiente = 0). `pedidoCellProtection` bloquea editar un cerrado, pero nada impide cerrarlo mal. No hay edición de `q` validada contra producido/entregado (ni formulario ni `patchCells`): se puede dejar `q < entregado`.
4. **Cantidades: sin invariantes en escritura.** `registerClientDelivery` valida contra el disponible (OK, `client-deliveries.ts:130`), pero **anular o editar una entrega final del último sector no mira `production_pedido_client_deliveries`** (`internal-deliveries-service.ts:~732`, `work-item-progress-repository.ts:1717` no la referencian: `grep` sin resultados). Resultado posible: `entregado al cliente > producido`, ocultado por `max(0, …)` (D10).
5. **Parciales.** `finalDeliveriesOf` suma líneas con cantidad aunque sean duplicadas por (trabajo, instante, cantidad) (D9); `workTarget` ≠ `resolveDeliveryTarget` (D4); LISTO se decide por target del trabajo, no por `q` (D12).
6. **Históricos.** (a) Cierres automáticos anteriores quedaron `ENTREGADO` sin `client_deliveries` (solo se derivan al reabrir, `listClientDeliveries:99-106`). (b) Cierres manuales con merma son indistinguibles de cierres por error: solo humano decide. (c) La regularización no guarda si se autorizó exceder (`production_pedido_production_adjustments` no tiene flag), así que «entregado > solicitado **sin exceso autorizado**» no es determinable por SQL; solo por el motivo libre.
7. **Vínculo por nombre vs `portal_client_id`.**
   - **Hoy.** Fuente principal: `production_pedidos.portal_client_id` (y `work_items.portal_client_id`), escritos por `linkPedidoSafe` (`client-link.ts:112`, alta/edición de pedido, importación) y `linkWorkSafe` (`:129`, solo asignación/planificación; los trabajos creados por `elaboracion-handoff`/traspasos a Codificado **no** se vinculan, heredan por `pedido.portal_client_id`). Respaldo por nombre: `findClientWorkIds` (`data-service.ts:60-71`) y `loadClientPedidos` (`:92-112`) usan `belongsToClient` + `resolveName` (nombre normalizado único contra nombre comercial + alias vigentes). Backfill bajo demanda `runIdBackfill` (`client-link.ts:174`; solo `NULL→id`, solo nombre inequívoco, reporta ambiguos/sin coincidencia), ejecutable solo por Dirección/Administración/Producción desde el panel.
   - **Límite del #285 (confirmado).** `silencePushStateForPedido` (`push-service.ts:862`) arranca con `portalClientOfPedido` (`:725`) = `production_pedidos.portal_client_id`; si es NULL hace `return` sin silenciar. Un pedido histórico vinculado solo por nombre, al reabrir/regularizar, **sí aparece en el Portal** (por nombre) pero el estado ya notificado **no** se sube ⇒ el cron `portal-push` puede emitir un «listo/envasado» retroactivo. Igual `schedulePortalPush` (`push-trigger.ts:34-44`) sin ID cae al modo «recorrer piloto» con antirrebote en memoria por instancia (no compartido entre lambdas).
   - **Resolución segura (Bloque D).** (i) `portalClientOfPedido` con *fallback determinista*: si `portal_client_id` es NULL, `resolveName(pedido.cliente, loadNameIndex)`; usar el cliente solo si `status==='unique'` (misma regla que ya muestra el pedido al cliente, así que no amplía visibilidad); ambiguo/ninguno ⇒ no silenciar y **registrar hallazgo** (R09). (ii) Auto-vincular (idempotente, `NULL→id`, solo único) a los pedidos tocados por reabrir/regularizar **antes** de silenciar, con auditoría `PEDIDO_VINCULADO` (ya existe en `linkPedidoToClient`). (iii) Correr `runIdBackfill(execute)` una vez (acción humana confirmada tras ver el dry-run) y dejar al detector (R09) corrigiendo los nuevos únicos. (iv) Ambiguos: nunca auto-vincular; panel de resolución humana.
   - Estimación del impacto: **[no ejecutado]** — medir con `select count(*) from production_pedidos where deleted_at is null and portal_client_id is null` y el dry-run de `runIdBackfill`. Existe además un costo: los trabajos/pedidos sin ID se re-evalúan contra el índice de nombres en **cada** consulta de cada cliente (`findClientWorkIds` trae todo `w.portal_client_id is null and p.portal_client_id is null`, `data-service.ts:67`).
8. **Costo de cómputo duplicado.** Cada consulta del Portal ejecuta `loadPortalOverview` completo (≈ 3 consultas del índice de nombres + 7 de `loadFacts` + confirmaciones + calendario + `loadClientPedidos` (otra vez índice) + notificaciones ≈ **16 consultas**) cada **5 s** por pestaña abierta (`dashboard.tsx:69`); el ETag/304 ahorra red, no base. El worker de push repite lo mismo por cliente piloto cada 2 min (`loadOrderSnapshots`), y `scanPortalNotifications` por **todos** los clientes activos cada 15 min.

---

## 3. Automatización, concurrencia e idempotencia

### 3.1 ¿Qué depende de que alguien abra la app?
- **Transición por fecha programada (#279):** el cálculo es puro con `today = buenosAiresToday(now)`; **no hay escritura** en GENUS OS. Portal y GENUS OS reflejan «En elaboración» al leer. El **aviso** sale por `/api/cron/portal-push` (`*/2`): detecta Recibido→Elaboración y encola (unique `portal_push_outbox_dedupe_uidx`). Latencia máxima ≈ 2-4 min tras 00:00 BA. No depende de sesiones. Solo si el cliente está en piloto (`portal_push_client_pilot.enabled`) y el envío real activo; si no, el evento queda `SIMULADA` y **no se reenvía al activar** (diseño).
- **Estado guardado:** no se actualiza solo en ninguna transición (ni fecha, ni ENTREGADO derivado). Impacto: solo lectores de §1.3.
- **Lecturas con efecto:** ninguna escribe (`resolvePedidoEstados` es solo lectura). Sin transiciones ocultas dependientes de lecturas del lado GENUS OS. (Excepción menor: `schedulePortalPush` tras escrituras, `after()` best-effort.)
- **Avisos internos «listo» del Portal** (`portal_notifications`): solo por `portal-sync` (`*/15`), también sin sesión.

### 3.2 Fallas del cron y reintentos
- Vercel **no reintenta** un cron fallido; el siguiente tick (2 min) lo cubre. Heartbeat en `portal_push_worker_runs` (0099); `CRON_STALE_MS = 5 min` (`push-service.ts:286`) solo se **muestra** en el diagnóstico de Dirección (`:827`): **nadie recibe alerta** si el cron cae. Si `CRON_SECRET` falta, los 5 crons devuelven 500 en silencio (ya ocurrió con `asignacion-lotes-sync`, ver comentario de la ruta).
- **Pérdida silenciosa real:** `PUSH_EVENT_MAX_AGE_MS = 24 h` (`push-rules.ts:126`): un evento no enviado en 24 h pasa a `EXPIRADA` («aviso vencido», `push-service.ts:613`) mientras `portal_push_order_state` **ya subió** el rango ⇒ el aviso se pierde para siempre. También `EXPIRADA` por «piloto deshabilitado» y `SIMULADA` consumen la transición. Hoy nada lo reporta.
- `PUSH_MAX_ATTEMPTS = 6`, backoff 5…360 min; `PROCESANDO` huérfano se reclama a los 5 min (`claimBatch`, `for update skip locked`). Correcto.
- `detectAndEnqueue` es idempotente (insert `on conflict do nothing` antes de `writeState`; si cae en medio, se repite sin duplicar).

### 3.3 Matriz de escrituras del circuito

| Escritura | Transacción | Bloqueo | Idempotencia | Brecha real |
|---|---|---|---|---|
| Elaboración → Envasado (`elaboracion-handoff.ts:210`) | sí | `for update` del trabajo | `idempotencyKey` 8-128 | La lectura del pedido (`:162-169`) **sin** `for update` (monótono: benigno pero otra transición concurrente puede pisar `estado`). |
| Envasado → Codificado (`codificado-transfer-service.ts:153`, `codificado-handoff-service.ts:505,566`) | sí | `for update` trabajo (y hijo) | clave única (`:156`) | Idem lectura del pedido en `touchPedidoEnCodificado`. |
| Entrega final entre sectores (`delivery-core.ts:200`) | sí (sub-transacción por día) | `lockDeliveryGroup` + `for update` trabajo + `for update` pedido en `closePedidoIfAllDelivered:722` | clave por línea; clave por defecto derivada del estado (doble clic = replay); clave «generación» si fue anulada | Cierre por **estado** (D1-D3). |
| Anular/editar entrega final (`internal-deliveries-service.ts:583-732`; `work-item-progress-repository.ts:1717`) | sí | `for update` trabajo (padre+hijo en traspasos) | — | **No consulta `production_pedido_client_deliveries`** (puede quedar entregado-al-cliente > producido). `reopenPedidoIfNotAllDelivered` solo revierte si el último evento fue `ALL_WORK_DELIVERED`. |
| Entrega al cliente (`client-deliveries.ts:110`) | sí | `for update` del pedido | `idempotency_key` único; **fallback `auto:${randomUUID()}` si el cliente no manda clave** (`:120`) | La UI sí manda clave y deshabilita (`client-delivery-dialog.tsx:26,44,142`); la API sola no protege el doble envío con montos parciales. |
| **Anular entrega al cliente** (`voidClientDelivery:143-153`) | **no** | **no** | borrado lógico `where voided_at is null` | Sin transacción/bloqueo del pedido: anular concurrente a registrar puede validar contra un disponible desactualizado; no llama `silencePush` ni re-deriva; sin auditoría en `production_pedido_status_events` (reabrir/regularizar sí). |
| Reabrir (`client-deliveries.ts:169`) | sí | `for update` pedido | idempotente (si ya no es ENTREGADO no hace nada) + `source_key` único | OK. Escribe `EN_ENVASADO` y luego el derivado (`:188-196`): estado intermedio solo dentro de la transacción. |
| Regularizar / anular regularización | sí | `for update` pedido | clave única | OK; no guarda si se autorizó «superar lo solicitado». |
| Cierre manual `ENTREGADO` (formulario `service.ts:~499`) | **no** (select + update) | **no** | — | **Sin control de versión** (a diferencia de `patchCells`, que hace CAS por `updated_at`): dos usuarios pisan; sin validación de producido/merma; sin motivo. |
| Edición de `q` (formulario y `patchCells`) | patchCells sí (CAS) / formulario no | — | — | Sin validación contra producido/entregado/regularizado. |
| Rehacer (`work-item-progress-repository.ts:1426`) | sí | `for update` del trabajo | — | Solo retrocede persistido desde EN_ENVASADO/EN_CODIFICADO; sin chequeo de `client_deliveries` existentes. |
| Cancelación / baja de trabajo (`work-items/bulk-delete`, `bulk-action`) | sí | por trabajo | — | No re-sincroniza el estado guardado del pedido. |

### 3.4 Validaciones frontend vs backend
- Entrega al cliente: backend valida cantidad ≤ disponible y fecha ≤ +36 h (`:117-131`); frontend duplica con `disabled={busy}`. OK.
- Entrega entre sectores: backend impone saldo, cajas/observación, sector (#243/#245 flexibilizó «más de lo pedido» y distribución de cajas).
- **Falta en backend:** cierre manual con producción incompleta, `q` vs producido/entregado, anular entrega final vs entregas al cliente, `voidClientDelivery` atómico. El frontend no suple ninguna de las cuatro.

### 3.5 Brechas cuantificadas (de código; las de datos requieren las consultas del §5, **[no ejecutado]**)
- 6 escritores de `estado` + formulario libre; 4 lectores del guardado (reportes, ME×2, protección de celdas) y 3 puntos del Portal que aún lo leen (`overview.ts:285,297-300`, `data-service.ts:99`).
- 12 divergencias de regla (D1-D12), 4 «pendientes» distintos (D6), 2 parsers (D5).
- 4 escrituras sin invariante: cierre manual, `q`, anular entrega final, anular entrega al cliente.
- 1 pérdida silenciosa de avisos (expiración 24 h / simulada / piloto apagado) sin alerta; 0 alertas cuando el cron cae.
- ~16 consultas por consulta del Portal cada 5 s por pestaña.

---

## 4. PWA / caché

| Aspecto | Estado verificado | Brecha |
|---|---|---|
| SW Portal (`/entregas/sw.js`, `app/entregas/sw.js/route.ts`, fuente `portal/pwa/sw-source.ts`) | `Cache-Control: no-cache, max-age=0`, `Service-Worker-Allowed: /entregas`, versión `1-<sha7>`; precache solo offline/íconos/logo; `/_next/static/*` cache-first; **`/entregas/api/*` ni se intercepta** (red pura); navegación red-first, offline → página genérica | OK: `/entregas/api/overview` **no** puede quedar stale por el SW. |
| `Cache-Control` de APIs del Portal | `portal/http.ts:11` `private, no-store` también en 304 | OK. Las APIs de GENUS OS (`/api/v1/*`) no fijan `Cache-Control` explícito (~227 rutas `force-dynamic`; solo algunas `no-store`) | Bajo: el SW de GENUS OS tampoco intercepta `/api/`. Recomendado: header global `no-store` para `/api/v1/*` en `next.config.ts`. |
| Actualización sin reinstalar (Portal) | **sin `skipWaiting` automático**: la versión nueva queda «en espera» hasta que el usuario toca «Actualizar» (`sw-source.ts:35-40`, `portal-pwa-runtime.tsx:44-66`); `reg.update()` solo en `visibilitychange`; **no hay chequeo de build-skew** como el de GENUS OS (`os/pwa/pwa-service-worker-registration.tsx`, `lib/pwa/build-version`) | Un PWA abierto durante un deploy sigue con el bundle JS viejo contra una API nueva (contrato de `/overview` cambia entre #278→#285). El HTML es red-first, así que basta recargar; pero nadie lo avisa si el usuario no toca el banner. **Brecha real.** |
| Actualización (GENUS OS, `public/sw.js`) | `skipWaiting` + `clients.claim`; versión `?build=<sha>`; cache de estáticos por regex `\.(js\|css\|png…)$` cache-first (incluye cualquier `.js/.png` same-origin no versionado) | Menor: cache-first sin hash para estáticos no `/_next/static`. Banner de skew existe. |
| Reconexión | `useAutoSync` (`os/operational/lib/use-auto-sync.tsx`): pausa en segundo plano, consulta al volver/online/foco; `navigator.onLine===false` ⇒ mensaje; el Portal usa 5 s | OK. Con muchas pestañas el costo es el del §2.8. |
| Push (SW) | siempre `showNotification` + acuse; `pushsubscriptionchange` re-suscribe; `safePortalUrl` | OK. |

Recomendación: (a) aplicar en el Portal la misma política de skew de GENUS OS (comparar commit del bundle con `/api/version`, ofrecer recarga o recargar solo si no hay diálogo abierto); (b) `skipWaiting` automático **solo** si la página sigue siendo la única del scope y no hay formulario abierto (el Portal no tiene formularios de escritura salvo confirmar recepción); (c) `Cache-Control: no-store` global para `/api/v1/*`.

---

## 5. Detector periódico de inconsistencias

### 5.1 Infraestructura
- **Ruta:** `src/app/api/cron/circuito-integridad/route.ts` (`runtime nodejs`, `force-dynamic`, `maxDuration 60`), mismo patrón `Authorization: Bearer ${CRON_SECRET}` (copiar `portal-push/route.ts`). **vercel.json:** `{"path":"/api/cron/circuito-integridad","schedule":"7,22,37,52 * * * *"}` (cada 15 min, desplazado para no coincidir con `*/15` de `portal-sync`/`email-orders-sync`). Reglas pesadas (R08, escaneo completo) solo en la corrida de `minuto 7` de cada hora (`runMode=full`); las demás corren `runMode=light`.
- **Código:** `src/lib/circuito-integridad/{rules.ts (puras), sql.ts, runner.ts, alerts.ts}`. Las reglas que necesitan el estado derivado usan **la misma función** (`loadFacts` + `resolvePedidoEstadosFromFacts`/`pedidoQuantitiesFromFacts`), por lotes de 150 pedidos, sobre un conjunto candidato acotado por SQL (pedidos activos o tocados en los últimos N días; el barrido total sale en `full`).
- **Trazabilidad (migración 0104, aditiva e idempotente, `-- genus:reconcile-safe`):**
  - `circuit_integrity_runs(id, started_at, finished_at, mode, ok, error, summary jsonb)`.
  - `circuit_integrity_findings(id uuid pk, rule_code text, severity text check in ('BAJA','MEDIA','ALTA','CRITICA'), subject_type text, subject_id text, client_id uuid null, dedupe_key text not null, details jsonb, status text default 'ABIERTO' check in ('ABIERTO','RESUELTO','IGNORADO'), first_seen_at, last_seen_at, occurrences int, last_alerted_at, resolved_at, resolved_by, resolution text)` + **índice único parcial** `(dedupe_key) where status='ABIERTO'`. `dedupe_key = rule_code|subject_id|huella` (huella = hash de los valores que definen el problema; si cambian, es un hallazgo nuevo).
  - `circuit_integrity_corrections(id, finding_id, action text, before jsonb, after jsonb, applied_at, applied_by default 'cron')`.
  - Un hallazgo que deja de cumplirse pasa solo a `RESUELTO` (`resolution='auto: ya no se cumple'`).
- **Canal de alerta interna:** `os_notifications` con id determinístico `uuidFromKey("integridad:<rule>:<subject>:<huella>")` + `onConflictDoNothing` (patrón de `billing-notifications.ts`: idempotente, best-effort, nunca rompe el cron). `kind:"integridad_circuito"`, `sectors:["PRODUCCION","ADMINISTRACION","DIRECCION"]` (ALTA/CRITICA) o `["PRODUCCION"]` (MEDIA); BAJA solo en tabla. **Re-alerta** solo si sigue ABIERTO y `last_alerted_at < now()-24h` (ALTA/CRITICA) para no inundar; resumen único por corrida si hay > 5 hallazgos nuevos («N inconsistencias nuevas, ver /…»). Pantalla de lectura: sección en Producción o consulta SQL (fuera de alcance del primer bloque).
- **Seguridad:** el detector **no escribe** en tablas operativas salvo las correcciones deterministas de la columna «¿Corrige?», todas dentro de una transacción por hallazgo, con registro en `circuit_integrity_corrections` y bandera `CIRCUITO_INTEGRIDAD_AUTOFIX=on` (default **off** la primera semana: solo detecta). Nunca toca stock, cantidades originales, entregas entre sectores ni envía push retroactivo.

### 5.2 Catálogo de reglas

Convenciones SQL: `BA` = `America/Argentina/Buenos_Aires`; «ACT» = pedido `deleted_at is null`; `fin` = entregas finales del último sector: `work_item_delivery_lines.status='ACTIVA'` de trabajos vivos de sector `ENVASADO_*|CODIFICADO` **sin** hijo de Codificado vivo. Las consultas son *prefiltros*; la cantidad canónica la calcula `pedidoQuantitiesFromFacts` (misma que el Portal) y el hallazgo guarda ambos valores. Validar cada SQL en Postgres descartable antes de fijar.

| ID | Regla (criterio determinista) | Sev. | ¿Corrige solo? | Dedupe |
|---|---|---|---|---|
| **R01** CERRADO_CON_DISPONIBLE_O_PENDIENTE | ACT con `upper(estado)='ENTREGADO'` y `q is not null` y producido(`fin` + regularizaciones vigentes) `< q − 1e-6` (SQL de `docs/estados-productivos-auditoria.md` §11 + `production_pedido_production_adjustments`), o ENTREGADO con producido > entregas al cliente registradas `+ 1e-6` y cierre posterior al deploy de 0102 (parametrizar `since`). Excluir los que ya tienen evento `PEDIDO_REABIERTO`/hallazgo `IGNORADO` (merma aceptada). | ALTA | **No.** Merma legítima vs error es decisión humana (§11). Solo alerta con enlace a «Reabrir pedido». | `R01|pedidoId|q:prod` |
| **R02** ENTREGADO_AL_CLIENTE_EXCEDE | `sum(client_deliveries vigentes) > producido(fin+reg) + 1e-6` (disponible negativo oculto por `max(0,…)`, D10) **o** `> q + 1e-6`. Ver causa en §3.3 (anular entrega final sin mirar entregas al cliente; `q` editada). | ALTA | **No** (decidir si anular entrega al cliente, regularizar o corregir `q`). | `R02|pedidoId|deliv:prod:q` |
| **R03** PRODUCIDO_EXCEDE_SOLICITADO | `producido(fin) > q + tolerancia` (kg: 0,5 %; un: 0). Es válido (#243), pero debe ser visible; la regularización «superar lo solicitado» no guarda flag (ver §2.6c) | BAJA/MEDIA (MEDIA si sin regularización con motivo) | No | `R03|pedidoId|prod:q` |
| **R04** ESTADO_PERSISTIDO_INCOMPATIBLE | Para ACT con trabajos vivos: `rank(estado guardado) ≠ rank(resolvePedidoEstadosFromFacts)` con rangos `INGRESO<EN_ELABORACION<EN_ENVASADO<EN_CODIFICADO<LISTO<ENTREGADO`. Ignorar `INGRESO↔EN_ELABORACION` cuando solo cambia por fecha (R06). Subtipos: `ADELANTADO` (guardado > derivado), `ATRASADO`. | MEDIA (ADELANTADO) / BAJA | **Solo con 0105** (`estado_derivado`): reescribir la **columna derivada**, nunca `estado`. Sin 0105: solo alerta (el backfill `scripts/sql/estados-productivos-backfill.sql` sigue siendo opcional). | `R04|pedidoId|guardado>derivado` |
| **R05a** ENTREGAS_FINALES_DUPLICADAS | `select work_item_id, actual_delivered_at, quantity, count(*) from work_item_delivery_lines where status='ACTIVA' group by 1,2,3 having count(*)>1` (misma fuente; D9) | ALTA | **No** (anular una línea mueve stock/cajas/remitos). Alerta con ids. | `R05a|workItemId|instante:qty` |
| **R05b** ENTREGAS_CLIENTE_DUPLICADAS | `select production_pedido_id, quantity, date_trunc('minute', delivered_at), count(*) from production_pedido_client_deliveries where voided_at is null and origin='registro' group by 1,2,3 having count(*)>1` (doble clic sin clave en API, §3.3) | MEDIA | **Sí, segura y acotada:** anular (borrado lógico) las repetidas posteriores solo si `idempotency_key` empieza con `auto:`, mismos usuario/cantidad/minuto y ninguna posterior depende de ellas (disponible no negativo al anular). Registra corrección. Resto: alerta. | `R05b|pedidoId|qty:minuto` |
| **R05c** TRANSITO_DOBLE | Trabajo de Envasado `entregado` con hijo vivo de Codificado (D2) cuyo pedido tiene entregas finales en padre **e** hijo | ALTA | No | `R05c|workItemId` |
| **R06** PROGRAMADO_VENCIDO_SIN_AVISO | Pedido con lote de Elaboración `planned_date <= (now() at time zone BA)::date`, sin avance, cliente en piloto (`portal_push_client_pilot.enabled`), y `portal_push_order_state.last_rank < 3` (o sin fila) pasados > 10 min del cambio de día **y** sin evento `ELABORACION` en el outbox. (Verifica que cron+worker cumplen #279.) Subregla: guardado `INGRESO` con fecha vencida (cosmético, BAJA). | MEDIA | **Sí, segura:** invocar `runPushWorker({trigger:"inmediato", onlyClientId})` (idempotente por índice único del outbox). Registrar corrección. | `R06|pedidoId|fecha` |
| **R07a** OUTBOX_VARADO | `portal_push_outbox` con `event_type<>'prueba'` y: `status='PENDIENTE' and next_attempt_at < now()-interval '15 min'`; o `status='PROCESANDO' and claimed_at < now()-interval '10 min'` | ALTA | **Sí:** disparar `runPushWorker` (el reclamo ya reintenta). | `R07a|outboxId` |
| **R07b** AVISO_FALLIDO_O_PERDIDO | `status='FALLIDA'` (48 h) o `status='EXPIRADA' and last_error='aviso vencido'` (7 días) (pérdida silenciosa §3.2) | ALTA | **No** (reenviar un aviso vencido es peor que ninguno; decide Dirección). | `R07b|outboxId` |
| **R07c** CRON_CAIDO | `portal_push_worker_runs.last_cron_at < now()-interval '6 min'` o `last_cron_ok=false`; ídem sin `CRON_SECRET` (el propio cron de integridad lo detecta al correr: si `portal-push` está stale pero este corre, hay problema de ese cron) | CRITICA | No (alerta). | `R07c|<fecha-hora/10min>` |
| **R07d** SIN_DISPOSITIVOS / PILOTO | Clientes con envío real activo y 0 suscripciones válidas con eventos `SIN_DISPOSITIVOS` recientes | BAJA | No | `R07d|clientId|semana` |
| **R08** DIFERENCIA_GENUSOS_VS_PORTAL | Para cada cliente activo: `loadPortalOverview` (Portal) vs `resolvePedidoEstados` (GENUS OS) por pedido-producto, mapeando `p:<pedidoId>` ↔ `opaque(clientId,"product",key)`; discrepancias de estado comercial (rank) o de cantidades (`requested/delivered/available/pending`). Por construcción comparten `resolveProductGroup`; las diferencias vienen de **entradas** (trabajos incluidos: `findClientWorkIds` no incluye hijos de Codificado sin vínculo; `findPedidoWorkIds` sí) | ALTA | No | `R08|pedidoId|statusPortal:statusOS` |
| **R09a** PEDIDO_SIN_ID_NOMBRE_UNICO | `production_pedidos.portal_client_id is null` y `resolveName(cliente)` = `unique` (usar `loadNameIndex`+`resolveName`, no SQL) | MEDIA | **Sí, segura:** `NULL→id` (+ propagar a trabajos con ID nulo), idempotente, auditoría `PEDIDO_VINCULADO` (equivale a `runIdBackfill` acotado). No dispara push. | `R09a|pedidoId` |
| **R09b** PEDIDO_NOMBRE_AMBIGUO / SIN_COINCIDENCIA | idem con `ambiguous`/`none` | MEDIA | **No** (nunca auto-vincular ambiguos) | `R09b|nombreNormalizado` (agrupado: 1 hallazgo por nombre) |
| **R09c** ID_DIVERGENTE | `work_items.portal_client_id <> production_pedidos.portal_client_id` (prevalece el del pedido) | BAJA | Sí: alinear trabajo al pedido (solo `portal_client_id` del trabajo) | `R09c|workItemId` |
| **R10** CIERRE_POR_ESTADO_NO_CANTIDAD | Pedido persistido `LISTO_PARA_ENTREGAR` cuyo derivado es `ENVASADO` (o cuyo producido `<` target) — evidencia de D1/D4 | MEDIA | No (se corrige en Bloque A/E) | `R10|pedidoId` |
| **R11** TARGET_DIVERGENTE | Trabajos con `packaging_total_units is not null and finished_qty` numérico y `packaging_total_units < finished_qty` (D4): `workTarget ≠ resolveDeliveryTarget` | BAJA | No | `R11|workItemId` |

Salud del propio detector: si una regla lanza, la corrida registra `ok=false` con la regla y sigue con las demás (aislar por regla). Si el cron de integridad lleva > 40 min sin correr, `R07c` (ejecutada desde `portal-push`, que corre cada 2 min) emite `CRITICA` — así hay vigilancia cruzada entre los dos crons.

---

## 6. Plan de implementación

### 6.1 Bloques

Convenciones: cada bloque trae sus **propios** archivos de prueba nuevos (no editar `estados-productivos.db.integration.test.ts` desde varios bloques a la vez). Migraciones: **0104** (Bloque B), **0105** (Bloque E, opcional), **0106** reservada.

| Bloque | Objetivo | Archivos que toca | Migración | Depende de | Pruebas |
|---|---|---|---|---|---|
| **B — Detector** | §5 completo, modo solo-detectar + autofix flag | NUEVOS: `app/api/cron/circuito-integridad/route.ts`, `lib/circuito-integridad/*`, `drizzle/0104_circuito_integridad.sql` + `meta/_journal.json`, `schema.ts` (tablas), `vercel.json`. Solo **importa** `push-service`, `client-link`, `data-service`, `estado-real-rules`. | **0104** | nada | Unit de reglas puras (cada regla con casos ±); DB integration `circuito-integridad.db.integration.test.ts`: siembra cada inconsistencia (cerrado 2.640/5.000 «26492», entregado>producido, duplicados, programado vencido, outbox varado/expirado, pedido sin ID) y verifica hallazgo, dedupe (2 corridas = 1 hallazgo, 1 alerta), resolución automática, autofix R05b/R06/R07a/R09a/R09c sin avisos nuevos ni cambios de stock. |
| **D — Vínculo por ID y silencio (#285)** | Cerrar el límite del #285 | `portal/push/push-service.ts` (`portalClientOfPedido`, `silencePushStateForPedido`), `portal/push/push-trigger.ts`, `portal/client-link.ts` (solo función nueva `resolvePedidoClient`), `production-pedidos/client-deliveries.ts` **solo** la llamada a `silencePush` (`:70-74`) | — | nada | Caso: pedido histórico con ID nulo + nombre único: reabrir/regularizar ⇒ 0 filas nuevas en outbox/`portal_notifications`/`os_notifications` y `portal_push_order_state` subido; ambiguo ⇒ no vincula ni silencia y deja hallazgo; edición de `op` no duplica aviso (D11: clave por `portal_pedido_id` si se puede, o mapa `order_key` previo). |
| **C — Invariantes de escritura de cantidades** | Cerrar las 4 escrituras sin invariante (§3.3) | `production-pedidos/client-deliveries.ts` (`voidClientDelivery` transaccional + `for update` + auditoría + `silencePush`; clave obligatoria en API), `production-pedidos/service.ts` (`update` con CAS por `updated_at`, `patchCells` guarda `q`, cierre `ENTREGADO` exige motivo y **advertencia + confirmación explícita** si producido < `q`), `planning/internal-deliveries-service.ts` y `planning/work-item-progress-repository.ts` (~`:1717`, ~`:732`): rechazar anular/editar una entrega final si dejaría `producido < entregado al cliente` (mensaje: anulá primero la entrega al cliente), `features/os/operational/components/client-delivery-dialog.tsx` y formulario de pedido (confirmación) | — | nada (A solo toca otros archivos) | `client-deliveries.db.integration.test.ts` nuevo: void concurrente vs registrar (1 de 2 pasa, sin negativo), `q` < entregado rechazado, cierre con merma exige confirmación, anular línea final con entregas al cliente rechazado. |
| **A — Reglas de dominio únicas** | Eliminar D1-D6, D9, D10 | NUEVO `lib/circuito/rules.ts` (puro: `isTransit`, `isPlanningStub`, `workTarget`, `parseQuantity`, `finalDeliveries`, `closureState`); `portal/stage-rules.ts`, `portal/quantities.ts`, `planning/circuit/delivery-core.ts` (`closePedidoIfAllDelivered` usa la misma función que el derivado), `planning/circuit/delivery-math.ts`, `entregas/rules.ts:205`, `billing/billing-service.ts`+`billing-state.ts` (pendiente), `work-item-drawer.tsx` (solo importar). Dedupe de líneas finales por (trabajo, instante, cantidad) en `finalDeliveries` y alerta `R05a`. | — | nada técnico; **semántica D7/D12 requiere decisión humana antes** | Test de paridad: mismo conjunto de hechos ⇒ mismo resultado en `deriveProductStage`, `closePedidoIfAllDelivered` y `resolveDeliveryTarget` (tabla de casos D1-D4); propiedades (idempotencia del dedupe); regresión completa de `stage-rules/quantities/overview/estado-real`. |
| **F — Rendimiento y PWA** | §2.8 y §4 | `portal/data-service.ts` (memoizar índice de nombres por request, un único `loadNameIndex`, acotar `findClientWorkIds`, firma barata de versión para el 304 antes de calcular todo), `app/entregas/api/overview/route.ts`, `features/portal/dashboard.tsx` (polling con backoff/visibilidad), `features/portal/pwa/portal-pwa-runtime.tsx`, `portal/pwa/sw-source.ts` (+test), `next.config.ts` (`Cache-Control` `/api/v1/*`), `app/api/version` si falta | — | nada (**no** toca `client-link.ts`: D la modifica) | `sw-source.test.ts` ampliado, `data-service` con contador de consultas (≤ N), medición antes/después (consultas por poll). |
| **G — E2E y pruebas obsoletas** | Ejecutar el §6.2 | `scripts/e2e/*.mjs`, `src/integration/*.test.ts` listados abajo (solo expectativas) | — | ideal después de A/C/D (no obligatorio para los obsoletos puros) | Cada E2E de §6.2 corrida **de a una** y verde. |
| **E — Estado persistido como caché único (opcional, decisión humana)** | Una sola función `syncPedidoEstado(tx,pedidoId)` que recalcula y escribe `estado_derivado` en cada escritura del circuito y desde el detector; lectores del §1.3 pasan a `coalesce(estado_derivado, estado)`; `estado` queda solo como **declaración** (ENTREGADO/EN_ELABORACION manual) | `delivery-core.ts`, `elaboracion-handoff.ts`, `codificado-*`, `work-assignment-service.ts`, `work-item-progress-repository.ts`, `reports/data-fetch.ts`, `inventory/me-producto-link.ts`, `cell-edit.ts`, `data-service.ts`, `schema.ts` | **0105** (`production_pedidos.estado_derivado text`, `estado_derivado_at timestamptz`, índice) | **A y C mergeados** (mismos archivos) | DB: 20 secuencias del circuito ⇒ columna == resolver; no cambia lo visible ni el outbox. |
| **H — Semántica Facturación (D7)** | Alinear textos/avisos de Administración con LISTO/ENTREGADO del Portal | `notifications/billing-notification-builder.ts`, tests de facturación | — | **Decisión humana** | — |

### 6.2 Orden de merge y paralelismo
Sin conflicto de archivos ni migraciones, ejecutables **en paralelo**: **B, D, C, A, F, G** (el único archivo compartido, `vercel.json`, solo lo toca B; `client-deliveries.ts` lo tocan C y, en una línea, D → **D toca solo `push-service.ts`/`push-trigger.ts`/función nueva en `client-link.ts`** y C se encarga de `client-deliveries.ts:70-74` si hace falta cambiar la llamada). A y C no comparten archivos (A: `delivery-core/delivery-math/stage-rules/quantities/entregas-rules/billing`; C: `client-deliveries/service/internal-deliveries/work-item-progress-repository`). **Secuencial:** E después de A y C; H cuando se decida D7.
Orden de merge recomendado: **B** (da visibilidad primero) → **D** → **C** → **A** → **F** → **G** → **E** → **H**. Activar `CIRCUITO_INTEGRIDAD_AUTOFIX=on` solo después de revisar 1 semana de hallazgos reales.

### 6.2b Clasificación de los E2E pendientes (sin ejecutar; evidencia en parentesis)

> **Actualización Bloque G:** todas las suites de esta tabla se ejecutaron de a una; el estado real, la clasificación con evidencia y el resultado final están en `docs/ci-circuito.md` («Estado de las suites pendientes»). Hallazgos nuevos: bug en `PortalPwaRuntime` (demo), `mp-filas-vacias` (Stock exige `LOTE` pero la columna guarda `CÓDIGO`, sin corregir) y D12 caracterizado en `circuito-completo`.

| E2E / suite | ¿Bug real u obsoleta? | Causa |
|---|---|---|
| `portal-disponibilidad` (E2E Chromium) | **Expectativa obsoleta (2 causas)** | (1) integridad final compara `os_notifications` antes/después (`scripts/e2e/portal-disponibilidad-validate.mjs:53-60,193-194`) pero «Marcar listo» avisa a Administración **por diseño** (`availability-service.ts:257`, `emitBillingNotification`): falla desde antes de #278 (la prueba DB equivalente ya lo excluye, `portal-disponibilidad.db.integration.test.ts:58`; el log del 27/11 mostraba `273 vs 274` en `os_notifications`). (2) `:141` espera «marca ⇒ Listo para entregar», pero desde #278 la marca no cuenta (solo entrega final). |
| `portal-notificaciones-validate` 4b/5a/5b | **Obsoleta** | Paso 4b `:240` «Marcar listo ⇒ Listo + push»; 5a/5b `:247-249` entrega parcial/total modelada con la entrega final como ENTREGADO. Hoy: LISTO = entrega final; entrega parcial/total al cliente = `production_pedido_client_deliveries` (#284). Reescribir la secuencia (final ⇒ LISTO ⇒ registrar entrega al cliente ⇒ ENTREGADO). Paso 6 depende de lo anterior. |
| `portal-notificaciones` DB test «9 · REPROCESO» | **Obsoleta (probable)** | Log 1/12: eventos `[ELABORACION, ENVASADO]` vs esperado con `RECIBIDO`; mismo origen que `portal-real-flow` (fixture con fecha programada futura tras #279 / pedido que nace ya avanzado). Confirmar al correr. **[no ejecutado]** |
| `portal-vinculo` | **Sin evidencia de fallo** | `vinculo-run.log` (27/11): 11/11 verde (DB). El E2E Chromium se actualizó en #278 (entrega final en vez de marca) y no se corrió: pendiente de correr. |
| `portal-usuarios` E2E + DB | **Obsoleta** | E2E: `portal-usuarios-validate.mjs:228-229` espera la leyenda «antes ingresaba solo con correo» que depende de `legacyEmails>0` (`portal-usuarios-panel.tsx:140`); #276 eliminó los correos autorizados. DB: `portal-usuarios.db.integration.test.ts:164` espera `toBeUndefined` pero el log muestra `adm.addClientEmail is not a function` (versión previa del test que *llamaba* la función; la actual ya espera su ausencia): revisar fixtures de «cliente solo-correo». |
| `portal-demo` | **Sin evidencia** | No hay log; `demo-data.ts` cambió en #278. Correr y reclasificar. |
| `planillas-estabilidad` (Ingresos ME timeout; Inventario ME «10 ediciones sin guardar»/borrar rango) | **No relacionado con el circuito; pre-existente en main** | `/tmp/suite-estab-main.log` (corrida en main) ≡ `suite-planillas-estabilidad.log` (mismas 4 fallas). Pertenece a la grilla compartida (#192/PR 2-4). Fuera de este plan: bloque propio con dueño de Depósito. No se pudo clasificar entre bug/obsoleto sin ejecutarlo. |
| `circuito` — 9 fallas «Envasado → entrega final con cajas/parciales» (`circuito-validate.mjs:157-188`) | **Obsoleta (muy probable)** | Esperan: rechazo 400 sin cajas, 400 si la distribución no coincide, 400 «más que el saldo», pedido `≠ LISTO` hasta completar. #235/#243/#245 flexibilizaron entregas (más de lo pedido, cajas informativas, «la diferencia queda visible», `delivery-core.ts:360-366`). Ajustar expectativas al contrato actual. Confirmar al correr. **[no ejecutado]** |
| `plan-semanal` 7/8/14/15 | **Obsoleta** | 7: `expected 8 ≥ 9` candados (cambió el número de columnas editables). 8: regex `/Decisión de Calidad registrada/` (`plan-semanal.e2e.integration.test.ts:213`) vs texto actual «Calidad ya decidió: para corregir…» (`work-item-cell-edit.ts:77`). 14/15: ids `plan-semanal-detalle-grid-preview/-reason` ya **no existen** en `src` (`grep` vacío; la fecha pasada dejó de pedir motivo, `work-item-cell-edit.ts:123`). |
| `produccion-edicion-db` — `delivery-packing` | **Sin evidencia** | El test no referencia estados de pedido (`grep` vacío): la falla viene de cajas/remitos (#243/#245/#254), no del estado. Correr aislado y clasificar. |
| `portal-real-flow` DB (5 fallas) | **Obsoleta (cascada)** | Paso 4 (`portal-real-flow.db.integration.test.ts:192-208`) asigna Elaboración con `plannedDate: "2039-05-02"` y espera «En elaboración» + push ELABORACION; tras #279 una fecha futura sin avance es «Pedido programado» (sin aviso). Los pasos 5-7 y la secuencia de `outbox` (`["RECIBIDO","ELABORACION","ENVASADO",…]`) dependen del 4 ⇒ cascada. Arreglo: fecha programada = hoy BA (o pasada), o asertar el flujo con fecha futura (`RECIBIDO,ENVASADO,LISTO,ENTREGADO`). |

### 6.3 Pruebas por bloque y E2E nuevos
Cada bloque: unit puro + 1 archivo DB nuevo (arriba). E2E nuevo mínimo (tras A+C+D): flujo «26492» completo (cerrar mal → alerta R01 → reabrir → regularizar → entrega parcial al cliente → ENTREGADO) con asserts de Portal, GENUS OS, outbox (0 avisos retroactivos) y `os_notifications` (1 alerta, sin duplicados). Y `circuito-integridad` con cron invocado dos veces.

### 6.4 Reglas operativas para los agentes
- **Serializar E2E/DB**: el puerto 443 y `/tmp/genus-e2e-pg` son únicos. Observado hoy: otra sesión mantiene `55443` + `:443`. Usar un candado (`flock /tmp/genus-e2e.lock npm run test:e2e:…`) y avisar en el hilo; correr con `/tmp/genus-e2e-pg` limpio, de a una suite.
- No reescribir `production_pedidos.estado` salvo en Bloque E con 0105. No tocar stock, `q`, entregas entre sectores.
- Ningún bloque envía push retroactivo: toda corrección pasa por `silencePushStateForPedido` (Bloque D) o no toca estado notificado.

---

## 7. Riesgos y qué requiere intervención humana

**Decisiones humanas (bloquean bloques):**
1. **D7 / Bloque H:** ¿la entrega final entre sectores («ENTREGA COMPLETA», «YA SE PUEDE FACTURAR») debe seguir siendo el hito de facturación aunque el Portal diga «Listo para entregar»? Hay remito/factura de por medio.
2. **D12:** ¿un producto con producción parcial terminada es «Listo» (con pendiente de fabricación visible) o sigue «En envasado» con disponible? Cambia el push «¡TU PEDIDO ESTÁ LISTO!».
3. **Bloque E:** aceptar la columna `estado_derivado` (0105) o dejar el guardado como dato inerte (más simple, pero reportes/ME seguirán leyéndolo). Mientras tanto, mínima: que reportes y ME usen el estado real (`withRealEstado`).
4. **R01/R02:** cada pedido cerrado con producción incompleta lo resuelve Producción (merma vs reabrir). El detector nunca lo cambia.
5. **Vínculo ambiguo (R09b):** nombres que apuntan a 2+ clientes los resuelve Dirección/Administración; ejecutar `runIdBackfill` una vez es una acción confirmada por humano tras ver el dry-run.
6. **Avisos perdidos (R07b):** decidir caso a caso si se avisa al cliente (nunca automático).
7. Activar `CIRCUITO_INTEGRIDAD_AUTOFIX` y, antes, validar la lista de reglas con Producción/Administración (umbrales de merma de kg).

**Riesgos técnicos:**
- Bloque A cambia el cierre persistido (`closePedidoIfAllDelivered`): riesgo de que pedidos hoy `LISTO` pasen a `ENVASADO` (o viceversa) en la próxima entrega; mitigar con test de paridad y sin reescritura masiva (solo desde ese momento).
- Bloque C endurece escrituras: puede bloquear flujos que hoy «funcionan» (anular entrega final con entregas al cliente). Mensajes claros y camino (anular primero la entrega al cliente).
- Costo del detector (R08, barrido total) sobre Neon: limitar a `full` horario, lotes de 150, `maxDuration 60`, y reanudar por cursor (guardar `summary.cursor`).
- Migraciones: 0104/0105 aditivas con `IF NOT EXISTS`; la lectura debe tolerar su ausencia (patrón `isMissingSchemaError` de 0102/0103).
- Datos reales: este informe no pudo medir producción. Antes de fijar umbrales, correr de solo lectura `scripts/sql/estados-productivos-auditoria.sql`, `portal-cantidades-auditoria.sql` y el SQL de R01-R05 en una réplica/Neon branch.
- Pérdida de notificaciones (24 h) y cron sin alerta son riesgos activos hoy, independientes del resto: el Bloque B (R07) los cubre primero.
