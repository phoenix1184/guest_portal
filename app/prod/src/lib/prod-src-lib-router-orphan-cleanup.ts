import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { RouterEntry, RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { compareRouterState } from './prod-src-lib-router-reconciliation.js';
import { loadRouterReferenceInventory } from './prod-src-lib-router-reference-inventory.js';

type Kind = keyof RouterSnapshot;
const kinds: Kind[] = ['users', 'sessions', 'cookies'];
type Plan = {
  version: 2; actor: string; username: string; registrationId: number;
  createdAt: number; databaseDigest: string; entries: RouterSnapshot; digest: string;
};
type Audit = {
  actor: string; username: string; digest: string;
  phase: 'requested' | 'completed' | 'needs_review'; removed: number;
};

// Internal worker capability, not an HTTP endpoint. Plans must be stored server-side.
// The caller supplies a bounded pool, an abort-aware transport and durable audit writer.
// No timer, worker, database deletion or router call is started on construction.
export function createRouterOrphanCleanup(options: {
  pool: Pick<Pool, 'connect'>;
  transport: {
    snapshot(signal: AbortSignal): Promise<RouterSnapshot>;
    remove(kind: Kind, entry: RouterEntry, signal: AbortSignal): Promise<void>;
  };
  audit(event: Audit): Promise<void>;
}) {
  function identity(username: string): number {
    const match = typeof username === 'string' && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(username);
    if (!match || ![Number(match[1]), Number(match[2])].every(id => Number.isSafeInteger(id) && id <= 2147483647)) {
      throw new Error('CLEANUP_TARGET_INVALID');
    }
    return Number(match[1]);
  }
  function validActor(actor: string): void {
    if (typeof actor !== 'string' || !actor.trim() || actor.length > 256 || /[\u0000-\u001f\u007f]/u.test(actor)) {
      throw new Error('CLEANUP_ACTOR_INVALID');
    }
  }
  function digest(plan: Omit<Plan, 'digest'>): string {
    return createHash('sha256').update(JSON.stringify([
      plan.version, plan.actor, plan.username, plan.registrationId, plan.createdAt, plan.databaseDigest,
      ...kinds.map(kind => plan.entries[kind].map(entry => [entry.id, entry.username]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
    ])).digest('hex');
  }
  async function locked<T>(username: string, action: (
    read: () => Promise<RouterSnapshot>, signal: AbortSignal, databaseDigest: () => string
  ) => Promise<T>, expectedDatabaseDigest?: string): Promise<T> {
    const registrationId = identity(username);
    const client = await options.pool.connect();
    const signal = AbortSignal.timeout(20000);
    let begun = false, discard = false;
    let currentDatabaseDigest = '';
    const query = (text: string, values: unknown[] = []) => client.query(
      { text, values, query_timeout: 6000 } as import('pg').QueryConfig & { query_timeout: number });
    try {
      const target = (await query('SELECT current_database() AS name')).rows[0]?.name;
      if (target !== 'guest_portal' && target !== 'guest_portal_test') throw new Error('CLEANUP_DATABASE_INVALID');
      await query('BEGIN'); begun = true;
      await query("SET LOCAL lock_timeout='3s'");
      await query("SET LOCAL statement_timeout='5s'");
      await query('SELECT pg_advisory_xact_lock($1::bigint)', [registrationId]);
      async function guard(): Promise<void> {
        signal.throwIfAborted();
        const owner = (await query(`SELECT access_revoked_at,
          (access_revoked_at IS NOT NULL OR expires_at<=clock_timestamp()
            OR status::text IN ('expired','cancelled')) AS cleanup_allowed
          FROM public.registrations WHERE id=$1 FOR UPDATE`, [registrationId])).rows[0];
        const inventory = await loadRouterReferenceInventory(client);
        const references = inventory.references.filter(reference => reference.username === username);
        const deviceId = Number(username.split('-')[2]);
        // Explicit router-only deletion may remove a known active account.
        // Its exact database context is bound to the preview; no guest data is changed.
        // Stored router IDs are metadata: removal stays pinned to fresh preview IDs.
        if (references.some(reference => reference.registrationId !== registrationId ||
            reference.deviceId !== deviceId)) {
          throw new Error('CLEANUP_DATABASE_REFERENCE_ACTIVE');
        }
        if (new Set(references.map(reference => reference.userId)).size > 1) {
          throw new Error('CLEANUP_DATABASE_REFERENCE_CONFLICT');
        }
        if (references.length === 0 && owner && owner.cleanup_allowed !== true) {
          throw new Error('CLEANUP_OWNER_NOT_REVOKED');
        }
        if (inventory.observations.some(item => item.reference.registrationId === registrationId &&
            (item.inProgress || item.requiresReview))) {
          throw new Error('CLEANUP_OPERATION_IN_PROGRESS');
        }
        const pending = await query(`SELECT EXISTS(
          SELECT 1 FROM public.guest_activation_operations WHERE registration_id=$1 AND status IN ('prepared','pending','running','retry_pending','cleanup_pending')
          UNION ALL SELECT 1 FROM public.guest_access_operations WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
          UNION ALL SELECT 1 FROM public.guest_access_reactivations WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
          UNION ALL SELECT 1 FROM public.guest_access_extensions WHERE registration_id=$1 AND status IN ('pending','running','retry_pending')
          UNION ALL SELECT 1 FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1::text
            AND action='router_maintenance_confirmed' AND metadata_json->>'state' IN ('execution_pending','executing','needs_review')
        ) AS busy`, [registrationId]);
        if (pending.rows[0]?.busy !== false) throw new Error('CLEANUP_OPERATION_IN_PROGRESS');
        const databaseDigest = createHash('sha256').update(JSON.stringify([
          owner ?? null,
          references.map(reference => JSON.stringify([reference.registrationId, reference.deviceId,
            reference.username, reference.userId, reference.expectedPresence])).sort()
        ])).digest('hex');
        if (expectedDatabaseDigest !== undefined && databaseDigest !== expectedDatabaseDigest) {
          throw new Error('CLEANUP_PLAN_CHANGED');
        }
        currentDatabaseDigest = databaseDigest;
        signal.throwIfAborted();
      }
      async function read(): Promise<RouterSnapshot> {
        await guard();
        const snapshot = await options.transport.snapshot(signal);
        compareRouterState([], snapshot);
        await guard();
        const selected = Object.fromEntries(kinds.map(kind => [kind,
          snapshot[kind].filter(entry => entry.username === username).map(entry => ({ id: entry.id, username: entry.username }))
        ])) as RouterSnapshot;
        if (selected.users.length > 1 || kinds.some(kind => selected[kind].some(entry => /^\*0+$/.test(entry.id)))) {
          throw new Error('CLEANUP_ROUTER_IDENTITY_CONFLICT');
        }
        if (kinds.reduce((count, kind) => count + selected[kind].length, 0) > 100) throw new Error('CLEANUP_TARGET_TOO_LARGE');
        return selected;
      }
      return await action(read, signal, () => currentDatabaseDigest);
    } finally {
      if (begun) try { await query('ROLLBACK'); } catch { discard = true; }
      client.release(discard);
    }
  }
  async function preview(actor: string, username: string): Promise<Plan> {
    validActor(actor);
    return locked(username, async (read, _signal, databaseDigest) => {
      const entries = await read();
      if (kinds.every(kind => entries[kind].length === 0)) throw new Error('CLEANUP_TARGET_ABSENT');
      const plan: Omit<Plan, 'digest'> = { version: 2, actor, username,
        registrationId: identity(username), createdAt: Date.now(), databaseDigest: databaseDigest(), entries };
      return { ...plan, digest: digest(plan) };
    });
  }
  async function execute(input: { plan: Plan; actor: string; confirmedUsername: string; confirmedDigest: string }) {
    const { plan, actor } = input;
    validActor(actor);
    if (!plan || plan.version !== 2 || typeof plan.databaseDigest !== 'string' || !/^[a-f0-9]{64}$/.test(plan.databaseDigest) ||
        plan.actor !== actor || input.confirmedUsername !== plan.username ||
        input.confirmedDigest !== plan.digest || !Number.isSafeInteger(plan.createdAt) ||
        Date.now() < plan.createdAt || Date.now() - plan.createdAt > 120000 ||
        identity(plan.username) !== plan.registrationId || digest(plan) !== plan.digest) {
      throw new Error('CLEANUP_CONFIRMATION_INVALID');
    }
    compareRouterState([], plan.entries);
    if (kinds.some(kind => plan.entries[kind].some(entry => entry.username !== plan.username))) throw new Error('CLEANUP_CONFIRMATION_INVALID');
    let removed = 0;
    const audit = (phase: Audit['phase']) => options.audit({ actor, username: plan.username, digest: plan.digest, phase, removed });
    try {
      return await locked(plan.username, async (read, signal) => {
        const validate = (current: RouterSnapshot) => {
          for (const kind of kinds) for (const entry of current[kind]) {
            if (!plan.entries[kind].some(approved => approved.id === entry.id && approved.username === entry.username)) {
              throw new Error('CLEANUP_PLAN_CHANGED');
            }
          }
        };
        validate(await read());
        await audit('requested');
        for (const kind of kinds) for (const approved of plan.entries[kind]) {
          const current = await read(); validate(current);
          const entry = current[kind].find(item => item.id === approved.id && item.username === approved.username);
          if (!entry) continue;
          signal.throwIfAborted();
          await options.transport.remove(kind, entry, signal);
          const after = await read(); validate(after);
          if (after[kind].some(item => item.id === entry.id)) throw new Error('CLEANUP_REMOVAL_UNCONFIRMED');
          removed++;
        }
        if (kinds.some(kind => plan.entries[kind].length > 0)) {
          const remaining = await read();
          if (kinds.some(kind => remaining[kind].length > 0)) throw new Error('CLEANUP_STATE_REMAINS');
        }
        await audit('completed');
        return { status: 'succeeded' as const, removed };
      }, plan.databaseDigest);
    } catch {
      let auditConfirmed = true;
      try { await audit('needs_review'); } catch { auditConfirmed = false; }
      return { status: 'needs_review' as const, removed, auditConfirmed };
    }
  }
  return Object.freeze({ preview, execute });
}
