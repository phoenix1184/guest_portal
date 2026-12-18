export const PORTAL_HEARTBEAT_MAX_AGE_SECONDS = 60;

type Db = { query(text: string, values: unknown[]): Promise<{ rows: Array<{ fresh: boolean | null }> }> };

// "ok" when the portal wrote its heartbeat recently, "stale" when it did not, "unknown" when it cannot be read.
export async function portalReadiness(db: Db): Promise<"ok" | "stale" | "unknown"> {
  try {
    const result = await db.query(
      "SELECT beat_at > clock_timestamp() - make_interval(secs => $1::int) AS fresh FROM public.portal_heartbeat WHERE id = 1",
      [PORTAL_HEARTBEAT_MAX_AGE_SECONDS]
    );
    const row = result.rows[0];
    if (!row) return "unknown";
    return row.fresh === true ? "ok" : "stale";
  } catch { return "unknown"; }
}
