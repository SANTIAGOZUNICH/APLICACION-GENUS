#!/usr/bin/env bash
# E2E (Chromium real, PC y tablet, build de producción): parciales con cajas → Remitos. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_BLOB_TOKEN=1 GENUS_E2E_PRODUCTION_BUILD=1 GENUS_E2E_FAKE_LIVE_SYNC=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/parciales-auditoria-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
