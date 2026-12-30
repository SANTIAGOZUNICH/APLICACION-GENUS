#!/usr/bin/env bash
# E2E de Circuito integrado: ingreso → Inventario ME → ajuste manual → pegar Excel → mapa → OA. Base DESCARTABLE.
#   npm run test:e2e:circuito-integrado
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/circuito-integrado-validate.mjs GENUS_E2E_FAKE_LIVE_SYNC=1 exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
