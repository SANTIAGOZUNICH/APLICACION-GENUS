#!/usr/bin/env bash
# E2E local (Chromium, teclado/mouse/portapapeles REALES) de la grilla compartida — PR 2: copiar, cortar, pegar, borrar
# rangos y manija de relleno (4 direcciones) con guardado en lote, sobre Producción → Plan semanal. Mismo entorno
# DESCARTABLE que run-semanas-mi-trabajo-db-local.sh (Postgres nuevo, login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:grilla-sheets-pr2    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/grilla-sheets-pr2-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
