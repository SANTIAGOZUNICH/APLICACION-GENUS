#!/usr/bin/env bash
# E2E local (Chromium, teclado/mouse/portapapeles REALES + táctil emulado) de la grilla compartida — PR 4: Plan semanal en modo
# planilla (sheet), una acción mixta = un solo guardado, vista unificada (barra + encabezados), táctil (tap, mantener y arrastrar,
# manija de relleno, menú por pulsación larga, panel de buscar en tablet/teléfono) y la campana de avisos sin bucle. Mismo entorno
# DESCARTABLE que run-semanas-mi-trabajo-db-local.sh (Postgres nuevo, login real; nunca Google, Neon ni Production).
#
#   npm run test:e2e:grilla-sheets-pr4    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/grilla-sheets-pr4-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
