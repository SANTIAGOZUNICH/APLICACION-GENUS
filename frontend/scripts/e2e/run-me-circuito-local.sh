#!/usr/bin/env bash
# E2E (Chromium real): circuito integral de Depósito ME. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
export GENUS_SUPERADMIN_EMAIL=e2e-direccion@genus.test
export GENUS_ME_REPARACION_HABILITADA=1 # solo en la base DESCARTABLE; en producción la recuperación queda apagada (modo diagnóstico)
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-circuito-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
