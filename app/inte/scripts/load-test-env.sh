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
  printf 'Error: test env file is not a regular file: %s\n' \
    "$TEST_ENV_FILE" >&2
  return 1 2>/dev/null || exit 1
fi

if [ ! -r "$TEST_ENV_FILE" ]; then
  printf 'Error: test env file is not readable: %s\n' \
    "$TEST_ENV_FILE" >&2
  return 1 2>/dev/null || exit 1
fi

if [ -n "${APP_ENV+x}" ]; then
  printf '%s\n' \
    'Error: APP_ENV must not be set before the test run.' \
    'APP_ENV=test is passed only by the test runner to controlled child processes.' \
    >&2
  return 1 2>/dev/null || exit 1
fi

if [ -n "${POSTGRES_PASSWORD+x}" ]; then
  printf '%s\n' \
    'Error: POSTGRES_PASSWORD must not be set before the test run.' \
    'In test mode only a read-only mounted test secret is allowed.' \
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
      printf 'Error: Invalid line %s in test env file: NAME=VALUE expected.\n' \
        "$line_number" >&2
      return 1 2>/dev/null || exit 1
      ;;
  esac

  if ! is_valid_name "$name"; then
    printf 'Error: Invalid variable name in line %s: %s\n' \
      "$line_number" "$name" >&2
    return 1 2>/dev/null || exit 1
  fi

  if has_seen_name "$name"; then
    printf 'Error: Variable %s is defined more than once in the test env file (line %s).\n' \
      "$name" "$line_number" >&2
    return 1 2>/dev/null || exit 1
  fi

  case "$name" in
    APP_ENV|POSTGRES_PASSWORD)
      printf 'Error: %s must not be defined in the test env file (line %s).\n' \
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
      printf 'Error: Unsupported or unclosed quotes in the value of %s (line %s).\n' \
        "$name" "$line_number" >&2
      return 1 2>/dev/null || exit 1
      ;;
  esac

  printf '%s\n' "$name" >>"$SEEN_NAMES_FILE"
  export "$name=$value"
done <"$TEST_ENV_FILE"

export GUEST_PORTAL_TEST_ENV_FILE=$TEST_ENV_FILE
