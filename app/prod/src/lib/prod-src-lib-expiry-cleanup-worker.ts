import { pool } from "../db/prod-src-db-index.js";
import { errorCategory } from "./prod-src-lib-http-errors.js";
import { loadExpiredRegistrations, purgeExpiredArtifacts, queueExpiredRegistration } from "./prod-src-lib-expiry-cleanup.js";

/**
 * Expiry cleanup inside the running server (replaces the former host cron job that started a
 * separate Node process every minute via `docker exec`).
 *
 * Every tick: find expired guests, queue them for the verified router and database cleanup
 * (carried out by the guest access worker), then delete expired helper records (QR tokens,
 * pairing sessions, OTPs, SMS challenges and budgets). The session advisory lock (48117,1) is the
 * same as the former cron script used, so two runs never overlap.
 */
type Logger = {
  info(data: Record<string, unknown>, message: string): void;
  error(data: Record<string, unknown>, message: string): void;
  warn?(data: Record<string, unknown>, message: string): void;
};
export const EXPIRY_CLEANUP_LOCK = [48117, 1] as const;

export async function runExpiryCleanupOnce(logger: Logger): Promise<{ ran: boolean; queued: number }> {
  let phase = "database_connect";
  const guard = await pool.connect();
  let locked = false;
  try {
    phase = "lock";
    locked = (await guard.query("SELECT pg_try_advisory_lock($1,$2) AS locked", [...EXPIRY_CLEANUP_LOCK])).rows[0].locked;
    if (!locked) return { ran: false, queued: 0 };
    phase = "load_expired_registrations";
    const candidates = await loadExpiredRegistrations();
    let queued = 0;
    phase = "queue_expired_guests";
    for (const candidate of candidates) {
      try {
        if (await queueExpiredRegistration(candidate.id)) queued++;
      } catch {
        logger.error({ event: "guest_cleanup_queue_failed", registrationId: candidate.id },
          "Expired guest could not be queued; guest data retained");
      }
    }
    if (queued) logger.info({ event: "guest_cleanup_queued", registrations: queued },
      "Expired guests queued for verified router and database cleanup");
    phase = "purge_expired_artifacts";
    const artifacts = await purgeExpiredArtifacts();
    if (artifacts.qrTokens || artifacts.pairingSessions || artifacts.otps || artifacts.smsChallenges || artifacts.smsBudgets) {
      logger.info({ event: "guest_cleanup_artifacts_deleted", ...artifacts }, "Expired records deleted");
    }
    return { ran: true, queued };
  } catch (error) {
    logger.error({ event: "guest_cleanup_failed", phase, reason: errorCategory(error) }, "Cleanup failed; guest data retained");
    return { ran: false, queued: 0 };
  } finally {
    if (locked) await guard.query("SELECT pg_advisory_unlock($1,$2)", [...EXPIRY_CLEANUP_LOCK]).catch(() => undefined);
    guard.release();
  }
}

export async function startExpiryCleanupWorker(logger: Logger, options: { intervalMs?: number; firstRunMs?: number } = {}):
  Promise<() => Promise<void>> {
  // Tests call runExpiryCleanupOnce directly; the periodic worker never runs in APP_ENV=test.
  if (process.env.APP_ENV?.trim() === "test") return async () => {};
  const intervalMs = options.intervalMs ?? 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 10_000 || intervalMs > 3_600_000) {
    throw new Error("Invalid expiry cleanup interval.");
  }
  let stopped = false;
  let active: Promise<unknown> | undefined;
  const tick = () => {
    if (stopped || active) return;
    active = runExpiryCleanupOnce(logger)
      .catch(() => logger.error({ event: "guest_cleanup_unavailable" }, "Expiry cleanup unavailable"))
      .finally(() => { active = undefined; });
  };
  const first = setTimeout(tick, options.firstRunMs ?? 15_000); first.unref();
  const timer = setInterval(tick, intervalMs); timer.unref();
  return async () => { stopped = true; clearTimeout(first); clearInterval(timer); await active; };
}
