#!/bin/sh

set -eu

if [ "$#" -ne 1 ]; then
  printf '%s\n' \
    'Usage: . ./scripts/load-test-env.sh /path/to/guest-portal.test.env' \
    >&2
  return 2 2>/dev/null || exit 2
fi

TEST_ENV_FILE=$1

if [ ! -f "$TEST_ENV_FILE" ]; then
  printf 'Fehler: Test-Env-Datei ist keine reguläre Datei: %s\n' \
    "$TEST_ENV_FILE" >&2
  return 1 2>/dev/null || exit 1
fi

if [ ! -r "$TEST_ENV_FILE" ]; then
  printf 'Fehler: Test-Env-Datei ist nicht lesbar: %s\n' \
    "$TEST_ENV_FILE" >&2
  return 1 2>/dev/null || exit 1
fi

if [ -n "${APP_ENV+x}" ]; then
  printf '%s\n' \
    'Fehler: APP_ENV darf vor dem Testlauf nicht gesetzt sein.' \
    'APP_ENV=test wird ausschließlich vom Test-Runner an kontrollierte Child-Prozesse übergeben.' \
    >&2
  return 1 2>/dev/null || exit 1
fi

if [ -n "${POSTGRES_PASSWORD+x}" ]; then
  printf '%s\n' \
    'Fehler: POSTGRES_PASSWORD darf vor dem Testlauf nicht gesetzt sein.' \
    'Im Testmodus ist ausschließlich ein read-only gemountetes Testsecret zulässig.' \
    >&2
  return 1 2>/dev/null || exit 1
fi

trim_horizontal_whitespace() {
  value=$1

  while :; do
    trimmed=${value#"${value%%[!	 ]*}"}
    if [ "$trimmed" = "$value" ]; then
      break
    fi
    value=$trimmed
  done

  while :; do
    trimmed=${value%"${value##*[!	 ]}"}
    if [ "$trimmed" = "$value" ]; then
      break
    fi
    value=$trimmed
  done

  printf '%s' "$value"
}

is_valid_name() {
  case "$1" in
    [A-Za-z_]*)
      case "$1" in
        *[!A-Za-z0-9_]*)
          return 1
          ;;
        *)
          return 0
          ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

has_seen_name() {
  grep -F -x -- "$1" "$SEEN_NAMES_FILE" >/dev/null 2>&1
}

cleanup_loader() {
  rm -f -- "$SEEN_NAMES_FILE"
}

SEEN_NAMES_FILE=$(mktemp "${TMPDIR:-/tmp}/guest-portal-test-env-names.XXXXXX")
trap cleanup_loader EXIT HUP INT TERM

line_number=0

while IFS= read -r raw_line || [ -n "$raw_line" ]; do
  line_number=$((line_number + 1))
  line=$(trim_horizontal_whitespace "$raw_line")

  case "$line" in
    ''|'#'*)
      continue
      ;;
  esac

  case "$line" in
    *=*)
      name=${line%%=*}
      value=${line#*=}
      name=$(trim_horizontal_whitespace "$name")
      ;;
    *)
      printf 'Fehler: Ungültige Zeile %s in Test-Env-Datei: NAME=WERT erwartet.\n' \
        "$line_number" >&2
      return 1 2>/dev/null || exit 1
      ;;
  esac

  if ! is_valid_name "$name"; then
    printf 'Fehler: Ungültiger Variablenname in Zeile %s: %s\n' \
      "$line_number" "$name" >&2
    return 1 2>/dev/null || exit 1
  fi

  if has_seen_name "$name"; then
    printf 'Fehler: Variable %s ist in der Test-Env-Datei mehrfach definiert (Zeile %s).\n' \
      "$name" "$line_number" >&2
    return 1 2>/dev/null || exit 1
  fi

  case "$name" in
    APP_ENV|POSTGRES_PASSWORD)
      printf 'Fehler: %s darf in der Test-Env-Datei nicht definiert sein (Zeile %s).\n' \
        "$name" "$line_number" >&2
      return 1 2>/dev/null || exit 1
      ;;
  esac

  case "$value" in
    \"*\")
      value=${value#\"}
      value=${value%\"}
      ;;
    \'*\')
      value=${value#\'}
      value=${value%\'}
      ;;
    *\"*|*\'*)
      printf 'Fehler: Nicht unterstützte oder ungeschlossene Anführungszeichen im Wert von %s (Zeile %s).\n' \
        "$name" "$line_number" >&2
      return 1 2>/dev/null || exit 1
      ;;
  esac

  printf '%s\n' "$name" >>"$SEEN_NAMES_FILE"
  export "$name=$value"
done <"$TEST_ENV_FILE"

export GUEST_PORTAL_TEST_ENV_FILE=$TEST_ENV_FILE
