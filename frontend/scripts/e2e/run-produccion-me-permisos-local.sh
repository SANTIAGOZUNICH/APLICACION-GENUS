#!/usr/bin/env bash
# E2E (Chromium real): permisos de Producción sobre Ingresos ME / Inventario ME. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/produccion-me-permisos-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
