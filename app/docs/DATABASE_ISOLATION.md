# PostgreSQL: creating additional databases safely (A+)

Both services read their own identity, elevated privileges and CONNECT on other databases that are open for connections, at startup and every 60 seconds afterwards. CONNECT through PUBLIC counts too, even if `pg_hba.conf` blocks the access. On a violation the start is refused; during operation a warning is logged without automatic intervention. Keep the HBA restrictions. The check does not inspect HBA rules.

Work as a DBA with CREATE DATABASE and suitable ownership rights, never as the portal role. Example from the project folder for the standard Compose instance with an existing separate role `example_owner`:

```sh
docker compose exec -T db psql -X -U postgres -d postgres -v dbname=exampledb -v owner=example_owner -f - < deploy/postgres/create-isolated.sql
```

For external clusters, run `psql` directly against the right cluster. Names: lowercase ASCII letters, digits and underscores, starting with a letter, at most 63 characters. The script creates the database closed, removes PUBLIC privileges, checks both runtime roles and only then opens it. If it fails after CREATE, the database may stay closed: check as a DBA, do not open it blindly. Explicitly grant CONNECT to any further application roles that need it.

Existing foreign database: identify the legitimate users first and give them CONNECT explicitly. As a DBA, for example run `REVOKE CONNECT ON DATABASE exampledb FROM PUBLIC;` and also check direct grants and inherited privileges. Make no blanket changes to databases that belong to others. Check from `guest_portal`: `SELECT rolname, has_database_privilege(oid,'exampledb','CONNECT') FROM pg_roles WHERE rolname IN ('guest_portal_app_runtime','guest_portal_admin_runtime');` Both results must be false. Then restart the stopped services.

Graylog: ingest both container logs as JSON and extract `event` as a field. Set up the search `event:(portal_boundary_violation OR portal_boundary_check_failed)` as an event definition (every minute, last two minutes, at least one hit, notification with throttling). For violations, `role`, `foreign_databases` and `startup` carry the context. For check failures, verify the database connection and the logs. Never log credentials; database names may be internal. The alert must be enabled separately in each Graylog instance.
