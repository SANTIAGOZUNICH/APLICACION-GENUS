#!/usr/bin/env bash
# E2E de ESTRÉS de Ingresos ME: dos sesiones (escritorio + tablet táctil) con latencia de red y una base grande. Base DESCARTABLE.
#   npm run test:e2e:ingresos-me-estres    (variables: ROUNDS, PER, STRESS_ROWS, LAT_PATCH, LAT_GET)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/ingresos-me-estres-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
