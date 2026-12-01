#!/usr/bin/env bash
# Integraciones críticas del circuito productivo contra un Postgres YA LEVANTADO (service de GitHub Actions o local).
# Equivale a run-semanas-priorities-db-local.sh pero sin crear el cluster, y con UNA BASE NUEVA POR SUITE
# (las suites comparten tablas/estado —p. ej. la semana en borrador— y combinadas se pisan entre sí).
#
#   CI_PG_HOST=127.0.0.1 CI_PG_PORT=5432 CI_PG_USER=genus CI_PG_PASSWORD=... bash scripts/e2e/ci-circuito-db.sh
#
# Pasos: proxy WebSocket→Postgres en 127.0.0.1:443 (el driver Neon exige wss://localhost; requiere root o
# CAP_NET_BIND_SERVICE) → por cada suite de scripts/e2e/ci-circuito-suites.txt: crea base, aplica TODAS las migraciones
# (setup-e2e-db.mjs), verifica (la primera vez) que quedaron aplicadas, corre vitest de esa suite y borra la base.
# Nunca corre en Vercel/producción (guardas de e2e-safety.mjs). Falla si CUALQUIER suite falla (corre todas igual).
set -uo pipefail
cd "$(dirname "$0")/../.."   # frontend/

if [[ -n "${VERCEL:-}" || -n "${VERCEL_ENV:-}" || "${GENUS_ENV:-}" == "production" ]]; then
  echo "[ci-circuito] ABORTADO: nunca corre en Vercel ni en producción." >&2; exit 1
fi
PG_HOST="${CI_PG_HOST:-127.0.0.1}"; PG_PORT="${CI_PG_PORT:-5432}"; PG_USER="${CI_PG_USER:-genus}"
PG_PASSWORD="${CI_PG_PASSWORD:?falta CI_PG_PASSWORD}"
SUITES_FILE="scripts/e2e/ci-circuito-suites.txt"
STATE_DIR="$(pwd)/.e2e-local"; CERT_DIR="$STATE_DIR/certs"; mkdir -p "$STATE_DIR"
psql_admin() { PGPASSWORD="$PG_PASSWORD" psql -q -v ON_ERROR_STOP=1 -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d postgres "$@"; }

if (exec 3<>/dev/tcp/127.0.0.1/443) 2>/dev/null; then echo "[ci-circuito] ABORTADO: el puerto 443 ya está en uso." >&2; exit 1; fi
GENUS_E2E_SYSTEM_CA="${NODE_EXTRA_CA_CERTS:-}" setsid node scripts/e2e/local-pg-wsproxy.mjs --cert-dir "$CERT_DIR" --pg-port "$PG_PORT" --listen-port 443 > "$STATE_DIR/wsproxy.log" 2>&1 &
PROXY_PID=$!
trap 'kill -- "-$PROXY_PID" 2>/dev/null || kill "$PROXY_PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do [[ -f "$CERT_DIR/ca-bundle.pem" ]] && grep -q "wss://" "$STATE_DIR/wsproxy.log" 2>/dev/null && break; sleep 0.2; done
grep -q "wss://" "$STATE_DIR/wsproxy.log" || { cat "$STATE_DIR/wsproxy.log" >&2; echo "[ci-circuito] el proxy no arrancó (¿permiso para 443?)" >&2; exit 1; }
export NODE_EXTRA_CA_CERTS="$CERT_DIR/ca-bundle.pem"
export GENUS_E2E_CONFIRM_DISPOSABLE_DB=yes
export GENUS_E2E_BASE_URL="http://localhost:3100"   # la app no se levanta; la guarda exige una URL local

FAILED=(); N=0; VERIFIED=0
while IFS= read -r line; do
  suite="${line%%#*}"; suite="$(echo "$suite" | xargs)"; [[ -z "$suite" ]] && continue
  N=$((N + 1)); db="genus_ci_$N"
  echo; echo "::group::[ci-circuito] $suite (base $db)"
  psql_admin -c "drop database if exists $db" -c "create database $db" || { FAILED+=("$suite (crear base)"); echo "::endgroup::"; continue; }
  # El host DEBE ser "localhost" sin puerto: el driver Neon arma wss://localhost/v2 (el proxy).
  export GENUS_E2E_DATABASE_URL="postgres://${PG_USER}:${PG_PASSWORD}@localhost/${db}"
  ok=1
  node scripts/e2e/setup-e2e-db.mjs || ok=0
  if [[ $ok == 1 && $VERIFIED == 0 ]]; then node scripts/e2e/verify-migrations-applied.mjs || ok=0; VERIFIED=1; fi
  if [[ $ok == 1 ]]; then npx vitest run "src/integration/${suite}.db.integration.test.ts" --no-file-parallelism --reporter=verbose || ok=0; fi
  psql_admin -c "drop database if exists $db" >/dev/null 2>&1 || true
  [[ $ok == 1 ]] || FAILED+=("$suite")
  echo "::endgroup::"
done < "$SUITES_FILE"

echo
if (( ${#FAILED[@]} )); then echo "[ci-circuito] FALLARON ${#FAILED[@]} de $N suites: ${FAILED[*]}" >&2; exit 1; fi
echo "[ci-circuito] OK: $N suites verdes."
