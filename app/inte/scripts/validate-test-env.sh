#!/bin/sh

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LOADER="$SCRIPT_DIR/load-test-env.sh"

fail() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

require_value() {
  name=$1
  value=$(eval "printf '%s' \"\${$name-}\"")

  if [ -z "$value" ]; then
    fail "$name must be set in the test env file."
  fi

  if [ "$value" = "replace-me" ]; then
    fail "$name still contains the placeholder replace-me."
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
  fail "Env loader missing: $LOADER"
fi

if [ ! -r "$LOADER" ]; then
  fail "Env loader is not readable: $LOADER"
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
  fail 'POSTGRES_HOST does not match TEST_EXPECTED_POSTGRES_HOST.'
fi

if [ "$POSTGRES_DB" != "$TEST_EXPECTED_POSTGRES_DB" ]; then
  fail 'POSTGRES_DB does not match TEST_EXPECTED_POSTGRES_DB.'
fi

if [ "$POSTGRES_USER" != "$TEST_EXPECTED_POSTGRES_USER" ]; then
  fail 'POSTGRES_USER does not match TEST_EXPECTED_POSTGRES_USER.'
fi

if ! is_absolute_path "$GUEST_PORTAL_APP_DIR"; then
  fail 'GUEST_PORTAL_APP_DIR must be an absolute path.'
fi

if [ ! -d "$GUEST_PORTAL_APP_DIR" ]; then
  fail 'GUEST_PORTAL_APP_DIR does not exist or is not a directory.'
fi

for app_file in Dockerfile package.json tsconfig.json; do
  if [ ! -f "$GUEST_PORTAL_APP_DIR/$app_file" ]; then
    fail "GUEST_PORTAL_APP_DIR does not contain the expected file: $app_file"
  fi
done

for source_dir in prod/src inte/src; do
  if [ ! -d "$GUEST_PORTAL_APP_DIR/$source_dir" ]; then
    fail "GUEST_PORTAL_APP_DIR does not contain a $source_dir directory."
  fi
done


if ! is_safe_docker_name "$GUEST_PORTAL_TEST_IMAGE"; then
  fail 'GUEST_PORTAL_TEST_IMAGE contains invalid characters.'
fi

if ! is_safe_docker_name "$GUEST_PORTAL_TEST_DOCKER_NETWORK"; then
  fail 'GUEST_PORTAL_TEST_DOCKER_NETWORK contains invalid characters.'
fi

if ! is_safe_docker_name "$GUEST_PORTAL_TEST_POSTGRES_CONTAINER"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_CONTAINER contains invalid characters.'
fi

if ! is_absolute_path "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE must be an absolute path.'
fi

if [ ! -f "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE is not a regular file.'
fi

if [ ! -r "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE is not readable.'
fi

if [ ! -s "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE" ]; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_FILE must not be empty.'
fi

if ! is_absolute_path "$GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT"; then
  fail 'GUEST_PORTAL_TEST_POSTGRES_PASSWORD_MOUNT must be an absolute container path.'
fi

if ! is_positive_integer "$POSTGRES_PORT" || [ "$POSTGRES_PORT" -gt 65535 ]; then
  fail 'POSTGRES_PORT must be a valid port between 1 and 65535.'
fi

if ! is_positive_integer "$PORT" || [ "$PORT" -gt 65535 ]; then
  fail 'PORT must be a valid port between 1 and 65535.'
fi

if ! is_non_negative_integer "$MAX_DEVICES_PER_ACCESS"; then
  fail 'MAX_DEVICES_PER_ACCESS must be a non-negative integer.'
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
    fail "$name must be a positive integer."
  fi
done

if ! is_non_negative_integer "$QR_PAIRING_MAX_ATTEMPTS"; then
  fail 'QR_PAIRING_MAX_ATTEMPTS must be a non-negative integer.'
fi

if [ "$QR_PAIRING_TTL_MINUTES" -gt "$QR_TOKEN_TTL_MINUTES" ]; then
  fail 'QR_PAIRING_TTL_MINUTES must not exceed QR_TOKEN_TTL_MINUTES.'
fi

case "$LOG_LEVEL" in
  debug|info|warn|error)
    ;;
  *)
    fail 'LOG_LEVEL must be debug, info, warn or error.'
    ;;
esac

if ! is_boolean "$SMTP_SECURE"; then
  fail 'SMTP_SECURE must be a valid boolean value.'
fi

if ! is_boolean "$MIKROTIK_VERIFY_TLS"; then
  fail 'MIKROTIK_VERIFY_TLS must be a valid boolean value.'
fi

if ! is_http_url "$PUBLIC_BASE_URL"; then
  fail 'PUBLIC_BASE_URL must start with http:// or https://.'
fi

if ! is_http_url "$VERIFY_PUBLIC_BASE_URL"; then
  fail 'VERIFY_PUBLIC_BASE_URL must start with http:// or https://.'
fi

if ! is_http_url "$MIKROTIK_BASE_URL"; then
  fail 'MIKROTIK_BASE_URL must start with http:// or https://.'
fi

if ! is_ipv4_cidr "$GUEST_NETWORK_CIDR"; then
  fail 'GUEST_NETWORK_CIDR must be a valid IPv4 CIDR.'
fi

case "$HOTSPOT_CREDENTIAL_ENCRYPTION_KEY" in
  *[!0-9A-Fa-f]*)
    fail 'HOTSPOT_CREDENTIAL_ENCRYPTION_KEY may contain hex characters only.'
    ;;
esac

if [ "${#HOTSPOT_CREDENTIAL_ENCRYPTION_KEY}" -ne 64 ]; then
  fail 'HOTSPOT_CREDENTIAL_ENCRYPTION_KEY must contain exactly 64 hex characters.'
fi

if [ -n "${APP_ENV+x}" ]; then
  fail 'APP_ENV must not be set after loading the test env.'
fi

if [ -n "${POSTGRES_PASSWORD+x}" ]; then
  fail 'POSTGRES_PASSWORD must not be set after loading the test env.'
fi

printf '%s\n' \
  'OK: test env configuration is complete and structurally valid.' \
  'OK: no Docker containers started.' \
  'OK: no database connection opened.'
