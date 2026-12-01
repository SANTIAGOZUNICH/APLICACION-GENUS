# Bloque F: rendimiento y actualización autónoma (Portal + PWA)

## 1. Rendimiento del seguimiento del Portal

Medido con `src/integration/portal-rendimiento.db.integration.test.ts` (Postgres real, ejecutor que cuenta cada `db.execute`).

| Escenario | Antes | Después |
|---|---|---|
| `loadPortalOverview` completo (consultas) | **15** (+1 `listNotifications` en la ruta = 16 por poll) | **13** (+1 = 14) |
| Poll sin cambios (caso normal: 304) | **16** consultas por poll y por pestaña | **0 a 1**: una sola consulta de firma compartida por instancia cada 2 s, sin importar cuántos clientes o pestañas; si el ETag del cliente coincide y la firma no cambió, 304 sin calcular nada (más la validación de sesión, igual que antes) |
| Índice de nombres | 2 veces por request (4 consultas) | 1 vez por request (1 consulta, `loadNameIndexOnce`) |
| `findClientWorkIds` | traía cada trabajo candidato sin ID con su nombre | ids por vínculo de ID + históricos sin ID agrupados por nombre (se resuelve una vez por nombre distinto); mismo resultado (verificado contra el algoritmo anterior) |

Mecanismo del 304 anticipado (`overview-etag-memo.ts`, `portalDataSignature`):
- El ETag sigue siendo el hash del contenido que ve el cliente: la respuesta no cambia.
- Firma de datos: una consulta con conteos, últimas marcas de tiempo y checksums de las columnas que muestra el overview (trabajos, pedidos, entregas, líneas, eventos, marcas, entregas al cliente, regularizaciones, confirmaciones, avisos, feriados, clientes y alias). Se comparte entre todos los clientes de la instancia durante 2 s.
- Red de seguridad: se recalcula igual cada 30 s y al cambiar el día (Buenos Aires). Si la firma no se puede leer, se calcula todo como antes. Un cambio nuevo llega al cliente en 2 s (ventana de la firma) más un poll de 5 s.

## 2. Polling en el cliente (`features/portal/poll-scheduler.ts`)
- Base 5 s; tras errores, backoff exponencial 10, 20, 40 y 60 s (tope), que se reinicia con el primer éxito.
- Pestaña oculta: no consulta. Sin red: no consulta, queda en «Sin conexión: mostramos el último estado conocido y se actualiza solo al volver la red».
- Al volver a primer plano, `online`, foco o `pageshow`: consulta en el acto y reinicia el backoff. Nunca hay dos consultas en vuelo. No pisa un diálogo abierto.

## 3. PWA
- Service worker (`/entregas/sw.js`): sigue versionado por build (`1-<sha7>`, también en el nombre de la caché). `activate` hace `clients.claim()` tras limpiar las cachés viejas. `GET_VERSION` responde la versión. No cambia push, ack ni `notificationclick`. `/entregas/api/*` y `/api/*` nunca se interceptan ni se cachean (probado).
- Versión nueva: queda en espera y la página la activa sola con `SKIP_WAITING` si no hay diálogo abierto. En ese caso `controllerchange` recarga una vez. Sin esto, queda el banner «Actualizar». La primera instalación no recarga (`hadController`).
- Build-skew (`portal-pwa-runtime.tsx`): compara el commit del bundle con `GET /entregas/api/version` (nuevo, público, `no-store`) al abrir, al volver a primer plano, al reconectar y cada 5 min. Si difiere y no hay diálogo abierto, recarga una vez por build (guarda en `sessionStorage` para evitar bucles). Si no, muestra el banner. La sesión (cookie) y la suscripción push (navegador) no se tocan.
- `next.config.ts`: `Cache-Control: private, no-store, max-age=0` para `/api/v1/*` (excepto el stream SSE `live-sync/stream`). El Portal ya respondía `private, no-store` (`portal/http.ts` y middleware de `/entregas`).
- GENUS OS: su SW no intercepta `/api/` y ya tenía chequeo de skew con `/api/v1/version`. No se tocó más que el header global.

## 4. Pruebas
- Unit: `sw-source.test.ts` (claim, GET_VERSION, caché versionada, APIs sin interceptar), `poll-scheduler.test.ts` (backoff, pausa por visibilidad/offline, reconexión, sin consultas simultáneas), `overview-etag-memo.test.ts`.
- DB (`npm run test:e2e:portal-rendimiento-db`): equivalencia de `findClientWorkIds`, tope de consultas (≤ 13), firma estable y sensible a cambios, firma compartida (1 consulta para N clientes).
- Regresión: `portal-db` (5 suites, 68 tests OK), E2E `portal` (48/48), `portal-push` (54/54).
- Suites sin runner en `portal-db` (`portal-usuarios` y `portal-real-flow`): 9 fallos idénticos con y sin estos cambios (verificado en el mismo commit base). Son expectativas de etapas obsoletas por la regla de «Listo» (plan §6.2b), a cargo del Bloque G.
- `scripts/e2e/portal-usuarios-validate.mjs` falla antes de llegar a la UI por un error de SQL del propio script (`column "name_a" does not exist`, línea 161). No se relaciona con este bloque.

## 5. No verificado
iOS/Safari y la PWA instalada real (el ciclo skipWaiting, claim y recarga se probó en sandbox y en Chromium, no en dispositivos). El comportamiento con varias instancias serverless: la firma y el memo son por instancia, así que lo peor que pasa es calcular de más.
