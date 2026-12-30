#!/usr/bin/env bash
# E2E (Chromium real): circuito integral de una sola OP hasta el Portal. Entorno DESCARTABLE.
set -euo pipefail
cd "$(dirname "$0")/../.."
GENUS_E2E_FAKE_BLOB_TOKEN=1 GENUS_E2E_VALIDATE_SCRIPT=scripts/e2e/parciales-op-integral-validate.mjs exec bash scripts/e2e/run-portal-e2e-local.sh
