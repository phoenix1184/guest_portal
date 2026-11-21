import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { compareRouterState, type StoredRouterReference } from './prod-src-lib-router-reconciliation.js';
import { loadRouterReferenceInventory, type RouterReferenceInventory } from './prod-src-lib-router-reference-inventory.js';

type ExpiryComparison = { state: 'matched' | 'different' | 'database_missing' | 'marker_missing' | 'marker_invalid'; databaseEndsAt: string | null; routerEndsAt: string | null };
type Report = ReturnType<typeof compareRouterState> & {
  expiryComparisons?: { reference: StoredRouterReference; comparison: ExpiryComparison }[];
};
type ExpiryEntry = RouterSnapshot['users'][number] & { expiry?: { state: 'valid' | 'missing' | 'invalid'; expiresAt: string | null } };
const canonicalEnd = (value: unknown): value is string => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
type State = 'aligned' | 'differences' | 'in_progress' | 'needs_review';
type Warning = 'HTTP_UNENCRYPTED' | 'TLS_INSECURE';
const referenceKey = (ref: StoredRouterReference): string => JSON.stringify([
  ref.registrationId, ref.deviceId, ref.username, ref.userId, ref.expectedPresence ?? 'present'
]);
const hardIssues = new Set(['invalid_database_reference','conflicting_database_reference',
  'stored_id_reassigned','duplicate_router_username','protected_router_user']);
function fingerprint(inventory: RouterReferenceInventory): string {
  const values = inventory.observations.map(item => JSON.stringify([
    referenceKey(item.reference), item.source, item.operationStatus, item.inProgress, item.requiresReview,
    item.guest?.databaseEndsAt ?? null
  ])).sort();
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function classify(report: Report, inventory: RouterReferenceInventory): State {
  const contexts = new Map<string, { inProgress: boolean; requiresReview: boolean }>();
  for (const item of inventory.observations) {
    const key = referenceKey(item.reference), old = contexts.get(key);
    const unresolved = item.operationStatus !== null && !item.inProgress && !['succeeded','cancelled'].includes(item.operationStatus);
    contexts.set(key, { inProgress: !!old?.inProgress || item.inProgress,
      requiresReview: !!old?.requiresReview || item.requiresReview || unresolved });
  }
  let inProgress = false, needsReview = false, differences = report.orphans.length > 0 ||
    (report.expiryComparisons ?? []).some(item => item.comparison.state !== 'matched');
  for (const row of report.rows) {
    const context = contexts.get(referenceKey(row.reference));
    inProgress ||= !!context?.inProgress;
    needsReview ||= !!context?.requiresReview;
    if (row.issues.length && (!context?.inProgress || context.requiresReview ||
        row.issues.some(issue => hardIssues.has(issue)))) differences = true;
  }
  return needsReview ? 'needs_review' : differences ? 'differences' : inProgress ? 'in_progress' : 'aligned';
}

// Single observational run. No timer, ENV access, logging or connection on import/construction.
// Caller supplies the bounded inventory adapter and a bounded snapshot function honoring the signal.
// The snapshot capability exposes no deletion method. Only projected public fields enter the result.
export function createRouterReconciliationObserver(options: {
  database: Pick<PoolClient, 'query'>;
  snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
  transportWarning?: Warning | null;
  now?: () => number;
}) {
  const database = options.database, snapshot = options.snapshot;
  const warning = options.transportWarning ?? null, now = options.now ?? Date.now;
  if (warning !== null && warning !== 'HTTP_UNENCRYPTED' && warning !== 'TLS_INSECURE') {
    throw new Error('ROUTER_OBSERVER_CONFIGURATION_INVALID');
  }
  return async (signal: AbortSignal) => {
    function checkActive(): void {
      if (signal.aborted) throw new Error('WORKER_TIMEOUT');
    }
    async function readInventory(): Promise<RouterReferenceInventory> {
      checkActive();
      try {
        const inventory = await loadRouterReferenceInventory(database);
        checkActive();
        return inventory;
      } catch (error) {
        checkActive();
        throw new Error(error instanceof Error && error.message === 'ROUTER_REFERENCE_INVENTORY_INVALID'
          ? 'DATABASE_INVENTORY_INVALID' : 'DATABASE_UNAVAILABLE');
      }
    }
    const before = await readInventory();
    let routerState: RouterSnapshot;
    try {
      checkActive();
      routerState = await snapshot(signal);
      checkActive();
    } catch {
      checkActive();
      throw new Error('ROUTER_UNAVAILABLE');
    }
    const after = await readInventory();
    if (fingerprint(before) !== fingerprint(after)) throw new Error('DATABASE_CHANGED_DURING_CHECK');
    checkActive();
    let report: Report;
    try { report = compareRouterState(after.references, routerState); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      throw new Error(message === 'ROUTER_SNAPSHOT_INVALID' ? 'ROUTER_SNAPSHOT_INVALID'
        : message === 'DATABASE_REFERENCES_INVALID' ? 'DATABASE_INVENTORY_INVALID' : 'COMPARISON_FAILED');
    }
    const ends = new Map<string, Set<string | null>>();
    for (const item of after.observations) {
      if (!item.guest || !Object.prototype.hasOwnProperty.call(item.guest, 'databaseEndsAt')) continue;
      const key = referenceKey(item.reference), values = ends.get(key) ?? new Set<string | null>();
      values.add(item.guest.databaseEndsAt ?? null); ends.set(key, values);
    }
    const users = new Map<string, ExpiryEntry[]>();
    for (const entry of routerState.users) {
      const values = users.get(entry.username) ?? []; values.push(entry); users.set(entry.username, values);
    }
    const comparisons: NonNullable<Report['expiryComparisons']> = [];
    for (const row of report.rows) {
      checkActive();
      const values = ends.get(referenceKey(row.reference));
      if (row.reference.expectedPresence === 'absent' || !values || row.issues.length) continue;
      const current = users.get(row.reference.username) ?? [];
      if (current.length !== 1 || current[0]!.id !== row.reference.userId) continue;
      const marker = current[0]!.expiry;
      const databaseEndsAt = values.size === 1 ? [...values][0] ?? null : null;
      const routerEndsAt = marker?.state === 'valid' && canonicalEnd(marker.expiresAt) ? marker.expiresAt : null;
      // Match the admin comparison's UTC-minute precision; preserve both exact timestamps.
      // Missing/invalid markers and different UTC minutes remain differences.
      const state: ExpiryComparison['state'] = databaseEndsAt === null ? 'database_missing'
        : !marker || marker.state === 'missing' ? 'marker_missing' : routerEndsAt === null ? 'marker_invalid'
        : databaseEndsAt.slice(0, 16) === routerEndsAt.slice(0, 16) ? 'matched' : 'different';
      comparisons.push({ reference: { ...row.reference }, comparison: { state, databaseEndsAt, routerEndsAt } });
    }
    if (comparisons.length) report.expiryComparisons = comparisons;
    if (comparisons.some(item => item.comparison.state !== 'matched')) report.state = 'differences';
    const state = classify(report, after), checkedAt = now();
    if (!Number.isSafeInteger(checkedAt) || checkedAt < 0) throw new Error('COMPARISON_FAILED');
    checkActive();
    return { result: { state, reason: null, checkedAt, lastSuccessfulAt: checkedAt,
      checking: false, report, observations: after.observations }, transportWarning: warning };
  };
}
