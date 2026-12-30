#!/usr/bin/env bash
# E2E (Chromium real, build de producción): segundo parcial con producción adicional. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/segundo-parcial-validate.mjs exec bash scripts/e2e/run-portal-e2e-local.sh
