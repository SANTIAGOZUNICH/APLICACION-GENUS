#!/usr/bin/env bash
# E2E local (Chromium real, teclado/mouse/táctil) de Inventario ME idéntico a Ingresos ME. Base DESCARTABLE.
#   npm run test:e2e:me-inventario-ui    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-inventario-ui-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
