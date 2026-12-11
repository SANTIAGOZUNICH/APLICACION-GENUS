#!/usr/bin/env bash
# E2E (Chromium real) del estado visible del Portal según la fecha planificada: mismo entorno DESCARTABLE que run-portal-e2e-local.sh.
#
#   npm run test:e2e:portal-visibilidad-fecha    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_LIVE_SYNC=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/portal-visibilidad-fecha-validate.mjs exec bash scripts/e2e/run-portal-e2e-local.sh
