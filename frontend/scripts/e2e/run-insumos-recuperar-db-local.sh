#!/usr/bin/env bash
# Recuperar ingresos anulados (ME y MP) contra un Postgres DESCARTABLE real (migraciones reales; nunca Neon ni Production).
#
#   npm run test:e2e:insumos-recuperar-db    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VITEST_FILES="src/integration/insumos-recuperar.db.integration.test.ts" exec bash scripts/e2e/run-semanas-priorities-db-local.sh
