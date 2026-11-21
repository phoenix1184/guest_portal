#!/bin/sh
# Initialises the Guest Portal database on the FIRST start of the official postgres image
# (only runs when the data directory is empty).
#
# The application refuses to start unless it connects as role "guest_portal_admin" to
# database "guest_portal" with no elevated privileges and no CONNECT right on any other
# database. This script sets up exactly that.
set -eu

: "${GUEST_PORTAL_DB_PASSWORD:?GUEST_PORTAL_DB_PASSWORD must be set}"
SCHEMA_FILE="${GUEST_PORTAL_SCHEMA_FILE:-/guest-portal/init_guest_portal.sql}"
test -r "$SCHEMA_FILE" || { echo "Schema file not readable: $SCHEMA_FILE" >&2; exit 1; }

echo "guest-portal: creating role and database"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
     -v app_password="$GUEST_PORTAL_DB_PASSWORD" <<'SQL'
CREATE ROLE guest_portal_admin LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE guest_portal OWNER guest_portal_admin;
REVOKE ALL ON DATABASE guest_portal FROM PUBLIC;
-- the application role must not be able to connect to any other database
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname guest_portal <<'SQL'
ALTER SCHEMA public OWNER TO guest_portal_admin;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL

echo "guest-portal: loading schema as guest_portal_admin"
psql -v ON_ERROR_STOP=1 --username guest_portal_admin --dbname guest_portal -f "$SCHEMA_FILE"

echo "guest-portal: database ready"
