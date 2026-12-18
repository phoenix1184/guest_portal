#!/usr/bin/env bash
# Guided first-time setup: creates .env with random secrets, asks for the site-specific values,
# builds the images locally and starts the stack.
#
#   bash deploy/setup.sh                              # portal + database
#   bash deploy/setup.sh --admin https://admin.example.com   # + admin UI (local login)
#   bash deploy/setup.sh --no-start                   # only prepare .env and build
#   bash deploy/setup.sh --external-db db.example:5432  # use an existing PostgreSQL (needs psql and a superuser login;
#                                                       add --revoke-public-connect on a shared server, see deploy/postgres/provision.sh)
#
# Re-running is safe: existing values are kept, only missing or placeholder values are asked again.
# Non-interactive: export the variables first, e.g. PUBLIC_BASE_URL=https://guest.example.org bash deploy/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

admin_origin=""; start=1; ext_db=""; PROVISION_ARGS=""
while [[ $# -gt 0 ]]; do
  case $1 in
    --admin) admin_origin=${2:?--admin needs the public https origin of the admin UI}; shift 2;;
    --no-start) start=0; shift;;
    --revoke-public-connect) PROVISION_ARGS=--revoke-public-connect; shift;;
    --external-db) ext_db=${2:?--external-db needs host[:port]}; shift 2;;
    -h|--help) sed -n '2,13p' "$0"; exit 0;;
    *) echo "Unknown option: $1" >&2; exit 2;;
  esac
done
[[ -z $admin_origin || $admin_origin =~ ^https://[^/[:space:]]+$ ]] || { echo "--admin needs an origin like https://admin.example.org (no path)" >&2; exit 2; }

for tool in docker openssl; do command -v "$tool" >/dev/null || { echo "Missing: $tool" >&2; exit 1; }; done
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required" >&2; exit 1; }

# --- .env helpers: values are read and replaced by key, comments of other lines stay ---
get() { sed -n "s/^$1=\([^#]*[^# ]\)\{0,1\}[[:space:]]*\(#.*\)\{0,1\}$/\1/p" .env | head -1; }
put() { # put KEY VALUE (replaces the first KEY= line, otherwise appends); values with spaces, # or $ are single-quoted
  local tmp v=$2
  [[ $v != *"'"* && $v != *$'\n'* ]] || { echo "Value for $1 must not contain quotes or line breaks" >&2; exit 1; }
  [[ $v =~ [[:space:]#\$] ]] && v="'$v'"
  tmp=$(mktemp .env.XXXXXX)
  K=$1 V=$v awk 'BEGIN{d=0;k=ENVIRON["K"];v=ENVIRON["V"]} index($0,k"=")==1 && !d {print k"="v; d=1; next} {print} END{if(!d) print k"="v}' .env >"$tmp"
  chmod 600 "$tmp"; mv "$tmp" .env
}
rand() { openssl rand -hex 32; }

created=0
if [[ ! -f .env ]]; then
  # A leftover database volume was bootstrapped with other passwords; a new .env would never match it.
  if [[ -z $ext_db ]] && docker volume ls -q | grep -qx 'guest-portal_db-data'; then
    echo "A database volume from an earlier installation exists (guest-portal_db-data)." >&2
    echo "Restore your old .env, or remove the volume only if its data is not needed: docker volume rm guest-portal_db-data" >&2
    exit 1
  fi
  cp .env.example .env; chmod 600 .env; created=1
  echo "Created .env from .env.example"
fi

if [[ -n $ext_db ]]; then
  put GUEST_PORTAL_DB_HOST "${ext_db%%:*}"
  [[ $ext_db != *:* ]] || put GUEST_PORTAL_DB_PORT "${ext_db##*:}"
  put COMPOSE_FILE compose.yaml:compose.external-db.yaml
  put POSTGRES_SUPERUSER_PASSWORD unused-with-external-db   # compose still interpolates the unused bundled service
fi

# --- random secrets: only filled when empty ---
for key in POSTGRES_SUPERUSER_PASSWORD GUEST_PORTAL_DB_PASSWORD ADMIN_DB_PASSWORD HOTSPOT_CREDENTIAL_ENCRYPTION_KEY; do
  [[ -n $(get "$key") ]] || { put "$key" "$(rand)"; echo "Generated $key"; }
done

# --- site-specific values: placeholder or empty means "ask" ---
is_placeholder() { [[ -z $1 || $1 == *example.com* || $1 == *example.org* || $1 == 192.0.2.* || $1 == *://192.0.2.* ]]; }
secret_keys=" SMTP_PASS MIKROTIK_PASSWORD "
missing=()
ask() { # ask KEY "question": an exported variable wins, then the prompt, otherwise the key is reported as missing
  local key=$1 cur reply needs=0
  cur=$(get "$key")
  if [[ -n ${!key:-} ]]; then put "$key" "${!key}"; return 0; fi
  is_placeholder "$cur" && needs=1
  [[ $created == 1 && ( $key == GUEST_WIFI_SSID || $key == GUEST_NETWORK_CIDR ) ]] && needs=1
  [[ $needs == 1 ]] || return 0
  if [[ -t 0 ]]; then
    if [[ $secret_keys == *" $key "* ]]; then read -r -s -p "$2: " reply; echo; else read -r -p "$2${cur:+ [$cur]}: " reply; fi
    reply=${reply:-$cur}
    if [[ -n $reply ]] && ! is_placeholder "$reply"; then put "$key" "$reply"; else missing+=("$key"); fi
  elif is_placeholder "$cur"; then
    missing+=("$key")
  fi
}
ask PUBLIC_BASE_URL "Public URL of the guest portal (https://...)"
[[ -n $(get VERIFY_PUBLIC_BASE_URL) && ! $(get VERIFY_PUBLIC_BASE_URL) == *example* ]] || put VERIFY_PUBLIC_BASE_URL "$(get PUBLIC_BASE_URL)"
ask GUEST_WIFI_SSID "Guest Wi-Fi name (SSID)"
ask GUEST_NETWORK_CIDR "IPv4 range of the guest network (CIDR)"
ask SMTP_HOST "SMTP server"
ask SMTP_USER "SMTP user"
ask SMTP_PASS "SMTP password"
[[ -n $(get SMTP_FROM) && ! $(get SMTP_FROM) == *example* ]] || put SMTP_FROM "$(get SMTP_USER)"
ask MIKROTIK_BASE_URL "MikroTik REST URL (https://router/rest)"
ask MIKROTIK_USERNAME "MikroTik API user"
ask MIKROTIK_PASSWORD "MikroTik API password"

if [[ -n $admin_origin ]]; then
  put ADMIN_AUTH_MODE local
  put ADMIN_PUBLIC_ORIGIN "$admin_origin"
  [[ -n $(get ADMIN_LOGIN_USER) ]] || put ADMIN_LOGIN_USER admin
  [[ -n $(get ADMIN_LOGIN_PASSWORD) ]] || { put ADMIN_LOGIN_PASSWORD "$(rand)"; echo "Generated ADMIN_LOGIN_PASSWORD (read it from .env)"; }
fi

if [[ ${#missing[@]} -gt 0 ]]; then
  echo
  echo "Still to fill in .env: ${missing[*]}"
  echo "Edit .env (or export the variables) and run this script again."
  exit 1
fi

# --- external database: roles, database, schema and grants (once) ---
if [[ -n $ext_db && $(get GUEST_PORTAL_DB_PROVISIONED) != 1 ]]; then
  export PGHOST=$(get GUEST_PORTAL_DB_HOST) PGPORT=$(get GUEST_PORTAL_DB_PORT) PGUSER=${PGUSER:-postgres}
  PGPORT=${PGPORT:-5432}
  if [[ -z ${PGPASSWORD:-} && -t 0 ]]; then read -r -s -p "PostgreSQL superuser password for $PGUSER@$PGHOST (empty = none): " PGPASSWORD; echo; export PGPASSWORD; fi
  bash deploy/postgres/provision.sh --env-file .env ${PROVISION_ARGS:-}
  put GUEST_PORTAL_DB_PROVISIONED 1
fi

# --- images: built locally and tagged "local" (see compose.yaml: GUEST_PORTAL_IMAGE / GUEST_PORTAL_ADMIN_IMAGE) ---
[[ -n $(get GUEST_PORTAL_IMAGE) ]] || put GUEST_PORTAL_IMAGE guest-portal:local
docker build -t "$(get GUEST_PORTAL_IMAGE)" app
profile=()
if [[ -n $admin_origin ]] || ! is_placeholder "$(get ADMIN_PUBLIC_ORIGIN)"; then
  [[ -n $(get GUEST_PORTAL_ADMIN_IMAGE) ]] || put GUEST_PORTAL_ADMIN_IMAGE guest-portal-admin:local
  docker build -t "$(get GUEST_PORTAL_ADMIN_IMAGE)" admin
  profile=(--profile admin)
fi
[[ $start == 1 ]] || { echo "Prepared. Start with: docker compose ${profile[*]:-} up -d"; exit 0; }

docker compose "${profile[@]}" up -d
echo "Waiting for the services to become healthy..."
for _ in $(seq 1 60); do
  total=$(docker compose "${profile[@]}" ps -q | wc -l)
  healthy=$(docker compose "${profile[@]}" ps --format '{{.Health}}' | grep -c '^healthy$' || true)
  [[ $total -gt 0 && $healthy -eq $total ]] && break
  sleep 3
done
docker compose "${profile[@]}" ps
echo
echo "The portal listens on 127.0.0.1:${GUEST_PORTAL_HTTP_PORT:-3000}${profile[*]:+, the admin UI on 127.0.0.1:${GUEST_PORTAL_ADMIN_HTTP_PORT:-3001}}."
echo "Point your TLS reverse proxy at these ports. Admin login user: $(get ADMIN_LOGIN_USER)"
