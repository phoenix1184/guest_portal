\set ON_ERROR_STOP on
-- Run in a fresh psql -X session, not inside a transaction.
SELECT :'dbname' ~ '^[a-z][a-z0-9_]{0,62}$' AND octet_length(:'dbname') <= 63
 AND :'owner' ~ '^[a-z][a-z0-9_]{0,62}$' AND octet_length(:'owner') <= 63
 AND EXISTS (SELECT FROM pg_roles WHERE rolname=:'owner' AND NOT rolsuper
   AND rolname NOT IN ('guest_portal_admin','guest_portal_app_runtime','guest_portal_admin_runtime')
   AND NOT pg_has_role('guest_portal_app_runtime',oid,'MEMBER')
   AND NOT pg_has_role('guest_portal_admin_runtime',oid,'MEMBER')) AS valid \gset
\if :valid
CREATE DATABASE :"dbname" OWNER :"owner" ALLOW_CONNECTIONS false;
BEGIN;
REVOKE ALL ON DATABASE :"dbname" FROM PUBLIC;
SELECT NOT (has_database_privilege('guest_portal_app_runtime', :'dbname','CONNECT') OR
            has_database_privilege('guest_portal_admin_runtime', :'dbname','CONNECT')) AS safe \gset
\if :safe
ALTER DATABASE :"dbname" ALLOW_CONNECTIONS true;
COMMIT;
\else
ROLLBACK;
SELECT 'Unsafe privileges; database left closed'::integer;
\endif
\else
SELECT 'Invalid database name or owner'::integer;
\endif
