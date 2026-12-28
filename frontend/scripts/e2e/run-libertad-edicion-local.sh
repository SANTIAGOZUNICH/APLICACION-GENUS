#!/usr/bin/env bash
# E2E local (Chromium real, teclado/mouse/táctil) de libertad total de edición en Stock ME, Ingresos ME, Stock MP e Ingresos MP. Base DESCARTABLE.
#   npm run test:e2e:libertad-edicion    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/libertad-edicion-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
