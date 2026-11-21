import type { Pool } from "pg";

type BoundaryLogger = { info(object: Record<string, unknown>, message: string): void };

export async function assertGuestDatabaseBoundary(pool: Pool, logger: BoundaryLogger): Promise<void> {
  const result = await pool.query(`
    SELECT current_database() AS database,current_user AS role,
      (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS elevated,
      EXISTS(SELECT 1 FROM pg_roles p WHERE p.oid<>r.oid AND pg_has_role(r.oid,p.oid,'MEMBER')
        AND (p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolreplication OR p.rolbypassrls
          OR p.rolname IN ('pg_read_all_data','pg_write_all_data','pg_read_server_files',
            'pg_write_server_files','pg_execute_server_program'))) AS elevated_membership,
      EXISTS(SELECT 1 FROM pg_database d WHERE d.datallowconn
        AND d.datname<>current_database() AND has_database_privilege(r.oid,d.oid,'CONNECT')) AS cross_database
    FROM pg_roles r WHERE r.rolname=current_user`);
  const identity = result.rows[0];
  if (!identity || identity.database !== "guest_portal" || identity.role !== "guest_portal_admin" ||
      identity.elevated || identity.elevated_membership || identity.cross_database) {
    throw new Error("Unsafe guest database identity; refusing startup");
  }
  logger.info({ event: "guest_database_boundary_verified", ...identity },
    "Guest database login has no elevated or foreign-database access");
}
