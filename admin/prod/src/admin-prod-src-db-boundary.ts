import type { Pool } from "pg";

type BoundaryLogger = { warn(object: Record<string, unknown>, message: string): void; info(object: Record<string, unknown>, message: string): void };

export async function assertGuestDatabaseBoundary(pool: Pool, logger: BoundaryLogger): Promise<void> {
  const boundarySql = `
    SELECT current_database() AS database,current_user AS role,
      (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS elevated,
      EXISTS(SELECT 1 FROM pg_roles p WHERE p.oid<>r.oid AND pg_has_role(r.oid,p.oid,'MEMBER')
        AND (p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication OR p.rolbypassrls
          OR p.rolname IN ('pg_read_all_data','pg_write_all_data','pg_read_server_files',
            'pg_write_server_files','pg_execute_server_program'))) AS elevated_membership,
      ARRAY(SELECT d.datname::text FROM pg_database d WHERE d.datallowconn
        AND d.datname<>current_database() AND has_database_privilege(r.oid,d.oid,'CONNECT') ORDER BY d.datname) AS foreign_databases
    FROM pg_roles r WHERE r.rolname=current_user`;
  const check = async (startup: boolean) => {
    const result = await pool.query(boundarySql);
    const identity = result.rows[0];
    const foreign = identity?.foreign_databases ?? [];
    if (!identity || identity.database !== "guest_portal" || identity.role !== "guest_portal_admin_runtime" ||
        identity.elevated || identity.elevated_membership || foreign.length) {
      const message = foreign.length
        ? "Foreign CONNECT detected. DBA: check PUBLIC, direct grants and memberships; revoke unintended CONNECT before restart."
        : "Unsafe guest database identity";
      logger.warn({ event: "portal_boundary_violation", role: identity?.role,
        foreign_databases: foreign, startup }, message);
      if (startup) throw new Error(message + "; refusing startup: " + JSON.stringify(foreign));
      return;
    }
    if (startup) logger.info({ event: "guest_database_boundary_verified", ...identity },
      "Guest database login has no elevated or foreign-database access");
  };
  await check(true);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await check(false); }
    catch { logger.warn({ event: "portal_boundary_check_failed" }, "Database permission check failed"); }
    finally { busy = false; }
  }, 60000);
  timer.unref();

}
