-- Wake the portal's queue workers on new or changed work instead of polling every 5 seconds.
--
-- Row triggers on the queue tables send NOTIFY guest_portal_work; the portal listens and runs its
-- workers at once. Without notifications it still checks every 30 s (5 s while there is work).
-- Already contained in app/init_guest_portal.sql for new installations.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = '';

CREATE OR REPLACE FUNCTION guest_portal_admin.notify_guest_portal_work() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  -- Wakes the portal's queue workers (LISTEN guest_portal_work). Identical notifications in one
  -- transaction are merged by PostgreSQL; the payload is only the table name.
  PERFORM pg_notify('guest_portal_work', TG_TABLE_NAME);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.admin_audit_log;
DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.guest_access_extensions;
DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.guest_access_operations;
DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.guest_access_reactivations;
DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.router_cleanup_jobs;
DROP TRIGGER IF EXISTS guest_portal_work_notify ON public.router_reconciliation_jobs;
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.admin_audit_log FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_extensions FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_operations FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.guest_access_reactivations FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.router_cleanup_jobs FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();
CREATE TRIGGER guest_portal_work_notify AFTER INSERT OR UPDATE ON public.router_reconciliation_jobs FOR EACH ROW EXECUTE FUNCTION guest_portal_admin.notify_guest_portal_work();

REVOKE EXECUTE ON FUNCTION guest_portal_admin.notify_guest_portal_work() FROM PUBLIC;
COMMIT;
