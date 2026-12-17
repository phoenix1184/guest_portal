import { createHash } from 'node:crypto';
import { normalizeBatchSelection } from './admin-prod-src-router-batch-state.js';

// Pure plan construction, never execution authorization on its own.
// Confirmation must lock and reread every child in one database transaction.
export class RouterCleanupBatchPlanConflict extends Error {}
function refuse(code: string): never { throw new RouterCleanupBatchPlanConflict(code); }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const kinds = ['users','sessions','cookies'] as const;
type Entry = { id: string; username: string };
type Entries = Record<typeof kinds[number],Entry[]>;
type Child = { id: string; requested_by: string; target_username: string; status: string;
  confirmed_digest: string | null; plan_json: unknown; plan_digest: string | null; plan_expires_at: Date | string | null };
function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('CLEANUP_BATCH_PLAN_INVALID');
  return value as Record<string,unknown>;
}
function entries(value: unknown,username: string): Entries {
  const source = object(value), result: Entries = { users: [],sessions: [],cookies: [] };
  let total = 0;
  for (const kind of kinds) {
    const list = source[kind];
    if (!Array.isArray(list) || list.length > 100) refuse('CLEANUP_BATCH_PLAN_INVALID');
    const seen = new Set<string>();
    for (const raw of list) {
      const row = object(raw);
      if (typeof row.id !== 'string' || !/^\*[a-f0-9]+$/i.test(row.id) || /^\*0+$/.test(row.id) ||
          row.username !== username || seen.has(row.id.toUpperCase())) refuse('CLEANUP_BATCH_IDENTITY_CONFLICT');
      seen.add(row.id.toUpperCase());
      result[kind].push({ id: row.id,username }); total++;
    }
    result[kind].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }
  if (total > 100 || result.users.length > 1) refuse('CLEANUP_BATCH_TARGET_TOO_LARGE');
  return result;
}

// Input jobs are complete persisted rows, not browser-supplied job evidence.
export function buildRouterCleanupBatchPlan(input: { actor: string; requestId: string;
  targets: unknown; jobs: readonly Child[]; now: number }) {
  const { actor,now } = input;
  if (typeof actor !== 'string' || !actor || actor.trim() !== actor || actor.length > 256 ||
      actor.startsWith('system:') || /[\x00-\x1f\x7f]/.test(actor)) refuse('CLEANUP_BATCH_ACTOR_INVALID');
  if (!uuid(input.requestId) || !Number.isSafeInteger(now) || now < 0) refuse('CLEANUP_BATCH_SELECTION_INVALID');
  const targets = normalizeBatchSelection('delete_router',input.targets);
  if (!Array.isArray(input.jobs) || input.jobs.length !== targets.length ||
      input.jobs.some(job => !job || !uuid(job.id)) ||
      new Set(input.jobs.map(job => job.id.toLowerCase())).size !== input.jobs.length) refuse('CLEANUP_BATCH_SELECTION_INVALID');
  const items = targets.map(target => {
    if (target.kind !== 'router') return refuse('CLEANUP_BATCH_SELECTION_INVALID');
    const job = input.jobs.find(value => value.target_username === target.username);
    if (!job || job.requested_by !== actor) refuse('CLEANUP_BATCH_OWNERSHIP_INVALID');
    if (job.status !== 'awaiting_confirmation' || job.confirmed_digest !== null) refuse('CLEANUP_BATCH_PREVIEW_NOT_READY');
    const plan = object(job.plan_json);
    const expiresAt = job.plan_expires_at instanceof Date ? job.plan_expires_at.getTime()
      : typeof job.plan_expires_at === 'string' ? Date.parse(job.plan_expires_at) : NaN;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) refuse('CLEANUP_BATCH_PREVIEW_EXPIRED');
    const registrationId = Number(target.username.split('-')[1]);
    if (plan.version !== 2 || plan.actor !== actor || plan.username !== target.username ||
        plan.registrationId !== registrationId || !Number.isSafeInteger(plan.createdAt) ||
        (plan.createdAt as number) < 0 || (plan.createdAt as number) > now ||
        expiresAt <= (plan.createdAt as number) || !digest(job.plan_digest) || plan.digest !== job.plan_digest ||
        !digest(plan.databaseDigest)) refuse('CLEANUP_BATCH_PLAN_INVALID');
    return { username: target.username,jobId: job.id.toLowerCase(),digest: job.plan_digest,expiresAt,
      databaseDigest: plan.databaseDigest,preview: entries(plan.entries,target.username) };
  });
  const requestId = input.requestId.toLowerCase();
  const batchDigest = createHash('sha256').update(JSON.stringify([1,'delete_router',actor,requestId,
    items.map(item => [item.username,item.jobId,item.digest,item.expiresAt,item.databaseDigest,
      ...kinds.map(kind => item.preview[kind].map(entry => [entry.id,entry.username]))])])).digest('hex');
  return { schemaVersion: 1 as const,action: 'delete_router' as const,actor,requestId,
    targets: items.map(item => ({ kind: 'router' as const,username: item.username })),items,
    expiresAt: Math.min(...items.map(item => item.expiresAt)),digest: batchDigest,
    confirmationText: 'DELETE ROUTER ONLY: ' + items.length + ' TARGETS; CHECKSUM ' + batchDigest };
}
