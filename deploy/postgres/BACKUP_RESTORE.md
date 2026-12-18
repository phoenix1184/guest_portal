# Backup and restore (dedicated Compose cluster)

Roles, grants and `pg_hba.conf` are created by the bootstrap on an empty volume (`deploy/postgres/initdb/`). A restore therefore loads **data only** into a freshly bootstrapped instance. This keeps the runtime roles, their column-level grants and the connection policy exactly as the release defines them.

## Back up

```bash
docker compose exec -T db pg_dump -U postgres -Fc guest_portal > guest-portal-$(date +%F).dump
```

- Run it regularly (cron or a systemd timer) and copy the file off the host.
- The dump contains guest data (e-mail addresses, phone numbers, MAC addresses) and encrypted hotspot credentials. Protect it like the database itself.
- `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY` and the HMAC secrets (for example `SMS_OTP_HMAC_SECRET`) from `.env` are **not** in the dump. Back them up separately; without the encryption key the stored hotspot credentials cannot be read.
- Stopping the services is not required; `pg_dump` takes a consistent snapshot.

## Restore

1. Use the **same release** (same `app/init_guest_portal.sql`) as the one that produced the dump. If the dump is older, bootstrap with the matching release first and upgrade afterwards with the migrations in `app/migrations/`.
2. Start from an empty database volume (new host, or `docker compose down -v` after you copied the old data away). Never do this on a volume that still holds data you need.
3. Bootstrap only the database: `docker compose up -d db`, wait until it is healthy.
4. Load the data:

   ```bash
   docker compose exec -T db pg_restore -U postgres -d guest_portal \
     --data-only --disable-triggers --exit-on-error < guest-portal-YYYY-MM-DD.dump
   ```

   `--disable-triggers` stops the work-queue notify triggers from firing during the load. Sequences are restored with the data, so new rows continue after the highest existing ID.
5. Start the services: `docker compose up -d` (add `--profile admin` if you run the admin UI).

## Check

```bash
docker compose exec -T db psql -U postgres -d guest_portal -At -c \
  "SELECT (SELECT count(*) FROM public.registrations), (SELECT count(*) FROM public.registration_devices), (SELECT count(*) FROM public.admin_audit_log)"
docker compose exec -T db psql -U postgres -d guest_portal -At -c \
  "SELECT has_table_privilege('guest_portal_admin_runtime','public.admin_audit_log','DELETE')"   # must print f
curl -fsS http://127.0.0.1:3000/healthz
```

Compare the three counts with the source database (run the same query there before the dump). Then request a test registration and open the admin history.

## If something goes wrong

- `pg_restore` stops at the first error (`--exit-on-error`). Drop the volume, bootstrap again and repeat; do not patch a half-loaded database.
- Roles or grants missing: the bootstrap did not run. It only runs on an empty volume (see `deploy/postgres/initdb/10-guest-portal.sh`).
- Tested on PostgreSQL 19: a dump of a bootstrapped instance with sample registrations, devices and audit rows restored into a second bootstrapped instance with identical row counts, identical sequence values and unchanged grants.
