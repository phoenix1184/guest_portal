#!/bin/sh
if [ -x /usr/local/bin/diskguard ] && [ "${DG_SCRIPT:-}" != "$0" ]; then
  exec /usr/local/bin/diskguard build env DG_SCRIPT="$0" sh "$0" "$@"
fi
unset DG_SCRIPT
# Browser end-to-end tests (Playwright) against an isolated test stack.
#
#   app/inte/e2e/e2e.sh                       # all tests
#   app/inte/e2e/e2e.sh --project=desktop     # extra arguments go to "playwright test"
#   app/inte/e2e/e2e.sh -g "history"          # only tests whose title matches
#
# Builds the admin image from the current sources, starts database, router double, TLS proxy and
# admin in an internal Docker network (no internet, no production system involved), loads the
# fixtures, runs the browser tests and always removes the stack again.
# Results: app/inte/e2e/results/ (html report, screenshots and traces of failed tests, logs).
set -eu

E2E_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PORTAL_ROOT=$(CDPATH= cd -- "$E2E_DIR/../../.." && pwd)
PROJECT=guest-portal-e2e-$$
RESULTS_DIR=${E2E_RESULTS_DIR:-$E2E_DIR/results}

fail() { printf '%s\n' "ERROR: $*" >&2; exit 1; }
info() { printf '%s\n' "e2e: $*"; }

# Never share mutable fixtures between browser projects.
selected=
for arg in "$@"; do
  case "$arg" in
    --project=desktop|--project=mobile) [ -z "$selected" ] || fail "Select one project or omit --project for both"; selected=${arg#*=} ;;
    --project*) fail "Use --project=desktop or --project=mobile" ;;
  esac
done
if [ -z "$selected" ]; then
  status=0
  for viewport in desktop mobile; do
    sh "$E2E_DIR/e2e.sh" "--project=$viewport" "$@" || status=1
  done
  exit "$status"
fi
RESULTS_DIR=$RESULTS_DIR/$selected

command -v docker >/dev/null 2>&1 || fail "Docker CLI missing."
docker info >/dev/null 2>&1 || fail "Docker daemon is not reachable or access was denied."
docker compose version >/dev/null 2>&1 || fail "docker compose (v2) missing."
command -v openssl >/dev/null 2>&1 || fail "openssl missing (needed for the throw-away certificate of the test proxy)."

# Same base images as the production Dockerfiles / compose (pinned by digest).
export E2E_NODE_IMAGE=${E2E_NODE_IMAGE:-node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5}
export E2E_POSTGRES_IMAGE=${E2E_POSTGRES_IMAGE:-postgres:19-alpine}
export E2E_ADMIN_IMAGE=${E2E_ADMIN_IMAGE:-guest-portal-admin:e2e}
export E2E_PORTAL_IMAGE=${E2E_PORTAL_IMAGE:-guest-portal:e2e}
export E2E_RUNNER_IMAGE=${E2E_RUNNER_IMAGE:-guest-portal-e2e-runner:local}
export E2E_SUBNET_PREFIX=${E2E_SUBNET_PREFIX:-172.29.231}
case "$E2E_SUBNET_PREFIX" in
  *[!0-9.]*|*.*.*.*) fail "E2E_SUBNET_PREFIX must contain the first three octets, e.g. 172.29.231" ;;
esac

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/guest-portal-e2e.XXXXXX")
COMPOSE="docker compose -p $PROJECT -f $E2E_DIR/compose.e2e.yaml"
cleanup() {
  status=$?
  trap - EXIT INT TERM
  $COMPOSE --profile run down -v --remove-orphans >/dev/null 2>&1 || true
  docker rm -f "$PROJECT-runner" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
  exit "$status"
}
trap cleanup EXIT INT TERM

# Throw-away secrets and TLS certificate, valid for this run only.
export E2E_DB_SUPERUSER_PASSWORD=$(openssl rand -hex 24)
export E2E_ADMIN_DB_PASSWORD=$(openssl rand -hex 24)
export E2E_DB_PASSWORD=$(openssl rand -hex 24)
export E2E_GODMODE_PASSWORD=$(openssl rand -hex 16)
export E2E_SMS_TOKEN=$(openssl rand -hex 24)
export E2E_SMS_HMAC_SECRET=$(openssl rand -hex 32)
export E2E_GOTIFY_TOKEN=$(openssl rand -hex 12)
export E2E_CREDENTIAL_KEY=$(openssl rand -hex 32)
export E2E_CERT_DIR="$WORK_DIR/certs"
mkdir -p "$E2E_CERT_DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=guest-portal e2e" \
  -addext "subjectAltName=DNS:admin.e2e.test,DNS:gast.e2e.test,DNS:verify.e2e.test" \
  -keyout "$E2E_CERT_DIR/key.pem" -out "$E2E_CERT_DIR/cert.pem" >/dev/null 2>&1 ||
  fail "Test certificate could not be created."
# Secret files for portal and admin (read via <NAME>_FILE, like Compose secrets in production).
export E2E_SECRET_DIR="$WORK_DIR/secrets"
mkdir -p "$E2E_SECRET_DIR" "$WORK_DIR/admin-secrets"
export E2E_ADMIN_SECRET_DIR="$WORK_DIR/admin-secrets"
printf %s "$E2E_ADMIN_DB_PASSWORD" > "$E2E_ADMIN_SECRET_DIR/db_password"
chmod 755 "$E2E_ADMIN_SECRET_DIR"; chmod 644 "$E2E_ADMIN_SECRET_DIR/db_password"
printf %s "$E2E_DB_PASSWORD" > "$E2E_SECRET_DIR/db_password"
printf %s "$E2E_SMS_TOKEN" > "$E2E_SECRET_DIR/sms_webhook_token"
chmod 755 "$E2E_SECRET_DIR"; chmod 644 "$E2E_SECRET_DIR"/*
# Readable for the (user-namespaced) container; the directory is deleted after the run.
chmod 755 "$WORK_DIR" "$E2E_CERT_DIR"
chmod 644 "$E2E_CERT_DIR/key.pem" "$E2E_CERT_DIR/cert.pem"

info "building portal and admin image from the current sources"
docker build -q -t "$E2E_PORTAL_IMAGE" "$PORTAL_ROOT/app" >/dev/null || fail "Portal-Image-Build fehlgeschlagen."
docker build -q -t "$E2E_ADMIN_IMAGE" "$PORTAL_ROOT/admin" >/dev/null || fail "Admin-Image-Build fehlgeschlagen."
info "building test runner (Playwright + Chromium)"
docker build --label local.diskguard=disposable -q -t "$E2E_RUNNER_IMAGE" -f "$E2E_DIR/runner/Dockerfile" "$E2E_DIR" >/dev/null ||
  fail "Runner-Image-Build fehlgeschlagen."

info "starte Teststand"
$COMPOSE --profile run down -v --remove-orphans >/dev/null 2>&1 || true
$COMPOSE up -d --wait db mocks admin portal || {
  $COMPOSE logs --no-color --tail 80 >&2 || true
  fail "Test stack did not start."
}
info "lade Testdaten"
$COMPOSE exec -T db psql -X -v ON_ERROR_STOP=1 -U postgres -d guest_portal -f /e2e/fixtures/otp-privileges.sql || fail "OTP privileges"
$COMPOSE exec -T db psql -q -v ON_ERROR_STOP=1 -U postgres -d guest_portal \
  -f /e2e/fixtures/seed.sql >/dev/null || fail "Test data could not be loaded."

info "starte Browser-Tests"
set +e
$COMPOSE --profile run run --name "$PROJECT-runner" runner npx playwright test "$@"
rc=$?
set -e

rm -rf "$RESULTS_DIR"
mkdir -p "$RESULTS_DIR"
docker cp "$PROJECT-runner:/e2e/results/." "$RESULTS_DIR/" >/dev/null 2>&1 || true

# Graceful shutdown: SIGTERM must end portal and admin cleanly (exit 0) well before Docker's
# SIGKILL after 10 s.
for service in portal admin; do
  container=$($COMPOSE ps -q "$service")
  started=$(date +%s)
  $COMPOSE stop -t 10 "$service" >/dev/null 2>&1 || true
  seconds=$(( $(date +%s) - started ))
  code=$(docker inspect -f '{{.State.ExitCode}}' "$container" 2>/dev/null || echo "?")
  if [ "$code" = 0 ] && [ "$seconds" -lt 9 ]; then
    info "Shutdown $service: clean (exit 0, ${seconds}s)"
  else
    info "Shutdown $service: NICHT clean (exit $code, ${seconds}s)"
    rc=1
  fi
done
for service in portal admin mocks db; do
  $COMPOSE logs --no-color "$service" > "$RESULTS_DIR/$service.log" 2>&1 || true
done

if [ "$rc" -eq 0 ]; then
  info "OK: all browser tests passed. Report: $RESULTS_DIR/html/index.html"
else
  info "FAILED (exit $rc). Report, screenshots and traces: $RESULTS_DIR"
fi
exit "$rc"
