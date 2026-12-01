#!/usr/bin/env bash
# E2E local (Chromium real, usuario DEPOSITO) de los BORRADORES de Insumos persistidos en PostgreSQL: fila incompleta que sobrevive a
# recargar / cerrar sesión / otra sesión / otro dispositivo, migración idempotente de localStorage, edición libre, confirmación una
# sola vez y stock correcto. Entorno DESCARTABLE (Postgres nuevo, login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:insumos-borradores    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/insumos-borradores-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
