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
  fail "Docker CLI missing; there is no local fallback."
docker info >/dev/null 2>&1 ||
  fail "Docker daemon is not reachable or access was denied."

read_test_env_value() {
  variable_name=$1

  sed -n \
    -e "s/^[[:space:]]*${variable_name}[[:space:]]*=[[:space:]]*//p" \
    "$TEST_ENV_FILE" \
    | sed -n '1p' \
    | sed \
        -e 's/^[[:space:]]*//' \
        -e 's/[[:space:]]*$//' \
        -e 's/^"//' \
        -e 's/"$//' \
        -e "s/^'//" \
        -e "s/'$//"
}
test -f "$APP_DIR/Dockerfile" ||
  fail "Dockerfile missing: $APP_DIR/Dockerfile"
test -f "$APP_DIR/package.json" ||
  fail "package.json missing: $APP_DIR/package.json"
test -f "$TEST_ENV_FILE" ||
  fail "Test env missing: $TEST_ENV_FILE"
test -f "$TEST_ENV_LOADER" ||
  fail "Test env loader missing: $TEST_ENV_LOADER"

if [ "${APP_ENV+x}" = x ]; then
  fail "APP_ENV must not be set before the database test run."
fi

if [ "${POSTGRES_PASSWORD+x}" = x ]; then
  fail "POSTGRES_PASSWORD must not be set before the database test run."
fi

test -r "$TEST_ENV_FILE" ||
  fail "Test env is not readable."
sh "$TEST_ENV_LOADER" "$TEST_ENV_FILE" ||
  fail "Test env validation failed."

TEST_SECRET_FILE=$(
  read_test_env_value \
    "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE"
) || fail \
  "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE is missing in the test env."

TEST_SECRET_MOUNT=$(
  read_test_env_value \
    "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
) || fail \
  "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT is missing in the test env."

case "$TEST_SECRET_FILE" in
  /*) ;;
  *) fail "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE must be absolute." ;;
esac

case "$TEST_SECRET_MOUNT" in
  /*) ;;
  *) fail "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT must be absolute." ;;
esac

test -f "$TEST_SECRET_FILE" ||
  fail "Test secret file missing or not a regular file."
test -r "$TEST_SECRET_FILE" ||
  fail "Test secret file is not readable."
test -s "$TEST_SECRET_FILE" ||
  fail "Test secret file is empty."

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

TEST_DOCKER_NETWORK=$(read_test_env_value GUEST_PORTAL_TEST_DOCKER_NETWORK)
TEST_DOCKER_NETWORK=${TEST_DOCKER_NETWORK:-db_net}
case "$TEST_DOCKER_NETWORK" in
  *[!A-Za-z0-9_.-]*|replace-me) fail "GUEST_PORTAL_TEST_DOCKER_NETWORK is invalid: $TEST_DOCKER_NETWORK" ;;
esac

docker run --rm \
  --read-only \
  --network "$TEST_DOCKER_NETWORK" \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --env-file "$TEST_ENV_FILE" \
  --mount "type=bind,src=$TEST_SECRET_FILE,dst=$TEST_SECRET_MOUNT,readonly" \
  "$TEST_IMAGE" \
  sh -lc '
    set -eu

    if [ "${APP_ENV+x}" = x ]; then
      printf "%s\n" \
        "ERROR: APP_ENV must not be taken from the test env." >&2
      exit 1
    fi

    if [ "${POSTGRES_PASSWORD+x}" = x ]; then
      printf "%s\n" \
        "ERROR: POSTGRES_PASSWORD must not be set in the database test process." >&2
      exit 1
    fi

    : "${GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT:?ERROR: secret mount path missing.}"

    test -f "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
    test -r "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
    test -s "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"

    test -f dist/inte/src/scripts/inte-src-scripts-run-db-tests.js
    exec env APP_ENV=test node dist/inte/src/scripts/inte-src-scripts-run-db-tests.js
  '

printf '%s\n' \
  "OK: database test image built and used successfully." \
  "OK: type check, build and database integration tests passed."
