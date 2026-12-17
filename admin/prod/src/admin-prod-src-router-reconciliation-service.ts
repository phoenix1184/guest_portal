import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { GuestRevocationTransport } from "./admin-prod-src-guest-revocation.js";
import { compareRouterState, type StoredRouterReference } from "./admin-prod-src-router-reconciliation.js";
import { loadRouterReferenceInventory, type RouterReferenceInventory, type RouterReferenceObservation } from "./admin-prod-src-router-reference-inventory.js";

import { compareRouterExpiry } from "./admin-prod-src-router-expiry-comparison.js";
type Report = ReturnType<typeof compareRouterState> & {
  expiryComparisons?: { reference: StoredRouterReference;
    comparison: ReturnType<typeof compareRouterExpiry> }[];
};
type SuccessState = "aligned" | "differences" | "in_progress" | "needs_review";
type FailureReason = "not_checked" | "database_unavailable" | "database_inventory_invalid" |
  "router_unavailable" | "router_snapshot_invalid" | "database_changed_during_check" | "comparison_failed" | "stale_result";
export type RouterReconciliationStatus = {
  state: SuccessState | "unknown" | "stale";
  reason: FailureReason | null;
  checkedAt: number | null;
  lastSuccessfulAt: number | null;
  checking: boolean;
  report: Report | null;
  observations: RouterReferenceObservation[] | null;
};

const referenceKey = (ref: StoredRouterReference): string => JSON.stringify([
  ref.registrationId, ref.deviceId, ref.username, ref.userId, ref.expectedPresence ?? "present"
]);
const hardIssues = new Set(["invalid_database_reference", "conflicting_database_reference",
  "stored_id_reassigned", "duplicate_router_username", "protected_router_user"]);

function fingerprint(inventory: RouterReferenceInventory): string {
  const values = inventory.observations.map(item => JSON.stringify([
    referenceKey(item.reference), item.source, item.operationStatus, item.inProgress, item.requiresReview,
    item.guest?.databaseEndsAt ?? null
  ])).sort();
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function classify(report: Report, inventory: RouterReferenceInventory): SuccessState {
  const contexts = new Map<string, { inProgress: boolean; requiresReview: boolean }>();
  for (const item of inventory.observations) {
    const key = referenceKey(item.reference);
    const old = contexts.get(key);
    const unresolved = item.operationStatus !== null && !item.inProgress &&
      !["succeeded", "cancelled"].includes(item.operationStatus);
    contexts.set(key, { inProgress: !!old?.inProgress || item.inProgress,
      requiresReview: !!old?.requiresReview || item.requiresReview || unresolved });
  }
  let inProgress = false;
  let needsReview = false;
  let differences = report.orphans.length > 0 ||
    (report.expiryComparisons ?? []).some(item => item.comparison.state !== "matched");
  for (const row of report.rows) {
    const context = contexts.get(referenceKey(row.reference));
    inProgress ||= !!context?.inProgress;
    needsReview ||= !!context?.requiresReview;
    if (row.issues.length && (!context?.inProgress || context.requiresReview ||
        row.issues.some(issue => hardIssues.has(issue)))) differences = true;
  }
  return needsReview ? "needs_review" : differences ? "differences" : inProgress ? "in_progress" : "aligned";
}

// Read ports must have bounded transport/query timeouts when wired to the live service.
// Creating this service performs no IO. Cached reports never authorize cleanup.
export function createRouterReconciliationService(options: {
  database: Pick<PoolClient, "query">;
  router: Pick<GuestRevocationTransport, "snapshot">;
  intervalMs?: number;
  now?: () => number;
  onFailure?: (error: unknown, phase: "database" | "router" | "comparison") => void;
}) {
  const intervalMs = options.intervalMs ?? 60 * 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 24 * 60 * 60_000) {
    throw new Error("ROUTER_RECONCILIATION_INTERVAL_INVALID");
  }
  const now = options.now ?? Date.now;
  let lastSuccess: { at: number; state: SuccessState; report: Report; observations: RouterReferenceObservation[] } | null = null;
  let checkedAt: number | null = null;
  let failure: FailureReason | null = "not_checked";
  let inFlight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | undefined;

  function getStatus(): RouterReconciliationStatus {
    const stale = lastSuccess !== null && now() - lastSuccess.at > intervalMs + 60_000;
    const state = failure !== null ? "unknown" : stale ? "stale" : lastSuccess?.state ?? "unknown";
    const usable = state !== "unknown" && state !== "stale";
    return structuredClone({ state, reason: failure ?? (stale ? "stale_result" : null), checkedAt,
      lastSuccessfulAt: lastSuccess?.at ?? null, checking: inFlight !== null,
      report: usable ? lastSuccess?.report ?? null : null,
      observations: usable ? lastSuccess?.observations ?? null : null });
  }

  async function run(): Promise<void> {
    let phase: "database" | "router" | "comparison" = "database";
    try {
      const before = await loadRouterReferenceInventory(options.database);
      phase = "router";
      const snapshot = await options.router.snapshot();
      phase = "database";
      const after = await loadRouterReferenceInventory(options.database);
      if (fingerprint(before) !== fingerprint(after)) {
        failure = "database_changed_during_check";
        return;
      }
      phase = "comparison";
      const report: Report = compareRouterState(after.references, snapshot);
      const ends = new Map<string, Set<string | null>>();
      for (const item of after.observations) {
        if (!item.guest || !Object.prototype.hasOwnProperty.call(item.guest, 'databaseEndsAt')) continue;
        const key = referenceKey(item.reference);
        const values = ends.get(key) ?? new Set<string | null>();
        values.add(item.guest.databaseEndsAt ?? null);
        ends.set(key, values);
      }
      const expiryComparisons: NonNullable<Report['expiryComparisons']> = [];
      for (const row of report.rows) {
        const values = ends.get(referenceKey(row.reference));
        if (row.reference.expectedPresence === 'absent' || !values) continue;
        const current = snapshot.users.filter(entry => entry.username === row.reference.username);
        if (current.length !== 1 || current[0].id !== row.reference.userId || row.issues.length > 0) continue;
        const databaseEnd = values.size === 1 ? [...values][0] : null;
        expiryComparisons.push({ reference: { ...row.reference }, comparison: compareRouterExpiry(databaseEnd, current[0].expiry ?? { state: 'missing', expiresAt: null }) });
      }
      if (expiryComparisons.length) report.expiryComparisons = expiryComparisons;
      if (expiryComparisons.some(item => item.comparison.state !== 'matched')) report.state = 'differences';
      lastSuccess = { at: now(), state: classify(report, after), report, observations: after.observations };
      failure = null;
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      failure = code === "ROUTER_REFERENCE_INVENTORY_INVALID" || code === "DATABASE_REFERENCES_INVALID"
        ? "database_inventory_invalid" : code === "ROUTER_SNAPSHOT_INVALID" ? "router_snapshot_invalid"
        : phase === "router" ? "router_unavailable" : phase === "comparison" ? "comparison_failed" : "database_unavailable";
      try { options.onFailure?.(error, phase); }
      catch { /* Diagnostics must not affect observation state. */ }
    } finally {
      checkedAt = now();
    }
  }

  function refresh(): Promise<RouterReconciliationStatus> {
    if (!inFlight) inFlight = run().finally(() => { inFlight = null; });
    return inFlight.then(getStatus);
  }

  return Object.freeze({
    getStatus,
    refresh,
    start(): void {
      if (timer) return;
      void refresh();
      timer = setInterval(() => { void refresh(); }, intervalMs);
      timer.unref();
    },
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = undefined;
      if (inFlight) await inFlight;
    }
  });
}
