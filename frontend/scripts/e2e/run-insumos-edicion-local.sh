#!/usr/bin/env bash
# E2E local (Chromium, teclado/mouse/portapapeles REALES) de la edición de INSUMOS de Depósito (Ingresos ME): edición libre,
# recuperación de ingresos anulados, guardado confiable, persistencia (recargar / cerrar sesión / otra sesión), conflicto entre
# dos sesiones y contraste en tema oscuro. Mismo entorno DESCARTABLE que run-semanas-mi-trabajo-db-local.sh (Postgres nuevo,
# login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:insumos-edicion    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/insumos-edicion-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
