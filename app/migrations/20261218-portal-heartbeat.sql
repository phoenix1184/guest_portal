-- Portal heartbeat: the portal writes one row every few seconds, the admin's /readyz reads it.
-- Already contained in app/init_guest_portal.sql and deploy/postgres/initdb/runtime-grants.inc for new installations.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = '';

CREATE TABLE IF NOT EXISTS public.portal_heartbeat (
    id smallint PRIMARY KEY CHECK (id = 1),
    beat_at timestamp with time zone NOT NULL
);
GRANT SELECT,INSERT,UPDATE ON public.portal_heartbeat TO guest_portal_app_runtime;
GRANT SELECT ON public.portal_heartbeat TO guest_portal_admin_runtime;

COMMIT;
