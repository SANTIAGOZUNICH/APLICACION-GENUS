#!/usr/bin/env bash
# E2E local (Chromium real, teclado/mouse/táctil) de reinicio de Inventario ME, ingreso automático y mapa (casos A–E). Base DESCARTABLE.
#   npm run test:e2e:me-reinicio    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-reinicio-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
