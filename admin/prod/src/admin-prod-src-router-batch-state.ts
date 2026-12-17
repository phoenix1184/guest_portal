// Pure state model. Recovery choices are UI hints, never execution authorization.
export type BatchAction = 'adopt_router' | 'restore_router' | 'delete_database' | 'delete_router' | 'delete_guest' | 'import_router';
export type BatchTarget = { kind: 'registration'; registrationId: number } | { kind: 'router'; username: string };
export type TargetOutcome = 'unknown' | 'pending' | 'running' | 'succeeded' | 'failed' | 'needs_review' | 'cancelled';
export type BatchReceipt = { targetKey: string; outcome: TargetOutcome };
const actions = new Set<BatchAction>(['adopt_router','restore_router','delete_database','delete_router','delete_guest','import_router']);
const outcomes = new Set<TargetOutcome>(['unknown','pending','running','succeeded','failed','needs_review','cancelled']);
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
function invalid(): never { throw new Error('ROUTER_BATCH_STATE_INVALID'); }
export function targetKey(target: BatchTarget): string {
  if (target.kind === 'registration' && validId(target.registrationId)) return 'registration:' + target.registrationId;
  if (target.kind === 'router' && typeof target.username === 'string' && target.username.length <= 160) {
    const match = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username);
    if (match && validId(Number(match[1])) && validId(Number(match[2]))) return 'router:' + target.username;
  }
  return invalid();
}
export function normalizeBatchSelection(action: BatchAction, input: unknown): BatchTarget[] {
  if (!actions.has(action) || !Array.isArray(input) || input.length < 1 || input.length > 25) invalid();
  const seen = new Set<string>();
  const result = input.map((raw: unknown): BatchTarget => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
    const value = raw as Record<string, unknown>;
    let target: BatchTarget;
    if (action === 'delete_router') {
      if (Object.keys(value).length !== 2 || value.kind !== 'router' || typeof value.username !== 'string') return invalid();
      target = { kind: 'router', username: value.username };
    } else {
      if (Object.keys(value).length !== 2 || value.kind !== 'registration' || !validId(value.registrationId)) return invalid();
      target = { kind: 'registration', registrationId: value.registrationId };
    }
    const key = targetKey(target);
    if (seen.has(key)) return invalid();
    seen.add(key); return target;
  });
  return result.sort((a, b) => targetKey(a).localeCompare(targetKey(b)));
}
export function summarizeBatch(action: BatchAction, selection: unknown, receipts: readonly BatchReceipt[]) {
  const targets = normalizeBatchSelection(action, selection), keys = new Set(targets.map(targetKey));
  if (!Array.isArray(receipts) || receipts.length > targets.length) invalid();
  const observed = new Map<string, TargetOutcome>();
  for (const receipt of receipts) {
    if (!receipt || !keys.has(receipt.targetKey) || observed.has(receipt.targetKey) || !outcomes.has(receipt.outcome)) invalid();
    observed.set(receipt.targetKey, receipt.outcome);
  }
  const items = targets.map(target => ({ target, targetKey: targetKey(target), outcome: observed.get(targetKey(target)) ?? 'unknown' as TargetOutcome }));
  const counts: Record<TargetOutcome, number> = { unknown: 0, pending: 0, running: 0, succeeded: 0, failed: 0, needs_review: 0, cancelled: 0 };
  for (const item of items) counts[item.outcome]++;
  const status = counts.succeeded === targets.length ? 'succeeded' : counts.running || counts.pending ? 'in_progress'
    : counts.unknown || counts.needs_review ? 'needs_review' : counts.succeeded ? 'partial_success'
    : counts.cancelled === targets.length ? 'cancelled' : 'failed';
  return { status, counts, items };
}
export type RecoveryEvidence = { activeClaim: boolean; freshInventory: boolean; outcomeKnown: boolean; retrySafe: boolean; approvalCurrent: boolean };
export function recoveryChoices(outcome: TargetOutcome, evidence: RecoveryEvidence): string[] {
  if (!outcomes.has(outcome) || !evidence || ['activeClaim','freshInventory','outcomeKnown','retrySafe','approvalCurrent'].some(key => typeof evidence[key as keyof RecoveryEvidence] !== 'boolean')) invalid();
  const choices = ['check_status'];
  if (outcome === 'succeeded') return choices;
  choices.push('refresh_inventory');
  if (evidence.activeClaim || !evidence.freshInventory || !evidence.outcomeKnown || outcome === 'unknown') return choices;
  choices.push('prepare_new_plan');
  if (outcome === 'failed' && evidence.retrySafe && evidence.approvalCurrent) choices.push('retry_open_steps');
  return choices;
}
