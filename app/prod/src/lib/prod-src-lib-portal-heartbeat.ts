import { pool } from "../db/prod-src-db-index.js";

export const HEARTBEAT_INTERVAL_MS = 15_000;

type Db = { query(text: string): Promise<unknown> };
type Logger = { warn(fields: Record<string, unknown>, message: string): void };

export async function beatOnce(db: Db = pool): Promise<void> {
  await db.query(
    "INSERT INTO public.portal_heartbeat (id, beat_at) VALUES (1, clock_timestamp()) " +
    "ON CONFLICT (id) DO UPDATE SET beat_at = EXCLUDED.beat_at"
  );
}

// The admin's /readyz reads this row to see that the portal is alive. A failing write only logs (once per outage).
export function startPortalHeartbeat(logger: Logger, db: Db = pool, intervalMs: number = HEARTBEAT_INTERVAL_MS): () => void {
  let failing = false;
  const tick = async () => {
    try { await beatOnce(db); failing = false; }
    catch (error) {
      if (!failing) {
        const code = error && typeof error === "object" ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
        logger.warn({ event: "guest_portal_heartbeat_failed", errorCode: typeof code === "string" ? code : "unknown" },
          "Portal heartbeat could not be written");
      }
      failing = true;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
