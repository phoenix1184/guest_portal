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
  fail "Docker-CLI fehlt. Dieses Skript benötigt den Docker-Testkontext; kein lokaler Fallback."
docker info >/dev/null 2>&1 ||
  fail "Docker-Daemon ist nicht erreichbar oder Zugriff verweigert."

test -f "$APP_DIR/Dockerfile" ||
  fail "Dockerfile fehlt: $APP_DIR/Dockerfile"
test -f "$APP_DIR/package.json" ||
  fail "package.json fehlt: $APP_DIR/package.json"
test -f "$TEST_ENV_FILE" ||
  fail "Test-Env fehlt: $TEST_ENV_FILE"
test -f "$TEST_ENV_LOADER" ||
  fail "Test-Env-Loader fehlt: $TEST_ENV_LOADER"

if [ "${APP_ENV+x}" = x ]; then
  fail "APP_ENV darf vor dem Testlauf nicht gesetzt sein."
fi

if [ "${POSTGRES_PASSWORD+x}" = x ]; then
  fail "POSTGRES_PASSWORD darf vor dem Testlauf nicht gesetzt sein."
fi

# Validate in a separate process: exported test values must not affect Docker.
test -r "$TEST_ENV_FILE" ||
  fail "Test-Env ist nicht lesbar: $TEST_ENV_FILE"
sh "$TEST_ENV_LOADER" "$TEST_ENV_FILE" ||
  fail "Test-Env-Validierung fehlgeschlagen."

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

docker run --rm \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --env-file "$TEST_ENV_FILE" \
  "$TEST_IMAGE" \
  sh -lc '
    set -eu

    if [ "${APP_ENV+x}" = x ]; then
      printf "%s\n" \
        "FEHLER: APP_ENV darf aus der Test-Env nicht übernommen werden." >&2
      exit 1
    fi

    unset POSTGRES_PASSWORD

    if [ "${POSTGRES_PASSWORD+x}" = x ]; then
      printf "%s\n" \
        "FEHLER: POSTGRES_PASSWORD darf im Unit-Testprozess nicht gesetzt sein." >&2
      exit 1
    fi

    test -d dist/inte/src/lib || exit 1
    test -f dist/inte/src/integration-tests/inte-src-integration-tests-qr-pair-http.integration.test.js || exit 1
    test_list=$(mktemp /tmp/guest-portal-tests.XXXXXX)
    trap '\''rm -f "$test_list"'\'' EXIT
    find dist/inte/src/lib -type f -name "*.test.js" -print0 > "$test_list"
    if [ ! -s "$test_list" ]; then
      printf "%s\n" "FEHLER: Keine kompilierten Bibliothekstests gefunden." >&2
      exit 1
    fi

    APP_ENV=test npm run test
  '

printf '%s\n' \
  "OK: Test-Image erfolgreich gebaut und verwendet." \
  "OK: Test-Image mit Build und separatem Typecheck erfolgreich erstellt; konfigurierte App-Tests bestanden."
