#!/bin/sh
if [ -x /usr/local/bin/diskguard ] && [ "${DG_SCRIPT:-}" != "$0" ]; then
  exec /usr/local/bin/diskguard build env DG_SCRIPT="$0" sh "$0" "$@"
fi
unset DG_SCRIPT
set -eu

APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_IMAGE=${GUEST_PORTAL_TEST_IMAGE:-guest-portal-test:local}
TEST_ENV_FILE="$APP_DIR/inte/guest-portal.test.env"
TEST_ENV_LOADER="$APP_DIR/inte/scripts/load-test-env.sh"

fail() {
  printf '%s\n' "ERROR: $*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 ||
  fail "Docker CLI missing. This script needs the Docker test context; there is no local fallback."
docker info >/dev/null 2>&1 ||
  fail "Docker daemon is not reachable or access was denied."

test -f "$APP_DIR/Dockerfile" ||
  fail "Dockerfile missing: $APP_DIR/Dockerfile"
test -f "$APP_DIR/package.json" ||
  fail "package.json missing: $APP_DIR/package.json"
test -f "$TEST_ENV_FILE" ||
  fail "Test env missing: $TEST_ENV_FILE"
test -f "$TEST_ENV_LOADER" ||
  fail "Test env loader missing: $TEST_ENV_LOADER"

if [ "${APP_ENV+x}" = x ]; then
  fail "APP_ENV must not be set before the test run."
fi

if [ "${POSTGRES_PASSWORD+x}" = x ]; then
  fail "POSTGRES_PASSWORD must not be set before the test run."
fi

# Validate in a separate process: exported test values must not affect Docker.
test -r "$TEST_ENV_FILE" ||
  fail "Test env is not readable: $TEST_ENV_FILE"
sh "$TEST_ENV_LOADER" "$TEST_ENV_FILE" ||
  fail "Test env validation failed."

ADMIN_DIR=$(CDPATH= cd -- "$APP_DIR/../admin" && pwd) || fail "Admin source directory missing."
for file in package.json package-lock.json tsconfig.json; do
  test -r "$ADMIN_DIR/$file" || fail "Admin source context incomplete: $file"
done
test -d "$ADMIN_DIR/prod/src" || fail "Admin source directory prod/src missing."

docker build \
  --build-context "admin_source=$ADMIN_DIR" \
  --target test \
  --tag "$TEST_IMAGE" \
  "$APP_DIR"

docker run --rm \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --env-file "$TEST_ENV_FILE" \
  "$TEST_IMAGE" \
  sh -lc '
    set -eu

    if [ "${APP_ENV+x}" = x ]; then
      printf "%s\n" \
        "ERROR: APP_ENV must not be taken from the test env." >&2
      exit 1
    fi

    unset POSTGRES_PASSWORD

    if [ "${POSTGRES_PASSWORD+x}" = x ]; then
      printf "%s\n" \
        "ERROR: POSTGRES_PASSWORD must not be set in the unit test process." >&2
      exit 1
    fi

    test -d dist/inte/src/lib || exit 1
    test -f dist/inte/src/integration-tests/inte-src-integration-tests-qr-pair-http.integration.test.js || exit 1
    test_list=$(mktemp /tmp/guest-portal-tests.XXXXXX)
    trap '\''rm -f "$test_list"'\'' EXIT
    find dist/inte/src/lib -type f -name "*.test.js" -print0 > "$test_list"
    if [ ! -s "$test_list" ]; then
      printf "%s\n" "ERROR: Keine kompilierten Bibliothekstests gefunden." >&2
      exit 1
    fi

    APP_ENV=test npm run test
  '

printf '%s\n' \
  "OK: test image built and used successfully." \
  "OK: test image built with a separate type check; configured app tests passed."
