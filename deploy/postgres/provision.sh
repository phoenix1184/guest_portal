#!/usr/bin/env bash
# Provision the guest portal database on an EXISTING PostgreSQL server (tested with PostgreSQL 16, 17 and 19;
# built-in Compose database: see deploy/postgres/initdb). Creates roles, database, schema and grants.
#
#   PGHOST=db.example PGPORT=5432 PGUSER=postgres PGPASSWORD=... bash deploy/postgres/provision.sh [--env-file .env] [--revoke-public-connect]
#
# Passwords: GUEST_PORTAL_DB_PASSWORD and ADMIN_DB_PASSWORD from the environment or --env-file
# (allowed characters A-Z a-z 0-9 . _ ~ -, at least 20 of them; deploy/setup.sh generates such values).
# Needs: a PostgreSQL superuser login, the contrib module pgcrypto on the server, and psql on this host
# (or PSQL="docker exec -i <container> psql" to use another client).
# The portal refuses to start when its role can CONNECT to any other database (also via PUBLIC). On a
# shared server the script therefore stops and lists such databases; --revoke-public-connect removes
# PUBLIC's CONNECT there (other applications' roles that are not owner or explicitly granted lose access).
set -euo pipefail
cd "$(dirname "$0")/../.."
envfile=""; revoke=0
while [[ $# -gt 0 ]]; do
  case $1 in
    --env-file) envfile=${2:?}; shift 2;;
    --revoke-public-connect) revoke=1; shift;;
    -h|--help) sed -n '2,13p' "$0"; exit 0;;
    *) echo "Unknown option: $1" >&2; exit 2;;
  esac
done
if [[ -n $envfile ]]; then
  for k in GUEST_PORTAL_DB_PASSWORD ADMIN_DB_PASSWORD; do
    [[ -n ${!k:-} ]] || export "$k=$(sed -n "s/^$k=//p" "$envfile" | head -1 | sed "s/^'\(.*\)'\$/\1/")"
  done
fi
app_pw=${GUEST_PORTAL_DB_PASSWORD:-}; admin_pw=${ADMIN_DB_PASSWORD:-}
for pw in "$app_pw" "$admin_pw"; do
  [[ $pw =~ ^[A-Za-z0-9._~-]{20,}$ ]] || { echo "GUEST_PORTAL_DB_PASSWORD and ADMIN_DB_PASSWORD must be set: >= 20 characters of A-Z a-z 0-9 . _ ~ -" >&2; exit 1; }
done
[[ $app_pw != "$admin_pw" ]] || { echo "Use two distinct passwords" >&2; exit 1; }
[[ -z ${PGPASSWORD:-} || $PGPASSWORD != "$app_pw" && $PGPASSWORD != "$admin_pw" ]] || { echo "Superuser and portal passwords must differ" >&2; exit 1; }

read -r -a psql_cmd <<<"${PSQL:-psql}"
command -v "${psql_cmd[0]}" >/dev/null || { echo "psql not found. Install a PostgreSQL client or set PSQL=\"docker exec -i <container> psql\"" >&2; exit 1; }
q() { "${psql_cmd[@]}" -X -q -At -v ON_ERROR_STOP=1 -d postgres "$@"; }

[[ $(q -c "SELECT rolsuper FROM pg_roles WHERE rolname=current_user") == t ]] || { echo "Connect as a PostgreSQL superuser (PGUSER)" >&2; exit 1; }
[[ $(q -c "SELECT count(*) FROM pg_roles WHERE rolname IN ('guest_portal_admin','guest_portal_app_runtime','guest_portal_admin_runtime')")$(q -c "SELECT count(*) FROM pg_database WHERE datname='guest_portal'") == 00 ]] \
  || { echo "Roles or database guest_portal already exist; nothing changed. Remove them first if this is a failed attempt." >&2; exit 1; }
q -c "SELECT 1 FROM pg_available_extensions WHERE name='pgcrypto'" | grep -q 1 || { echo "Server lacks the pgcrypto extension (contrib package)" >&2; exit 1; }

others=$(q -c "SELECT string_agg(quote_ident(datname), ' ') FROM pg_database WHERE datallowconn AND datname<>'guest_portal' AND (datacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(datacl) a WHERE a.grantee=0 AND a.privilege_type='CONNECT'))")
if [[ -n $others ]]; then
  if [[ $revoke == 0 ]]; then
    echo "PUBLIC may CONNECT to these other databases: $others" >&2
    echo "The portal would refuse to start. Use a dedicated PostgreSQL server, or review these databases and re-run with --revoke-public-connect." >&2
    exit 1
  fi
  for d in $others; do q -c "REVOKE CONNECT ON DATABASE $d FROM PUBLIC"; echo "Revoked PUBLIC CONNECT on $d"; done
fi

# A failed run leaves nothing behind.
cleanup() { q -c "DROP DATABASE IF EXISTS guest_portal" -c "DROP ROLE IF EXISTS guest_portal_app_runtime, guest_portal_admin_runtime, guest_portal_admin" >/dev/null 2>&1 || true; echo "Provisioning failed; partial objects removed." >&2; }
trap cleanup ERR
# Passwords go through stdin (not argv): \set quotes them safely, the charset is validated above.
{
  printf '\\set app_pw %s\n\\set admin_pw %s\n' "'$app_pw'" "'$admin_pw'"
  cat <<'SQL'
SET password_encryption='scram-sha-256';
CREATE ROLE guest_portal_admin NOLOGIN;
CREATE ROLE guest_portal_app_runtime LOGIN PASSWORD :'app_pw';
CREATE ROLE guest_portal_admin_runtime LOGIN PASSWORD :'admin_pw';
SQL
} | "${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 -d postgres >/dev/null
"${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 -d postgres >/dev/null <<'SQL'
CREATE DATABASE guest_portal OWNER guest_portal_admin;
REVOKE ALL ON DATABASE guest_portal FROM PUBLIC;
SQL
"${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 -d guest_portal >/dev/null <<'SQL'
ALTER SCHEMA public OWNER TO guest_portal_admin;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL
{
  echo "SET ROLE guest_portal_admin;"; cat app/init_guest_portal.sql deploy/postgres/initdb/runtime-grants.inc
  echo "RESET ROLE; GRANT CONNECT ON DATABASE guest_portal TO guest_portal_app_runtime, guest_portal_admin_runtime;"
} | "${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 -d guest_portal -1 -f - >/dev/null
trap - ERR
echo "Database guest_portal is ready (2 login roles, schema, grants)."
cat <<'TXT'

Add to pg_hba.conf ABOVE broader rules (adjust the address to the Docker host / container network), then reload:
  host  guest_portal  guest_portal_app_runtime    <client-cidr>  scram-sha-256
  host  guest_portal  guest_portal_admin_runtime  <client-cidr>  scram-sha-256
  host  all,replication  guest_portal_app_runtime,guest_portal_admin_runtime  all  reject
TXT
