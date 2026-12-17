#!/bin/sh
# Dedicated standalone cluster only. Runs once on an empty volume.
set -eu
: "${GUEST_PORTAL_DB_PASSWORD:?}" "${ADMIN_DB_PASSWORD:?}" "${POSTGRES_PASSWORD:?}" "${PGDATA:?}"
if [ "$GUEST_PORTAL_DB_PASSWORD" = "$ADMIN_DB_PASSWORD" ] || [ "$POSTGRES_PASSWORD" = "$ADMIN_DB_PASSWORD" ] || [ "$POSTGRES_PASSWORD" = "$GUEST_PORTAL_DB_PASSWORD" ]; then
  echo 'Use three distinct database passwords' >&2; exit 1
fi
schema=${GUEST_PORTAL_SCHEMA_FILE:-/guest-portal/init_guest_portal.sql}
test -r "$schema"
# First match wins, including for databases created in future.
{
  for role in guest_portal_app_runtime guest_portal_admin_runtime; do
    echo "local all,replication $role reject"
    echo "host guest_portal $role all scram-sha-256"
    echo "host all,replication $role all reject"
  done
  cat "$PGDATA/pg_hba.conf"
} > "$PGDATA/pg_hba.conf.portal"
chmod 600 "$PGDATA/pg_hba.conf.portal"
mv "$PGDATA/pg_hba.conf.portal" "$PGDATA/pg_hba.conf"
psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres <<'SQL'
\getenv app_pw GUEST_PORTAL_DB_PASSWORD
\getenv admin_pw ADMIN_DB_PASSWORD
SET password_encryption='scram-sha-256';
CREATE ROLE guest_portal_admin NOLOGIN;
CREATE ROLE guest_portal_app_runtime LOGIN PASSWORD :'app_pw';
CREATE ROLE guest_portal_admin_runtime LOGIN PASSWORD :'admin_pw';
CREATE DATABASE guest_portal OWNER guest_portal_admin;
REVOKE ALL ON DATABASE guest_portal FROM PUBLIC;
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;
\connect guest_portal
ALTER SCHEMA public OWNER TO guest_portal_admin;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL
psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d guest_portal -1 \
  -c 'SET ROLE guest_portal_admin' -f "$schema" \
  -f /docker-entrypoint-initdb.d/runtime-grants.inc \
  -c 'GRANT CONNECT ON DATABASE guest_portal TO guest_portal_app_runtime, guest_portal_admin_runtime'
