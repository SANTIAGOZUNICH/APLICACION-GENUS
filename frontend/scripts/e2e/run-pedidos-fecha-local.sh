#!/usr/bin/env bash
# E2E (Chromium real): columna FECHA en Pedidos. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/pedidos-fecha-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
