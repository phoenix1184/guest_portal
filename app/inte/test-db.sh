#!/bin/sh
set -eu

APP_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TEST_IMAGE=${GUEST_PORTAL_TEST_IMAGE:-guest-portal-test:local}
TEST_ENV_FILE="$APP_DIR/inte/guest-portal.test.env"
TEST_ENV_LOADER="$APP_DIR/inte/scripts/load-test-env.sh"

fail() {
  printf '%s\n' "FEHLER: $*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 ||
  fail "Docker-CLI fehlt; kein lokaler Fallback."
docker info >/dev/null 2>&1 ||
  fail "Docker-Daemon nicht erreichbar oder Zugriff verweigert."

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
  fail "Dockerfile fehlt: $APP_DIR/Dockerfile"
test -f "$APP_DIR/package.json" ||
  fail "package.json fehlt: $APP_DIR/package.json"
test -f "$TEST_ENV_FILE" ||
  fail "Test-Env fehlt: $TEST_ENV_FILE"
test -f "$TEST_ENV_LOADER" ||
  fail "Test-Env-Loader fehlt: $TEST_ENV_LOADER"

if [ "${APP_ENV+x}" = x ]; then
  fail "APP_ENV darf vor dem DB-Testlauf nicht gesetzt sein."
fi

if [ "${POSTGRES_PASSWORD+x}" = x ]; then
  fail "POSTGRES_PASSWORD darf vor dem DB-Testlauf nicht gesetzt sein."
fi

test -r "$TEST_ENV_FILE" ||
  fail "Test-Env ist nicht lesbar."
sh "$TEST_ENV_LOADER" "$TEST_ENV_FILE" ||
  fail "Test-Env-Validierung fehlgeschlagen."

TEST_SECRET_FILE=$(
  read_test_env_value \
    "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE"
) || fail \
  "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE fehlt in der Test-Env."

TEST_SECRET_MOUNT=$(
  read_test_env_value \
    "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
) || fail \
  "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT fehlt in der Test-Env."

case "$TEST_SECRET_FILE" in
  /*) ;;
  *) fail "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE muss absolut sein." ;;
esac

case "$TEST_SECRET_MOUNT" in
  /*) ;;
  *) fail "GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT muss absolut sein." ;;
esac

test -f "$TEST_SECRET_FILE" ||
  fail "Test-Secret-Datei fehlt oder ist keine reguläre Datei."
test -r "$TEST_SECRET_FILE" ||
  fail "Test-Secret-Datei ist nicht lesbar."
test -s "$TEST_SECRET_FILE" ||
  fail "Test-Secret-Datei ist leer."

ADMIN_DIR=$(CDPATH= cd -- "$APP_DIR/../admin" && pwd) || fail "Admin-Quellverzeichnis fehlt."
for file in package.json package-lock.json tsconfig.json; do
  test -r "$ADMIN_DIR/$file" || fail "Admin-Quellkontext unvollständig: $file"
done
test -d "$ADMIN_DIR/prod/src" || fail "Admin-Quellverzeichnis prod/src fehlt."

docker build \
  --build-context "admin_source=$ADMIN_DIR" \
  --target test \
  --tag "$TEST_IMAGE" \
  "$APP_DIR"

TEST_DOCKER_NETWORK=$(read_test_env_value GUEST_PORTAL_TEST_DOCKER_NETWORK)
TEST_DOCKER_NETWORK=${TEST_DOCKER_NETWORK:-db_net}
case "$TEST_DOCKER_NETWORK" in
  *[!A-Za-z0-9_.-]*|replace-me) fail "GUEST_PORTAL_TEST_DOCKER_NETWORK ist ungültig: $TEST_DOCKER_NETWORK" ;;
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
        "FEHLER: APP_ENV darf nicht aus der Test-Env übernommen werden." >&2
      exit 1
    fi

    if [ "${POSTGRES_PASSWORD+x}" = x ]; then
      printf "%s\n" \
        "FEHLER: POSTGRES_PASSWORD darf im DB-Testprozess nicht gesetzt sein." >&2
      exit 1
    fi

    : "${GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT:?FEHLER: Secret-Mount-Pfad fehlt.}"

    test -f "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
    test -r "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"
    test -s "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"

    test -f dist/inte/src/scripts/inte-src-scripts-run-db-tests.js
    exec env APP_ENV=test node dist/inte/src/scripts/inte-src-scripts-run-db-tests.js
  '

printf '%s\n' \
  "OK: DB-Test-Image erfolgreich gebaut und verwendet." \
  "OK: Typecheck, Build und DB-Integrationstests erfolgreich."
