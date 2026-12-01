#!/usr/bin/env bash
# E2E de ESTADOS PRODUCTIVOS («asignar NO es entregar») en Chromium real sobre un Postgres DESCARTABLE, build de producción.
#
#   npm run test:e2e:estados-productivos    (desde frontend/; usa los puertos 443, 3280 y 55432; correr UNA suite E2E a la vez)
#
# Reutiliza el runner del portal (guardas, Postgres descartable, proxy, migraciones, `next build` + `next start`).
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_LIVE_SYNC=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/estados-productivos-validate.mjs exec bash scripts/e2e/run-portal-e2e-local.sh
