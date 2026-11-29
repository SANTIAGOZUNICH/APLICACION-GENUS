#!/usr/bin/env bash
# E2E local (Chromium, teclado/mouse/portapapeles REALES) de la grilla compartida — PR 3: deshacer/rehacer persistente sin pisar
# cambios ajenos, valor esperado por celda, buscar y reemplazar, menú contextual, barra de contenido, ancho/orden/filtro de
# columnas, sobre Producción → Plan semanal. Mismo entorno DESCARTABLE que run-semanas-mi-trabajo-db-local.sh (Postgres nuevo,
# login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:grilla-sheets-pr3    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/grilla-sheets-pr3-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
