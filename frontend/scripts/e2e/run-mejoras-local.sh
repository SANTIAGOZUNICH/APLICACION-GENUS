#!/usr/bin/env bash
# E2E local (Chromium real, teclado/mouse/táctil) de Remito Nº en Entregados, detalle compacto de Entregas, cliente del mapa y Pegar desde Excel de Inventario ME. Base DESCARTABLE.
#   npm run test:e2e:mejoras    (desde frontend/)
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_LIVE_SYNC=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/mejoras-validate.mjs exec bash scripts/e2e/run-semanas-mi-trabajo-db-local.sh
