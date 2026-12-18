#!/usr/bin/env bash
# Apply new schema migrations from app/migrations/ (file-name order, each exactly once).
# Run after every update:  git pull && docker compose build && bash deploy/migrate.sh && docker compose up -d
# Applied files are recorded in guest_portal_admin.schema_migrations, which app/init_guest_portal.sql
# creates and fills with the migrations it already contains. A database without that table is an older
# installation: the script stops instead of guessing, so no new migration is skipped by mistake.
set -euo pipefail
cd "$(dirname "$0")/.."
# shortcut: MIGRATE_PSQL is the test hook for a psql that is not the compose "db" service.
read -r -a psql_cmd <<<"${MIGRATE_PSQL:-docker compose exec -T db psql}"
run() { "${psql_cmd[@]}" -X -q -At -v ON_ERROR_STOP=1 -U postgres -d guest_portal "$@"; }

files=(app/migrations/*.sql)
if [[ $(run -c "SELECT to_regclass('guest_portal_admin.schema_migrations') IS NOT NULL") != t ]]; then
  cat >&2 <<'MSG'
guest_portal_admin.schema_migrations is missing: this database was not created by a current init_guest_portal.sql.
Check which files in app/migrations/ it already contains, then create the table and record exactly those names:
  CREATE TABLE guest_portal_admin.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO guest_portal_admin.schema_migrations(name) VALUES ('<file>.sql'), ...;
(run as role guest_portal_admin). Then run this script again.
MSG
  exit 1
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
