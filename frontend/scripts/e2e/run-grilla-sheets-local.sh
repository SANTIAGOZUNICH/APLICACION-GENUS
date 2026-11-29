#!/usr/bin/env bash
# E2E local (Chromium, teclado y mouse REALES) de la grilla compartida «como Google Sheets» — PR 1: edición directa,
# navegación y selección — sobre Producción → Plan semanal. Mismo entorno DESCARTABLE que run-semanas-mi-trabajo-db-local.sh
# (Postgres nuevo, login real; nunca Google, Neon ni Production). Deja capturas en $OUT.
#
#   npm run test:e2e:grilla-sheets    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/grilla-sheets-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
