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

Suites actuales (13, ~180 pruebas): estados-productivos, portal-clientes, portal-notificaciones, portal-push, portal-vinculo, portal-codigos,
portal-acceso-usuario, pedidos-op-auto, delivery-group-sync, remitos-entregas-parciales, codificado-entregas-parciales, entrega-parcial-envasado, circuito-integridad.
Tiempo medido en local: ~2,5 min (en Actions estimar 5-8 min con `npm ci`; timeout 25 min).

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

- `portal-real-flow.db` (5 fallas previas en main) y `produccion-edicion.db`/`delivery-packing.db` (fallas previas): excluidas hasta arreglarse.
- `portal-usuarios.db`: 4 fallas incluso aislada sobre `origin/main` (estados comerciales, firma 304, recepción «usuario:»); pendiente de revisar.
- Resto de `*.db.integration.test.ts` (mp-*, insumos, semanas-*, etc.): no son del circuito crítico; se pueden sumar de a una con el paso anterior.
- E2E con navegador (`*-validate.mjs`, `next build`): requieren Chromium y build; fuera de alcance de este job.
- `migrate-if-database.mjs` (migrador de producción con gates `APPLY_MIGRATION_*` y reconciliación): no se ejecuta; el job aplica el journal completo sin gates.
