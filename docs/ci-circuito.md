# CI: integración Postgres del circuito productivo

Workflow `.github/workflows/ci.yml`, dos jobs independientes:

| Job (nombre exacto del check) | Qué hace |
|---|---|
| `Typecheck y pruebas unitarias` | `tsc` (tsconfig.ci.json) + `vitest run` sin base de datos. No se modificó. |
| `Integración Postgres del circuito` | Postgres 16 real (service con health check) + migraciones Drizzle + integraciones críticas. |

**Para hacerlo obligatorio:** Settings → Branches → regla de `main` → Require status checks → agregar
`Integración Postgres del circuito` (el nombre es el `name:` del job, tal cual, con tildes). Conviene dispararlo una vez en un PR
para que GitHub lo ofrezca en el buscador.

## Qué corre

`frontend/scripts/e2e/ci-circuito-db.sh` (equivale a `run-semanas-priorities-db-local.sh`, pero sobre el Postgres del service):

1. Levanta `local-pg-wsproxy.mjs` en `127.0.0.1:443` (el driver `@neondatabase/serverless` usa `wss://localhost/v2`; en Actions se habilita
   el puerto con `sysctl net.ipv4.ip_unprivileged_port_start=0`).
2. Por cada suite de `scripts/e2e/ci-circuito-suites.txt`: crea una **base nueva**, aplica **todas** las migraciones del journal
   (`setup-e2e-db.mjs`: hoy 101 entradas, 0000 a 0104, cada sentencia en su transacción como en Neon) y corre
   `vitest run src/integration/<suite>.db.integration.test.ts --no-file-parallelism`. Una base por suite porque combinadas se pisan
   (p. ej. «Solo se pueden agregar trabajos a una semana en borrador»).
3. En la primera base corre `verify-migrations-applied.mjs`: todas las entradas del journal registradas en `drizzle.__drizzle_migrations`,
   sin entradas sin archivo ni `.sql` huérfanos nuevos (el único conocido es `0002_completa_con_pendientes`, absorbido por 0011).
   Imprime la versión de PostgreSQL.
4. Corre todas las suites aunque una falle y termina con error si alguna falló.

Suites actuales (22, ~330 pruebas): estados-productivos, portal-clientes, portal-notificaciones, portal-push, portal-vinculo, portal-codigos,
portal-acceso-usuario, pedidos-op-auto, delivery-group-sync, remitos-entregas-parciales, codificado-entregas-parciales, entrega-parcial-envasado,
circuito-invariantes, circuito-integridad, portal-vinculo-silencio y, desde el Bloque G: **circuito-completo** (ciclo de vida completo, ver abajo),
portal-real-flow, portal-usuarios, portal-demo, portal-disponibilidad, delivery-packing y produccion-edicion.
Tiempo medido en local: ~4 min para las 22 (en Actions estimar 8-12 min con `npm ci`; timeout 25 min).

### `circuito-completo` (Bloque G, 10 pruebas, ~9 s, determinista: 3/3 corridas)
Ciclo de vida de punta a punta con los servicios reales, comparando en CADA paso GENUS OS (`pedidos.list` = resolver derivado) y el Portal
(`loadPortalOverview`) y verificando el outbox de push (sin duplicados, sin retrocesos, sin avisos retroactivos). Las formas de los casos reales
26492, 26422, 26396, 26295 y 26589 PIELLE están como CANTIDADES en la tabla `CASES` (ningún resultado depende de un id): 1 pedido normal; 2 dos lotes +
entregas parciales + cierre con merma (exige confirmación y motivo); 3 merma menor con retiros parciales; 4 excedente; 5 reprogramación y transición
por fecha con reloj inyectado; 6 Rehacer; 7 reapertura + regularización (concurrente/idempotente); 8 doble clic y misma clave; 9 Premium 260 sobre
6.000; 10 sin notificaciones retroactivas (lecturas/workers repetidos, cliente que entra al piloto con pedidos ya avanzados, invariantes globales del outbox).
Las pruebas 3 y 9 fijan el comportamiento ACTUAL de **D12** (decisión humana pendiente: un producto cuyo único trabajo de Envasado entregó todo su objetivo figura
«Listo» aunque falte fabricar parte del pedido; 26589: Premium 260 sobre 6.000 → «Listo» con 5.740 pendientes visibles y el aviso «listo» sale). Si se decide otra
cosa, se cambia esa expectativa a propósito.
No hay E2E de navegador equivalente (los E2E `circuito`, `portal-notificaciones` y `portal-disponibilidad` ya cubren las pantallas de cada tramo); queda como
mejora futura un recorrido único en Chromium.

## Estado de las suites pendientes (Bloque G, corridas reales)

Cada una se corrió DE A UNA sobre un Postgres descartable (`flock /tmp/genus-e2e.lock`). «E2E» = Chromium + build de producción.

| Suite | Estado inicial | Clasificación | Resultado |
|---|---|---|---|
| `portal-real-flow` (DB) | 5 fallas en cascada | Obsoleta: asignaba Elaboración con fecha futura (2039); tras #279 es «Pedido programado». Ahora asigna para HOY (calendario BA) | 9/9 · en CI |
| `portal-usuarios` (DB) | 4 fallas | Obsoleta: la marca «listo» ya no mueve el estado (#278) → entrega final real; la «entrega» visible al cliente es la entrega al cliente (#284). El test de límite por IP era además **flaky por diseño** (ventana FIJA de 600 s: si la corrida cruza el borde los 40 intentos se reparten) → ahora 61 intentos, determinista | 17/17 (2 corridas) · en CI |
| `portal-usuarios` (E2E) | falla | Obsoleta: SQL con `NAME_A` como identificador JS dentro del texto (no parámetro) | 68/68 |
| `portal-vinculo` (E2E) | sin ejecutar | Obsoleta: botón renombrado a «Crear cliente» (#276) y el mismo SQL con identificador JS en el INSERT de la entrega final | 25/25 (DB 11/11, en CI) |
| `portal-disponibilidad` (E2E y DB) | falla | Obsoleta: la marca no cuenta (#278); secuencia reescrita con entrega final real (`deliver_work`), texto «disponible para retirar / pendiente de fabricación», avisos por entrega final, integridad sin comparar `os_notifications` (Administración se avisa por diseño). El script de corrida ahora activa `GENUS_E2E_FAKE_LIVE_SYNC` | E2E 34/34 · DB 22/22 (2 corridas) · en CI |
| `portal-notificaciones` (E2E 4b/5/6) | falla | Obsoleta: 4b (la marca no avisa), 4c entrega final = LISTO, 5 entrega parcial/total AL CLIENTE (#284), 6 estado manual sin producción real no mueve el portal y el PATCH exige `expectedVersion` | 81/81 |
| `portal-notificaciones` (DB «REPROCESO», 7/8/10/12) | intermitente | No reproducida: 15/15 en 3 corridas consecutivas; la causa previa era el fixture con fecha futura (#279), ya corregido en main | 15/15 · en CI |
| `portal-demo` (E2E) | sin ejecutar | **Bug real** + obsoleta. Bug: `PortalPwaRuntime` recargaba la página en `controllerchange` si había un controlador previo; un usuario de GENUS OS ya tiene el SW raíz como controlador, el SW del portal lo reemplaza, la recarga pisaba el `location.replace('/entregas')` y la demo mostraba «enlace no válido» (token ya canjeado). Fix mínimo: solo cuenta como «ya controlada» si el controlador es el SW del portal (`/entregas/sw.js`). Obsoleta: la demo ya no tiene «entregado 2.000» (las parciales del sector son disponibles, #284) | 41/41 (DB 11/11, en CI) |
| `circuito` (E2E) | 9 fallas | Obsoleta: #235/#243/#245 (cajas informativas, la diferencia queda visible), la parcial exige `partial: true`, mensaje de exceso. Los rechazos se reemplazan por «se acepta con las unidades declaradas» | 65/65 |
| `plan-semanal` 7/8/14/15 | 4 fallas | Obsoleta: 8 de 9 candados (la fecha de entrega es logística y sigue editable), texto «Calidad ya decidió…», la fecha pasada ya no pide motivo (solo lote/VTO/realizadas) y la auditoría `PLANNING_FIELDS_CORRECTED` guarda el valor nuevo | 16/16 |
| `produccion-edicion-db` / `delivery-packing` | falla | Obsoleta: cajas que no suman ya no se rechazan (#243/#245) | 6/6 y 3/3 · en CI |
| `planillas-estabilidad` | 4 fallas | **No es del circuito.** Idéntico a main: Ingresos ME (timeout) e Inventario ME «10 ediciones sin guardar» / borrar rango / vaciar fila. Es la grilla compartida / Depósito ME; no se tocó | 101/105 (igual que main) |
| `mp-filas-vacias` (E2E) | 7 fallas | **Bug real sospechado, NO corregido (grilla/Insumos, #280):** la fila en blanco de Stock exige `LOTE` (`MP_STOCK_DRAFT_REQUIRED_KEYS`) pero la columna visible «Lote» guarda en la clave `CÓDIGO` del borrador (`inv_sheet_drafts.values` = `{"CÓDIGO":"FV-L1",…}`): la fila nunca se completa y no se crea el lote. Además el aviso de reintento sin conexión ahora vive en el texto de borradores | 11/18 (sin cambios) |
| `mp-stock-fill` (E2E) | falla | No analizada a fondo: espera `mp-stock-grid-preview` (vista previa de pegado) que no aparece; es de la grilla de Stock MP | falla (sin cambios) |
| `mp-planilla` / `mp-stock-edicion-completa` (DB; corren dentro de `produccion-edicion-db` por defecto) | 8 fallas | No son del circuito: esperan rechazos por versión vieja que el hotfix #192 relajó | sin cambios |

Vitest unitario: `search-combobox.tsx` dejaba un `setTimeout` de 150 ms (commit al perder el foco) y un `requestAnimationFrame` (foco tras elegir) que podían
dispararse con el entorno ya destruido → error no capturado «document/window is not defined» intermitente (exit 1 con la máquina cargada). Ahora el rAF se cancela
al desmontar y el commit (que SÍ debe ocurrir aunque la fila se desmonte) se protege con `typeof document === "undefined"`. `npx vitest run`: exit 0 y 0 fallos en 3
corridas seguidas (la falla original depende de la carga y no se pudo reproducir a voluntad).

## Correrlo en local

Opción A (con cluster descartable propio, una suite o varias, todas en la misma base; es lo que usan los runners):
`GENUS_E2E_VITEST_FILES="src/integration/estados-productivos.db.integration.test.ts" bash scripts/e2e/run-semanas-priorities-db-local.sh`.

Opción B (idéntico a CI, sobre un Postgres ya levantado, requiere root o CAP_NET_BIND_SERVICE para el 443):
`CI_PG_PORT=5432 CI_PG_USER=genus CI_PG_PASSWORD=... bash scripts/e2e/ci-circuito-db.sh` (desde `frontend/`).

## Agregar una prueba crítica

1. Que sea un `src/integration/<nombre>.db.integration.test.ts` que use `e2eEnvironmentProblem()` + `describe.skipIf` (se salta sola sin base marcada).
2. Verificar que pasa **sola** sobre base vacía con la opción A o B y que es determinista.
3. Agregar `<nombre>` a `scripts/e2e/ci-circuito-suites.txt`. No hace falta tocar el workflow.

## Fuera del job (y por qué)

- `mp-*` DB (`mp-planilla`, `mp-stock-edicion-completa`) y E2E de grilla/Depósito (`planillas-estabilidad`, `mp-filas-vacias`, `mp-stock-fill`): ver tabla; no son del circuito.
- Resto de `*.db.integration.test.ts` (insumos, semanas-*, etc.): no son del circuito crítico; se pueden sumar de a una con el paso anterior.
- E2E con navegador (`*-validate.mjs`, `next build`): requieren Chromium y build (~2,5 min cada uno); fuera de alcance de este job.
- `migrate-if-database.mjs` (migrador de producción con gates `APPLY_MIGRATION_*` y reconciliación): no se ejecuta; el job aplica el journal completo sin gates.
