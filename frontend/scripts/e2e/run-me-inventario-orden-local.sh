#!/usr/bin/env bash
# E2E local (Chromium real) del orden/filas consecutivas de «Pegar desde Excel» y el selector Planilla/Lista de Inventario ME. Base DESCARTABLE.
#   npm run test:e2e:me-inventario-orden    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_LIVE_SYNC=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-inventario-orden-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
