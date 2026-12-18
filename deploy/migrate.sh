#!/usr/bin/env bash
# Apply new schema migrations from app/migrations/ (file-name order, each exactly once).
# Run after every update:  git pull && docker compose build && bash deploy/migrate.sh && docker compose up -d
# Applied files are recorded in guest_portal_admin.schema_migrations. On the first run every file that
# exists at that moment counts as already applied: since 5.9 they are part of app/init_guest_portal.sql,
# so a fresh install needs none. Installations older than 5.9 must apply the older files by hand first.
set -euo pipefail
cd "$(dirname "$0")/.."
# shortcut: MIGRATE_PSQL is the test hook for a psql that is not the compose "db" service.
read -r -a psql_cmd <<<"${MIGRATE_PSQL:-docker compose exec -T db psql}"
run() { "${psql_cmd[@]}" -X -q -At -v ON_ERROR_STOP=1 -U postgres -d guest_portal "$@"; }

run -c "SET client_min_messages=warning" -c "SET ROLE guest_portal_admin" -c "CREATE TABLE IF NOT EXISTS guest_portal_admin.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())" >/dev/null
files=(app/migrations/*.sql)
if [[ $(run -c "SELECT count(*) FROM guest_portal_admin.schema_migrations") == 0 ]]; then
  for f in "${files[@]}"; do
    n=$(basename "$f"); [[ $n =~ ^[0-9A-Za-z._-]+\.sql$ ]] || { echo "Unsafe file name: $n" >&2; exit 1; }
    run -c "SET ROLE guest_portal_admin" -c "INSERT INTO guest_portal_admin.schema_migrations(name) VALUES ('$n') ON CONFLICT DO NOTHING" >/dev/null
  done
  echo "Baseline recorded: ${#files[@]} existing migration(s) count as applied."
fi
applied=0
for f in "${files[@]}"; do
  n=$(basename "$f"); [[ $n =~ ^[0-9A-Za-z._-]+\.sql$ ]] || { echo "Unsafe file name: $n" >&2; exit 1; }
  [[ $(run -c "SELECT count(*) FROM guest_portal_admin.schema_migrations WHERE name='$n'") == 1 ]] && continue
  echo "Applying $n"
  "${psql_cmd[@]}" -X -q -v ON_ERROR_STOP=1 -U postgres -d guest_portal -1 \
    -c "SET ROLE guest_portal_admin" -f - -c "INSERT INTO guest_portal_admin.schema_migrations(name) VALUES ('$n')" <"$f"
  applied=$((applied+1))
done
echo "Done. Newly applied: $applied"
