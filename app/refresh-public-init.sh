#!/bin/sh
set -eu
: "${SOURCE_DATABASE_URL:?Set SOURCE_DATABASE_URL to the schema export connection}"
app=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
work=$(mktemp -d /tmp/guest-init.XXXXXXXX)
next=
cleanup() {
  pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf -- "$work"
  if [ -n "$next" ]; then rm -f -- "$next"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
next=$(mktemp "$app/.init_guest_portal.XXXXXXXX")
pg_dump --schema-only --no-owner --no-privileges --no-publications --no-subscriptions --dbname="$SOURCE_DATABASE_URL" >"$work/schema.sql"
{
  printf '%s\n' '\set ON_ERROR_STOP on' '-- Apply with psql -1: the caller owns the transaction, so a failing statement leaves nothing behind.'
  cat "$work/schema.sql"
  cat <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA guest_portal_admin FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA guest_portal_admin FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.guard_router_cleanup_job_transition() FROM PUBLIC;
SQL
} >"$next"
initdb -D "$work/data" -U init_test_supervisor --auth=trust >/dev/null
pg_ctl -D "$work/data" -l "$work/postgres.log" -o "-c listen_addresses= -c unix_socket_directories=$work" -w start >/dev/null
psql -X -h "$work" -p 5432 -U init_test_supervisor -d postgres -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE init_test_owner LOGIN;
CREATE ROLE init_test_outsider LOGIN;
CREATE DATABASE init_verify OWNER init_test_owner;
SQL
psql -X -h "$work" -p 5432 -U init_test_owner -d init_verify -v ON_ERROR_STOP=1 -1 -f "$next"
psql -X -h "$work" -p 5432 -U init_test_owner -d init_verify -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
  IF to_regclass('public.router_cleanup_jobs_one_open_per_target') IS NULL
    OR has_schema_privilege('init_test_outsider', 'public', 'USAGE')
    OR has_schema_privilege('init_test_outsider', 'guest_portal_admin', 'USAGE')
    OR has_function_privilege('init_test_outsider', 'guest_portal_admin.issue_qr_access_token(text,integer)', 'EXECUTE')
    OR has_function_privilege('init_test_outsider', 'guest_portal_admin.issue_qr_access_token(text,integer,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Init schema or permissions check failed';
  END IF;
END $$;
BEGIN;
SELECT token_id FROM guest_portal_admin.issue_qr_access_token('day', 5);
SELECT token_id FROM guest_portal_admin.issue_qr_access_token('holiday', 5, 'Test');
ROLLBACK;
SQL
chmod 0644 "$next"
mv -f -- "$next" "$app/init_guest_portal.sql"
