# Detector periódico de inconsistencias del circuito productivo (Bloque B)

Implementa el §5 de `circuito-estabilizacion-plan.md`. Es un cron que **mira** el circuito GENUS OS ⇄ Portal cada 15 minutos, registra cada
inconsistencia como un *hallazgo* (con su historia), avisa por `os_notifications` a Producción / Administración / Dirección y, **solo si se
enciende la bandera**, corrige las pocas cosas deterministas y seguras. Nunca toca stock, la cantidad pedida (`q`), entregas entre sectores ni
envía avisos retroactivos al cliente.

## Piezas

| Pieza | Dónde |
|---|---|
| Cron | `src/app/api/cron/circuito-integridad/route.ts` (`Authorization: Bearer ${CRON_SECRET}`, igual que los otros crons). `vercel.json`: `7,22,37,52 * * * *`. `?mode=full\|light` fuerza la modalidad. |
| Reglas puras (R01-R15) | `src/lib/circuito-integridad/rules.ts` (sin E/S; casos ± en `rules.test.ts`) y `types.ts` (catálogo, severidades) |
| Cargadores SQL (solo lectura, acotados) | `src/lib/circuito-integridad/sql.ts` — usan `loadFacts` / `resolvePedidoEstadosFromFacts` / `pedidoQuantitiesFromFacts` / `loadPortalOverview` / `loadNameIndex`: el detector **no reimplementa** el estado |
| Orquestador | `runner.ts` (corrida, dedupe, resolución, autofix, alertas) |
| Autocorrecciones | `autofix.ts` |
| Alertas internas | `alerts.ts` |
| Tablas (migración **0104**, aditiva, `-- genus:reconcile-safe`) | `circuit_integrity_runs`, `circuit_integrity_findings`, `circuit_integrity_corrections` |
| Vista | `GET /api/v1/circuito-integridad` (Administración, Producción, Dirección). `POST {id, reason}` deja un hallazgo en IGNORADO. |
| Prueba con Postgres | `src/integration/circuito-integridad.db.integration.test.ts` (en `scripts/e2e/ci-circuito-suites.txt`) |

## Modalidades

* **light** (minutos 22, 37, 52): pedidos activos o tocados en los últimos `CIRCUITO_INTEGRIDAD_LOOKBACK_DAYS` (30), hasta 500 por corrida,
  lotes de 150; duplicados con esa ventana; push (R07), vínculo (R09), objetivos (R11).
* **full** (minuto 7): ventana de 365 días / 3.000 pedidos y **R08** (GENUS OS vs Portal) sobre `r08Clients` (8) clientes por corrida, rotando con un
  cursor guardado en `circuit_integrity_runs.summary.r08Cursor`. Presupuesto de ~45 s (`maxDuration` 60); si se agota, corta y sigue en la próxima.
* Candado liviano: si hay una corrida sin terminar de hace menos de 5 min, la nueva no hace nada. Cada grupo de reglas está aislado: si uno falla, la
  corrida queda `ok=false` con el error en `summary.errors` y las demás reglas siguen.
* **Resolución automática**: un hallazgo ABIERTO que ya no se cumple pasa a RESUELTO (`resolution = 'auto: ya no se cumple'`) **solo** si esa corrida
  evaluó su sujeto por completo (pedido dentro de lo escaneado, consulta global sin truncar; los duplicados de R05 solo se resuelven en `full`, por su
  ventana de fechas). Si el pedido se elimina, el hallazgo se cierra.

## Catálogo de reglas (19 códigos)

| Regla | Qué detecta | Sev. | ¿Autocorrige (con bandera)? |
|---|---|---|---|
| **R01** | Pedido ENTREGADO guardado con producido < solicitado (a: caso «26492»), o producido > retirado registrado en cierres posteriores a `CIRCUITO_INTEGRIDAD_R01_SINCE` (b) | ALTA | No (merma vs error lo decide Producción: reabrir o IGNORAR) |
| **R02** | Entregado al cliente > **producido** (unidades inexistentes). Entregar más que lo solicitado con producción que lo cubra es excedente legítimo: no alerta | ALTA | No |
| **R03** | Excedente legítimo: producido > solicitado (tolerancia 0,5 % si la unidad es kg); solo registro | BAJA | No |
| **R04** | Estado guardado ≠ derivado (ADELANTADO / ATRASADO); INGRESO↔EN_ELABORACION se trata en R06b | MEDIA / BAJA | No (haría falta 0105) |
| **R05a** | Entregas finales ACTIVAS idénticas (trabajo + instante + cantidad): inflan lo producido | ALTA | No (mueve stock/cajas/remitos) |
| **R05b** | Entregas al cliente repetidas (doble clic de la API sin clave) | MEDIA | **Sí**: anula (borrado lógico) las posteriores si su clave empieza con `auto:`, mismo usuario, misma cantidad y minuto; la primera queda |
| **R05c** | Envasado `entregado` con hijo de Codificado y entregas finales en ambos | ALTA | No |
| **R06** | Fecha programada de Elaboración vencida (>10 min del cambio de día BA), cliente en piloto, sin estado push ≥ 3 ni evento ELABORACION | MEDIA | **Sí**: `runPushWorker({trigger:"inmediato", onlyClientId})` (idempotente por el índice único del outbox) |
| **R06b** | Guardado INGRESO con fecha programada vencida (cosmético) | BAJA | No |
| **R07a** | Outbox PENDIENTE sin intentar > 15 min o PROCESANDO huérfano > 10 min | ALTA | **Sí**: dispara el worker del cliente |
| **R07b** | Aviso FALLIDA (48 h) o EXPIRADA «aviso vencido» (7 días): **el estado ya quedó notificado y el aviso se perdió** (causa de «avisos perdidos en silencio»). `details.estadoYaNotificado` lo indica | ALTA | No (reenviar un aviso vencido es peor que ninguno: decide Dirección) |
| **R07c** | Cron `portal-push` sin latido > 6 min, o con error. Una sola alerta por caída (huella = último latido bueno) | CRÍTICA | No |
| **R07d** | Cliente con envío real, 0 dispositivos válidos y avisos SIN_DISPOSITIVOS recientes | BAJA | No |
| **R08** | Diferencia por pedido entre lo que muestra el Portal (`loadPortalOverview`) y lo que resuelve GENUS OS (`resolvePedidoEstadosFromFacts` + `pedidoQuantitiesFromFacts`): estado comercial, solicitado/entregado/disponible/pendiente, o ausencia de un lado. Solo `full` | ALTA | No |
| **R09a** | Pedido sin `portal_client_id` cuyo nombre resuelve a UN cliente | MEDIA | **Sí**: `NULL → id` (y sus trabajos sin ID), audita `PEDIDO_VINCULADO` (actor `cron:circuito-integridad`), re-resuelve el nombre dentro de la transacción |
| **R09b** | Pedidos sin ID con nombre ambiguo (MEDIA) o sin cliente en el Portal (BAJA, informativo). Un hallazgo por nombre | MEDIA / BAJA | **Nunca** (los ambiguos los resuelve Dirección/Administración) |
| **R09c** | `work_items.portal_client_id` ≠ el de su pedido (prevalece el del pedido) | BAJA | **Sí**: alinea solo `work_items.portal_client_id` |
| **R10** | Guardado LISTO_PARA_ENTREGAR cuyo derivado es anterior (cierre por estado, no por cantidad) | MEDIA | No |
| **R11** | `packaging_total_units < finished_qty` (los dos «objetivos» difieren) | BAJA | No |
| **R12** | Pedido ENTREGADO solo por el cierre automático histórico, sin entregas al cliente (el Portal no lo muestra como entregado; ver `portal-veracidad.md`) | ALTA | No |
| **R13** | Trabajo asociado a un pedido de otro producto/cliente (sin palabras en común) | MEDIA | No |
| **R14** | Pedidos duplicados: mismo cliente/ID, OP, producto y cantidad | ALTA | No |
| **R15** | Trabajo huérfano: sin pedido (BAJA) o con pedido eliminado (MEDIA) | BAJA/MEDIA | No |

Dedupe: `dedupe_key = regla|sujeto|huella` (la huella son los valores que definen el problema; si cambian, es otro hallazgo). El índice único
parcial `(dedupe_key) WHERE status='ABIERTO'` hace imposible duplicar un hallazgo abierto aunque corran dos cron a la vez.

## Banderas y variables de entorno

| Variable | Default | Efecto |
|---|---|---|
| `CRON_SECRET` | (obligatoria en Vercel) | Sin ella el cron responde 500 |
| `CIRCUITO_INTEGRIDAD_AUTOFIX` | apagado | `on` habilita **solo** R05b, R06, R07a, R09a, R09c. **Dejar apagado la primera semana** y revisar los hallazgos reales |
| `CIRCUITO_INTEGRIDAD_R01_SINCE` | `2026-11-30` | R01(b) ignora cierres anteriores (históricos previos a la migración 0102, sin entregas al cliente registradas) |
| `CIRCUITO_INTEGRIDAD_LOOKBACK_DAYS` | `30` | Ventana de la corrida liviana |
| `CIRCUITO_INTEGRIDAD_REALERT_HOURS` | `0` | `0` = **una alerta por hallazgo abierto**. `24` re-alerta cada 24 h solo ALTA/CRÍTICA |

Garantías de la autocorrección (aun con la bandera): máximo 25 por corrida; cada una re-verifica su condición dentro de su propia transacción; toda
escritura que pueda mover el estado visible pasa por `silencePushStateForPedido` (el estado ya notificado solo sube: **0 avisos retroactivos**);
queda una fila en `circuit_integrity_corrections` (`before`/`after`/`applied_by = 'cron:circuito-integridad'`). R06/R07a no se reintentan para el mismo
hallazgo antes de 30 min y, con la bandera encendida, alertan recién tras 2 intentos que no despejaron la condición. Sin la bandera, el detector solo
escribe en `circuit_integrity_*` y `os_notifications` (alertas): el test lo verifica con una huella de todas las tablas operativas.

## Alertas internas

`os_notifications` con `kind = 'integridad_circuito'`: ALTA/CRÍTICA → PRODUCCION + ADMINISTRACION + DIRECCION; MEDIA → PRODUCCION; BAJA no alerta (queda
en la tabla). **Una alerta por hallazgo** (id determinístico por hallazgo + `on conflict do nothing`: una corrida repetida no duplica). Si en una corrida
hay más de 5 hallazgos nuevos a alertar sale **un solo resumen** (`INTEGRIDAD DEL CIRCUITO — N inconsistencias nuevas`). Cuando el hallazgo se resuelve,
el título de su alerta pasa a `RESUELTO — …`. Un hallazgo IGNORADO no alerta ni se reabre.

## Cómo operar

* Ver lo abierto: `GET /api/v1/circuito-integridad?status=ABIERTO` (sesión de Administración/Producción/Dirección; incluye la última corrida = latido del cron).
* SQL equivalente:
  ```sql
  select rule_code, severity, subject_type, subject_id, title, occurrences, first_seen_at, last_seen_at, details
    from circuit_integrity_findings where status = 'ABIERTO'
   order by case severity when 'CRITICA' then 3 when 'ALTA' then 2 when 'MEDIA' then 1 else 0 end desc, last_seen_at desc;
  -- latido / errores del cron
  select started_at, finished_at, mode, ok, error, summary->>'candidates' as candidatos from circuit_integrity_runs order by started_at desc limit 10;
  -- qué corrigió el detector
  select c.applied_at, c.rule_code, c.action, c.before, c.after, f.subject_id from circuit_integrity_corrections c join circuit_integrity_findings f on f.id = c.finding_id order by c.applied_at desc;
  ```
* **Merma aceptada / falso positivo:** `POST /api/v1/circuito-integridad {"id": "<hallazgo>", "reason": "…"}` o
  `update circuit_integrity_findings set status='IGNORADO', resolved_by='<mail>', resolution='<motivo>', resolved_at=now() where id='…' and status='ABIERTO';`
  El detector no lo vuelve a abrir mientras la huella no cambie.
* **R01/R02:** Producción decide cada caso (reabrir y regularizar desde «Entrega al cliente», o ignorar si fue merma). **R07b:** Dirección decide si se avisa al cliente.
  **R07c:** revisar `CRON_SECRET` y el diagnóstico de notificaciones. **R09b ambiguo:** resolver el vínculo en el panel del Portal.
* Corrida manual: `curl -H "Authorization: Bearer $CRON_SECRET" "https://…/api/cron/circuito-integridad?mode=full"`.

## Límites conocidos / pendientes

* La vigilancia cruzada del plan (que `portal-push` avise si este cron lleva > 40 min sin correr) **no se cableó** para no tocar `portal-push`: hoy se ve
  en `circuit_integrity_runs` (último `started_at`). Se puede sumar en el Bloque B2 con una llamada de una línea.
* R04 «ATRASADO/ADELANTADO» no se corrige solo (requiere la columna `estado_derivado`, migración 0105 / Bloque E).
* Los umbrales (merma de kg, 15/10 min de R07a, `since` de R01b) deben validarse con Producción/Administración tras una semana de hallazgos reales.
* La vista es un endpoint JSON; no hay pantalla. Si se quiere, una sección en el diagnóstico de notificaciones puede consumir ese endpoint sin más backend.
