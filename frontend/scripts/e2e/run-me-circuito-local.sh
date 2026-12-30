#!/usr/bin/env bash
# E2E (Chromium real): circuito integral de Depósito ME. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
export GENUS_SUPERADMIN_EMAIL=e2e-direccion@genus.test
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/me-circuito-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
