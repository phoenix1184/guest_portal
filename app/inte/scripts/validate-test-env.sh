#!/bin/sh

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LOADER="$SCRIPT_DIR/load-test-env.sh"

fail() {
  printf 'Fehler: %s\n' "$1" >&2
  exit 1
}

require_value() {
  name=$1
  value=$(eval "printf '%s' \"\${$name-}\"")

  if [ -z "$value" ]; then
    fail "$name muss in der Test-Env-Datei gesetzt sein."
  fi

  if [ "$value" = "replace-me" ]; then
    fail "$name enthält noch den Platzhalter replace-me."
  fi
}

is_positive_integer() {
  case "$1" in
    ''|*[!0-9]*)
      return 1
      ;;
    *)
      [ "$1" -ge 1 ] 2>/dev/null
      ;;
  esac
}

is_non_negative_integer() {
  case "$1" in
    ''|*[!0-9]*)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

is_boolean() {
  case "$1" in
    true|false|TRUE|FALSE|True|False|1|0|yes|YES|Yes|no|NO|No)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_http_url() {
  case "$1" in
    http://*|https://*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_absolute_path() {
  case "$1" in
    /*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

is_safe_docker_name() {
  case "$1" in
    ''|*[!A-Za-z0-9_.-]*)
      return 1
      ;;
    *)
      return 0
      ;;
  esac
}

is_ipv4_octet() {
  value=$1

  case "$value" in
    ''|*[!0-9]*)
      return 1
      ;;
  esac

  [ "$value" -ge 0 ] 2>/dev/null && [ "$value" -le 255 ] 2>/dev/null
}

is_ipv4_cidr() {
  cidr=$1
  address=${cidr%/*}
  prefix=${cidr#*/}

  if [ "$address" = "$cidr" ] || [ "$prefix" = "$cidr" ]; then
    return 1
  fi

  old_ifs=$IFS
  IFS=.
  set -- $address
  IFS=$old_ifs

  if [ "$#" -ne 4 ]; then
    return 1
  fi

  for octet in "$@"; do
    if ! is_ipv4_octet "$octet"; then
      return 1
    fi
  done

  case "$prefix" in
    ''|*[!0-9]*)
      return 1
      ;;
  esac

  [ "$prefix" -ge 0 ] 2>/dev/null && [ "$prefix" -le 32 ] 2>/dev/null
}

if [ "$#" -ne 1 ]; then
  printf '%s\n' \
    'Usage: ./validate-test-env.sh /path/to/guest-portal.test.env' \
    >&2
  exit 2
fi

ENV_FILE=$1

if [ ! -f "$LOADER" ]; then
  fail "Env-Loader fehlt: $LOADER"
fi

if [ ! -r "$LOADER" ]; then
  fail "Env-Loader ist nicht lesbar: $LOADER"
fi

. "$LOADER" "$ENV_FILE"

for name in \
  GUEST_PORTAL_TEST_IMAGE \
  GUEST_PORTAL_APP_DIR \
  GUEST_PORTAL_TEST_DOCKER_NETWORK \
  GUEST_PORTAL_TEST_POSTGRES_CONTAINER \
  GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE \
  GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT \
  POSTGRES_HOST \
  POSTGRES_PORT \
  POSTGRES_DB \
  POSTGRES_USER \
  TEST_EXPECTED_POSTGRES_HOST \
  TEST_EXPECTED_POSTGRES_DB \
  TEST_EXPECTED_POSTGRES_USER \
  GUEST_WIFI_SSID \
  PUBLIC_BASE_URL \
  VERIFY_PUBLIC_BASE_URL \
  PORT \
  DEFAULT_LOCALE \
  LOG_LEVEL \
  MAX_DEVICES_PER_ACCESS \
  OTP_LENGTH \
  OTP_TTL_MINUTES \
  QR_TOKEN_TTL_MINUTES \
  QR_PAIRING_TTL_MINUTES \
  QR_PAIRING_MAX_ATTEMPTS \
  QR_PAIRING_CODE_LENGTH \
  GUEST_NETWORK_CIDR \
  SMTP_HOST \
  SMTP_PORT \
  SMTP_SECURE \
  SMTP_USER \
  SMTP_PASS \
  SMTP_FROM \
  MIKROTIK_BASE_URL \
  MIKROTIK_USERNAME \
  MIKROTIK_PASSWORD \
  MIKROTIK_HOTSPOT_PROFILE \
  MIKROTIK_VERIFY_TLS \
  HOTSPOT_CREDENTIAL_ENCRYPTION_KEY
do
  require_value "$name"
done

if [ "$POSTGRES_HOST" != "$TEST_EXPECTED_POSTGRES_HOST" ]; then
  fail 'POSTGRES_HOST stimmt nicht mit TEST_EXPECTED_POSTGRES_HOST überein.'
fi

if [ "$POSTGRES_DB" != "$TEST_EXPECTED_POSTGRES_DB" ]; then
  fail 'POSTGRES_DB stimmt nicht mit TEST_EXPECTED_POSTGRES_DB überein.'
fi

if [ "$POSTGRES_USER" != "$TEST_EXPECTED_POSTGRES_USER" ]; then
  fail 'POSTGRES_USER stimmt nicht mit TEST_EXPECTED_POSTGRES_USER überein.'
fi

if ! is_absolute_path "$GUEST_PORTAL_APP_DIR"; then
  fail 'GUEST_PORTAL_APP_DIR muss ein absoluter Pfad sein.'
fi

if [ ! -d "$GUEST_PORTAL_APP_DIR" ]; then
  fail 'GUEST_PORTAL_APP_DIR existiert nicht oder ist kein Verzeichnis.'
fi

for app_file in Dockerfile package.json tsconfig.json; do
  if [ ! -f "$GUEST_PORTAL_APP_DIR/$app_file" ]; then
    fail "GUEST_PORTAL_APP_DIR enthält nicht die erwartete Datei: $app_file"
  fi
done

for source_dir in prod/src inte/src; do
  if [ ! -d "$GUEST_PORTAL_APP_DIR/$source_dir" ]; then
    fail "GUEST_PORTAL_APP_DIR enthält kein $source_dir-Verzeichnis."
  fi
done


if ! is_safe_docker_name "$GUEST_PORTAL_TEST_IMAGE"; then
  fail 'GUEST_PORTAL_TEST_IMAGE enthält unzulässige Zeichen.'
fi

if ! is_safe_docker_name "$GUEST_PORTAL_TEST_DOCKER_NETWORK"; then
  fail 'GUEST_PORTAL_TEST_DOCKER_NETWORK enthält unzulässige Zeichen.'
fi

if ! is_safe_docker_name "$GUEST_PORTAL_TEST_POSTGRES_CONTAINER"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_CONTAINER enthält unzulässige Zeichen.'
fi

if ! is_absolute_path "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE muss ein absoluter Pfad sein.'
fi

if [ ! -f "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE ist keine reguläre Datei.'
fi

if [ ! -r "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE ist nicht lesbar.'
fi

if [ ! -s "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE darf nicht leer sein.'
fi

if ! is_absolute_path "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT muss ein absoluter Containerpfad sein.'
fi

if ! is_positive_integer "$POSTGRES_PORT" || [ "$POSTGRES_PORT" -gt 65535 ]; then
  fail 'POSTGRES_PORT muss ein gültiger Port zwischen 1 und 65535 sein.'
fi

if ! is_positive_integer "$PORT" || [ "$PORT" -gt 65535 ]; then
  fail 'PORT muss ein gültiger Port zwischen 1 und 65535 sein.'
fi

if ! is_non_negative_integer "$MAX_DEVICES_PER_ACCESS"; then
  fail 'MAX_DEVICES_PER_ACCESS muss eine nichtnegative Ganzzahl sein.'
fi

for name in \
  OTP_LENGTH \
  OTP_TTL_MINUTES \
  QR_TOKEN_TTL_MINUTES \
  QR_PAIRING_TTL_MINUTES \
  QR_PAIRING_CODE_LENGTH
do
  value=$(eval "printf '%s' \"\${$name-}\"")
  if ! is_positive_integer "$value"; then
    fail "$name muss eine positive Ganzzahl sein."
  fi
done

if ! is_non_negative_integer "$QR_PAIRING_MAX_ATTEMPTS"; then
  fail 'QR_PAIRING_MAX_ATTEMPTS muss eine nichtnegative Ganzzahl sein.'
fi

if [ "$QR_PAIRING_TTL_MINUTES" -gt "$QR_TOKEN_TTL_MINUTES" ]; then
  fail 'QR_PAIRING_TTL_MINUTES darf QR_TOKEN_TTL_MINUTES nicht überschreiten.'
fi

case "$LOG_LEVEL" in
  debug|info|warn|error)
    ;;
  *)
    fail 'LOG_LEVEL muss debug, info, warn oder error sein.'
    ;;
esac

if ! is_boolean "$SMTP_SECURE"; then
  fail 'SMTP_SECURE muss ein gültiger boolescher Wert sein.'
fi

if ! is_boolean "$MIKROTIK_VERIFY_TLS"; then
  fail 'MIKROTIK_VERIFY_TLS muss ein gültiger boolescher Wert sein.'
fi

if ! is_http_url "$PUBLIC_BASE_URL"; then
  fail 'PUBLIC_BASE_URL muss mit http:// oder https:// beginnen.'
fi

if ! is_http_url "$VERIFY_PUBLIC_BASE_URL"; then
  fail 'VERIFY_PUBLIC_BASE_URL muss mit http:// oder https:// beginnen.'
fi

if ! is_http_url "$MIKROTIK_BASE_URL"; then
  fail 'MIKROTIK_BASE_URL muss mit http:// oder https:// beginnen.'
fi

if ! is_ipv4_cidr "$GUEST_NETWORK_CIDR"; then
  fail 'GUEST_NETWORK_CIDR muss eine gültige IPv4-CIDR-Notation enthalten.'
fi

case "$HOTSPOT_CREDENTIAL_ENCRYPTION_KEY" in
  *[!0-9A-Fa-f]*)
    fail 'HOTSPOT_CREDENTIAL_ENCRYPTION_KEY darf nur Hex-Zeichen enthalten.'
    ;;
esac

if [ "${#HOTSPOT_CREDENTIAL_ENCRYPTION_KEY}" -ne 64 ]; then
  fail 'HOTSPOT_CREDENTIAL_ENCRYPTION_KEY muss exakt 64 Hex-Zeichen enthalten.'
fi

if [ -n "${APP_ENV+x}" ]; then
  fail 'APP_ENV darf nach dem Laden der Test-Env nicht gesetzt sein.'
fi

if [ -n "${POSTGRES_PASSWORD+x}" ]; then
  fail 'POSTGRES_PASSWORD darf nach dem Laden der Test-Env nicht gesetzt sein.'
fi

printf '%s\n' \
  'OK: Test-Env-Konfiguration ist vollständig und strukturell gültig.' \
  'OK: Keine Docker-Container gestartet.' \
  'OK: Keine Datenbankverbindung geöffnet.'
