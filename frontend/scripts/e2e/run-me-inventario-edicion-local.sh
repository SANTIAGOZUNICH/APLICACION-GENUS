#!/usr/bin/env bash
# E2E local (Chromium real) del edición libre del Inventario ME.
# Base DESCARTABLE (login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:me-inventario-edicion    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-inventario-edicion-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
