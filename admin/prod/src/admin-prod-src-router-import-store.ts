import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { loadMaintenanceRouterEvidence } from './admin-prod-src-router-maintenance-state.js';

export type RouterImportPlan = { version: 1; actor: string; registrationId: number; targets: { username: string; routerId: string }[]; createdAt: number; expiresAt: number; confirmationText: string; digest: string };
type State = 'awaiting_confirmation' | 'execution_pending' | 'executing' | 'succeeded' | 'needs_review' | 'expired' | 'cancelled';
type Row = { id: string; batch_owned?: boolean; actor_id: string; target_id: string; action: string; metadata_json: { schemaVersion: 1; requestId: string; state: State; plan: RouterImportPlan; confirmedAt?: number } };
const states = new Set<State>(['awaiting_confirmation','execution_pending','executing','succeeded','needs_review','expired','cancelled']);
const validId = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const recordId = (value: string) => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const requestId = (value: string) => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
function fail(code: string): never { throw new Error(code); }
function checkActor(actor: string) {
  if (typeof actor !== 'string' || !actor.trim() || actor.trim() !== actor || actor.length > 256 || actor.startsWith('system:') || /[\x00-\x1f\x7f]/.test(actor)) fail('ROUTER_IMPORT_ACTOR_INVALID');
}
function confirmation(registrationId: number, count: number) {
  return 'Registrierung #' + registrationId + ' aus ' + count + ' Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben und der ursprüngliche Zugangsbeginn bleiben unbekannt. Gültige Endzeit-Marker gp-expiry-v1 werden unverändert übernommen. Nur ohne Endzeit-Marker gelten 24 Stunden ab Importzeitpunkt mit anschliessender Ablaufbereinigung. Abgelaufene oder widersprüchliche Endzeitangaben brechen den Import ab. Freigeschaltete Routerkonten werden als aktive Zugänge übernommen; gesperrte bleiben gesperrt.';
}
function legacyFallbackConfirmation(registrationId: number, count: number) {
  return 'Registrierung #' + registrationId + ' aus ' + count + ' Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben bleiben unbekannt. Für diesen Import sind Zugangsbeginn und Ablaufzeit unbekannt: Es gelten 24 Stunden ab Importzeitpunkt mit anschliessender Ablaufbereinigung. Freigeschaltete Routerkonten werden als aktive Zugänge übernommen; gesperrte bleiben gesperrt.';
}
export function sealRouterImportPlan(plan: Omit<RouterImportPlan, 'digest'>): string {
  return createHash('sha256').update(JSON.stringify([plan.version, plan.actor, plan.registrationId, plan.targets.map(target => ({ username: target.username, routerId: target.routerId })), plan.createdAt, plan.expiresAt, plan.confirmationText])).digest('hex');
}
type ImportValidationIssue = { code: string; field: string; expected: string; actualType: string };
function importValidationIssues(row: Row, actor: string): ImportValidationIssue[] {
  const issues: ImportValidationIssue[] = [];
  const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const kind = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const check = (ok: boolean, code: string, field: string, expected: string, actual: unknown) => {
    if (!ok && issues.length < 16) issues.push({ code, field, expected, actualType: kind(actual) });
  };
  const data = object(row.metadata_json);
  check(data !== null, 'metadata_format', 'metadata_json', 'object', row.metadata_json);
  if (!data) return issues;
  check(data.schemaVersion === 1, 'schema_version', 'metadata_json.schemaVersion', '1', data.schemaVersion);
  check(typeof data.requestId === 'string' && requestId(data.requestId), 'request_id', 'metadata_json.requestId', 'UUID', data.requestId);
  check(typeof data.state === 'string' && states.has(data.state as State), 'state', 'metadata_json.state', 'supported import state', data.state);
  check(!(row.action === 'router_import_preview' && !['awaiting_confirmation','expired','cancelled'].includes(String(data.state))) && !(row.action === 'router_import_confirmed' && data.state === 'awaiting_confirmation'), 'action_state', 'metadata_json.state', 'state consistent with audit action', data.state);
  const plan = object(data.plan);
  check(plan !== null, 'plan_format', 'metadata_json.plan', 'object', data.plan);
  if (!plan) return issues;
  check(plan.version === 1, 'plan_version', 'plan.version', '1', plan.version);
  check(plan.actor === actor, 'actor_mismatch', 'plan.actor', 'authenticated audit owner', plan.actor);
  const registration = typeof plan.registrationId === 'number' && validId(plan.registrationId);
  check(registration && row.target_id === String(plan.registrationId), 'registration_mismatch', 'plan.registrationId', 'positive int32 matching audit target', plan.registrationId);
  const created = plan.createdAt, expires = plan.expiresAt;
  check(typeof created === 'number' && Number.isSafeInteger(created) && created >= 0, 'time_window', 'plan.createdAt', 'nonnegative integer milliseconds', created);
  check(typeof expires === 'number' && Number.isSafeInteger(expires) && typeof created === 'number' && expires > created && expires - created <= 120000, 'time_window', 'plan.expiresAt', 'integer after createdAt within 120000 ms', expires);
  const targets = Array.isArray(plan.targets) ? plan.targets : null;
  check(targets !== null && targets.length >= 1 && targets.length <= 100, 'targets_format', 'plan.targets', '1 to 100 target objects', plan.targets);
  const devices = new Set<number>(), names = new Set<string>(), ids = new Set<string>();
  if (targets && targets.length <= 100) for (const [index, raw] of targets.entries()) {
    const target = object(raw), field = 'plan.targets[' + index + ']';
    if (!target) { check(false, 'target_identity', field, 'target object', raw); continue; }
    const match = typeof target.username === 'string' ? /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username) : null;
    check(!!match && Number(match[1]) === plan.registrationId && validId(Number(match[2])), 'target_identity', field + '.username', 'guest name matching registration and positive int32 device', target.username);
    check(typeof target.routerId === 'string' && /^\*[a-fA-F0-9]+$/.test(target.routerId) && !/^\*0+$/.test(target.routerId), 'target_identity', field + '.routerId', 'nonzero RouterOS ID', target.routerId);
    check(!(match && devices.has(Number(match[2]))) && !(typeof target.username === 'string' && names.has(target.username)) && !(typeof target.routerId === 'string' && ids.has(target.routerId)), 'target_duplicate', field, 'unique device, username and RouterOS ID', raw);
    if (match) devices.add(Number(match[2]));
    if (typeof target.username === 'string') names.add(target.username);
    if (typeof target.routerId === 'string') ids.add(target.routerId);
  }
  const texts = registration && targets ? [confirmation(plan.registrationId as number, targets.length), legacyFallbackConfirmation(plan.registrationId as number, targets.length), 'Registrierung #' + plan.registrationId + ' aus ' + targets.length + ' Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben, Zugangsbeginn und Ablaufzeit bleiben unbekannt.'] : [];
  check(typeof plan.confirmationText === 'string' && texts.includes(plan.confirmationText), 'confirmation_text', 'plan.confirmationText', 'supported exact confirmation text', plan.confirmationText);
  check(typeof plan.digest === 'string' && /^[a-f0-9]{64}$/.test(plan.digest), 'digest_format', 'plan.digest', 'lowercase SHA-256 hex', plan.digest);
  if (!issues.length) check(sealRouterImportPlan(plan as unknown as RouterImportPlan) === plan.digest, 'digest_mismatch', 'plan.digest', 'digest matching canonical stored plan', plan.digest);
  if (!issues.length) issues.push({ code: 'validator_rejected', field: 'job', expected: 'valid stored import job', actualType: 'object' });
  return issues;
}
function validate(row: Row, actor: string): Row {
  const data = row?.metadata_json, plan = data?.plan;
  if (!row || !recordId(row.id) || row.actor_id !== actor || !data || data.schemaVersion !== 1 || !requestId(data.requestId) || !states.has(data.state) ||
      !['router_import_preview','router_import_confirmed'].includes(row.action) || !plan || plan.version !== 1 || plan.actor !== actor || !validId(plan.registrationId) || row.target_id !== String(plan.registrationId) ||
      !Number.isSafeInteger(plan.createdAt) || plan.createdAt < 0 || !Number.isSafeInteger(plan.expiresAt) || plan.expiresAt <= plan.createdAt || plan.expiresAt - plan.createdAt > 120000 ||
      !Array.isArray(plan.targets) || plan.targets.length < 1 || plan.targets.length > 100 || typeof plan.digest !== 'string' || !/^[a-f0-9]{64}$/.test(plan.digest)) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
  const devices = new Set<number>(), names = new Set<string>(), ids = new Set<string>();
  for (const target of plan.targets) {
    const match = target && typeof target.username === 'string' && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username);
    if (!match || Number(match[1]) !== plan.registrationId || !validId(Number(match[2])) || typeof target.routerId !== 'string' || !/^\*[a-fA-F0-9]+$/.test(target.routerId) || /^\*0+$/.test(target.routerId) ||
        devices.has(Number(match[2])) || names.has(target.username) || ids.has(target.routerId)) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
    devices.add(Number(match[2])); names.add(target.username); ids.add(target.routerId);
  }
  if (![confirmation(plan.registrationId, plan.targets.length), legacyFallbackConfirmation(plan.registrationId, plan.targets.length), 'Registrierung #' + plan.registrationId + ' aus ' + plan.targets.length + ' Routerkonto/Konten neu in der Datenbank anlegen? Der Router bleibt unverändert. Nicht verfügbare Gastangaben, Zugangsbeginn und Ablaufzeit bleiben unbekannt.'].includes(plan.confirmationText) || sealRouterImportPlan(plan) !== plan.digest ||
      row.action === 'router_import_preview' && !['awaiting_confirmation','expired','cancelled'].includes(data.state) ||
      row.action === 'router_import_confirmed' && data.state === 'awaiting_confirmation') fail('ROUTER_IMPORT_STORED_JOB_INVALID');
  return row;
}

// Protected routes must supply the actor from the authenticated superadmin session.
// This store writes approvals only; it never imports guests or calls the router.
// Keep executionEnabled false until the import worker is connected and tested.
export function createRouterImportStore(options: { pool: Pick<Pool, 'connect'>; executionEnabled?: boolean; now?: () => number }) {
  function now() { const value = (options.now ?? Date.now)(); if (!Number.isSafeInteger(value) || value < 0) fail('ROUTER_IMPORT_CLOCK_INVALID'); return value; }
  async function query(client: PoolClient, text: string, values: unknown[] = []) {
    return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function acquire(): Promise<PoolClient> {
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    const connection = options.pool.connect().then(client => { if (expired) { client.release(true); fail('ROUTER_IMPORT_ACQUIRE_TIMEOUT'); } return client; });
    try { return await Promise.race([connection, new Promise<PoolClient>((_resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error('ROUTER_IMPORT_ACQUIRE_TIMEOUT')); }, 5000);
    })]); } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await acquire(); let discard = true;
    try {
      await query(client, 'BEGIN');
      await query(client, "SET LOCAL lock_timeout='3s'"); await query(client, "SET LOCAL statement_timeout='12s'");
      await query(client, "SET LOCAL idle_in_transaction_session_timeout='15s'");
      const result = await work(client); await query(client, 'COMMIT'); discard = false; return result;
    } catch (error) { await query(client, 'ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(discard); }
  }
  async function lock(client: PoolClient, registrationId: number) {
    const result = await query(client, 'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [registrationId]);
    if (result.rows[0]?.locked !== true) fail('ROUTER_IMPORT_LOCK_BUSY');
  }
  async function record(client: PoolClient, actor: string, selection: { id?: string; requestId?: string }, forUpdate = false, inspectOnly = false, omitRetired = false): Promise<Row | null> {
    const suffix = selection.id ? ' AND a.id=$2::bigint' : selection.requestId ? " AND a.metadata_json->>'requestId'=$2" : '';
    const values = selection.id || selection.requestId ? [actor, selection.id ?? selection.requestId] : [actor];
    const retired = omitRetired ? ` AND NOT (
      a.metadata_json='{}'::jsonb
      AND EXISTS(SELECT 1 FROM public.admin_audit_log deleted
        WHERE deleted.target_type='registration' AND deleted.target_id=a.target_id AND deleted.result='success'
          AND deleted.action IN ('guest_deleted','guest_authoritative_deleted','guest_database_only_deleted','expired_guest_deleted')
          AND deleted.id>a.id AND deleted.occurred_at>=a.occurred_at)
      AND NOT EXISTS(SELECT 1 FROM public.registrations current_registration WHERE current_registration.id::text=a.target_id)
      AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log pending
        WHERE pending.target_type='registration' AND pending.target_id=a.target_id AND pending.result='success'
          AND pending.action IN ('router_import_confirmed','router_maintenance_confirmed')
          AND pending.metadata_json->>'state' IN ('execution_pending','executing','needs_review'))
    )` : '';
    const result = await query(client, `SELECT a.id::text,a.actor_id,a.target_id,a.action,a.metadata_json,
      EXISTS(SELECT 1 FROM public.admin_audit_log b WHERE b.action='router_import_batch_preview' AND b.target_type='router_import_batch' AND b.metadata_json->'childIds' @> jsonb_build_array(a.id::text)) AS batch_owned FROM public.admin_audit_log a
      WHERE a.actor_type='authentik_user' AND a.actor_id=$1 AND a.target_type='registration' AND a.result='success'
        AND a.action IN ('router_import_preview','router_import_confirmed')` + suffix + retired + ' ORDER BY a.id DESC LIMIT 1' + (forUpdate ? ' FOR UPDATE OF a' : ''), values);
    if (!inspectOnly && result.rows[0]?.batch_owned === true) fail('ROUTER_IMPORT_BATCH_CHILD_OWNED');
    return result.rows.length ? (inspectOnly ? result.rows[0] : validate(result.rows[0], actor)) : null;
  }
  function publicJob(row: Row) {
    const data = row.metadata_json, plan = data.plan;
    const status = data.state === 'awaiting_confirmation' && plan.expiresAt <= now() ? 'expired' : data.state;
    return { id: row.id, requestId: data.requestId, action: 'import_router', registrationId: plan.registrationId, status,
      confirmed: row.action === 'router_import_confirmed', batchOwned: row.batch_owned === true, canConfirm: row.batch_owned !== true && options.executionEnabled === true && row.action === 'router_import_preview' && status === 'awaiting_confirmation',
      createdAt: plan.createdAt, expiresAt: plan.expiresAt, digest: plan.digest, confirmationText: plan.confirmationText,
      targets: plan.targets.map(target => ({ ...target })), deviceIds: plan.targets.map(target => Number(target.username.split('-')[2])) };
  }
  async function build(client: PoolClient, actor: string, registrationId: number): Promise<RouterImportPlan> {
    const owner = await query(client, 'SELECT id FROM public.registrations WHERE id=$1', [registrationId]);
    if (owner.rows.length) fail('ROUTER_IMPORT_TARGET_EXISTS');
    const at = now();
    const evidence = await loadMaintenanceRouterEvidence(client, at);
    const selected = evidence.snapshot.users.filter(entry => entry.username.startsWith('guest-' + registrationId + '-'));
    if (!selected.length) fail('ROUTER_IMPORT_ROUTER_ACCOUNT_ABSENT');
    if (selected.length > 100) fail('ROUTER_IMPORT_TARGET_TOO_LARGE');
    const targets = selected.map(entry => ({ username: entry.username, routerId: entry.id })).sort((a, b) => a.username.localeCompare(b.username));
    const body: Omit<RouterImportPlan, 'digest'> = { version: 1, actor, registrationId, targets, createdAt: at, expiresAt: Math.min(at + 120000, evidence.checkedAt + 120000), confirmationText: confirmation(registrationId, targets.length) };
    const plan = { ...body, digest: sealRouterImportPlan(body) };
    validate({ id: '1', actor_id: actor, target_id: String(registrationId), action: 'router_import_preview', metadata_json: { schemaVersion: 1, requestId: '00000000-0000-4000-8000-000000000000', state: 'awaiting_confirmation', plan } }, actor);
    const collision = await query(client, `SELECT 1 FROM public.registration_devices WHERE id=ANY($1::int[])
      UNION ALL SELECT 1 FROM public.hotspot_logins WHERE mikrotik_username=ANY($2::text[]) LIMIT 1`, [targets.map(target => Number(target.username.split('-')[2])), targets.map(target => target.username)]);
    if (collision.rows.length) fail('ROUTER_IMPORT_TARGET_EXISTS');
    return plan;
  }
  function batchSelection(value: unknown): number[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > 25 || !value.every(id => typeof id === 'number' && validId(id)) || new Set(value).size !== value.length) fail('ROUTER_IMPORT_SELECTION_INVALID');
    return [...value].sort((a, b) => a - b);
  }
  async function batchRecord(client: PoolClient, actor: string, lookup: { id?: string; requestId?: string }, locked = false) {
    const found = await query(client, `SELECT id::text,metadata_json FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$1 AND action='router_import_batch_preview' AND target_type='router_import_batch' AND result='success'` + (lookup.id ? ' AND id=$2::bigint' : " AND metadata_json->>'requestId'=$2") + ' ORDER BY id DESC LIMIT 1' + (locked ? ' FOR UPDATE' : ''), [actor, lookup.id ?? lookup.requestId]);
    const row = found.rows[0]; if (!row) return null;
    const data = row.metadata_json;
    if (!recordId(row.id) || !data || data.schemaVersion !== 1 || !requestId(data.requestId) || !['preview','confirmed','cancelled'].includes(data.state)) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
    const registrationIds = batchSelection(data.registrationIds);
    if (JSON.stringify(registrationIds) !== JSON.stringify(data.registrationIds) || !Array.isArray(data.childIds) || data.childIds.length !== registrationIds.length || !data.childIds.every(recordId) || new Set(data.childIds).size !== data.childIds.length) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
    const children: Row[] = [];
    for (let index = 0; index < data.childIds.length; index++) {
      const child = await record(client, actor, { id: data.childIds[index] }, false, true);
      if (!child || !child.batch_owned || validate(child, actor).metadata_json.plan.registrationId !== registrationIds[index]) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
      children.push(child);
    }
    if (data.state === 'confirmed' && children.some(child => child.action !== 'router_import_confirmed') || data.state !== 'confirmed' && children.some(child => child.action !== 'router_import_preview') || data.state === 'cancelled' && children.some(child => child.metadata_json.state !== 'cancelled')) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
    const digest = createHash('sha256').update(JSON.stringify([1, actor, data.requestId, registrationIds, children.map(child => [child.id, child.metadata_json.plan.digest])])).digest('hex');
    const confirmationText = 'ROUTERIMPORT FÜR REGISTRIERUNGEN ' + registrationIds.join(', ') + ' BESTÄTIGEN';
    if (data.state === 'confirmed' && (data.digest !== digest || data.confirmationText !== confirmationText)) fail('ROUTER_IMPORT_STORED_JOB_INVALID');
    const view = { id: row.id as string, requestId: data.requestId as string, action: 'import_router' as const, registrationIds, digest, confirmationText, confirmed: data.state === 'confirmed', canConfirm: options.executionEnabled === true && data.state === 'preview' && children.every(child => child.metadata_json.state === 'awaiting_confirmation' && child.metadata_json.plan.createdAt <= now() && child.metadata_json.plan.expiresAt > now()), jobs: children.map(publicJob) };
    return { row, data, children, view };
  }
  async function batchLocks(client: PoolClient, registrationIds: number[]) {
    for (const id of registrationIds) {
      await lock(client, id);
      const busy = await query(client, `SELECT 1 FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1::text AND action IN ('router_import_confirmed','router_maintenance_confirmed') AND metadata_json->>'state' IN ('execution_pending','executing','needs_review') LIMIT 1`, [id]);
      if (busy.rows.length) fail('ROUTER_IMPORT_LOCK_BUSY');
    }
  }
  return Object.freeze({
    async getBatch(actor: string, lookup: { id?: string; requestId?: string }) {
      checkActor(actor);
      if (!lookup || (lookup.id === undefined) === (lookup.requestId === undefined) || lookup.id !== undefined && !recordId(lookup.id) || lookup.requestId !== undefined && !requestId(lookup.requestId)) fail('ROUTER_IMPORT_SELECTION_INVALID');
      return transaction(async client => { await query(client, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'); return (await batchRecord(client, actor, lookup.id ? { id: lookup.id } : { requestId: lookup.requestId!.toLowerCase() }))?.view ?? null; });
    },
    async previewBatch(actor: string, input: { requestId: string; registrationIds: unknown }) {
      checkActor(actor); if (!input || !requestId(input.requestId)) fail('ROUTER_IMPORT_SELECTION_INVALID');
      if (options.executionEnabled !== true) fail('ROUTER_IMPORT_EXECUTOR_UNAVAILABLE');
      const registrationIds = batchSelection(input.registrationIds), key = input.requestId.toLowerCase();
      return transaction(async client => {
        const serial = await query(client, "SELECT pg_try_advisory_xact_lock(hashtext('router-import-batch'),hashtext($1)) AS locked", [actor + ':' + key]);
        if (serial.rows[0]?.locked !== true) fail('ROUTER_IMPORT_LOCK_BUSY');
        const previous = await batchRecord(client, actor, { requestId: key });
        if (previous) { if (JSON.stringify(previous.view.registrationIds) !== JSON.stringify(registrationIds)) fail('ROUTER_IMPORT_REQUEST_REUSED'); return previous.view; }
        await batchLocks(client, registrationIds);
        const childIds: string[] = [], devices = new Set<number>(), routerIds = new Set<string>();
        for (const id of registrationIds) {
          const plan = await build(client, actor, id);
          for (const target of plan.targets) { const device = Number(target.username.split('-')[2]); if (devices.has(device) || routerIds.has(target.routerId)) fail('ROUTER_IMPORT_TARGET_EXISTS'); devices.add(device); routerIds.add(target.routerId); }
          const hash = createHash('sha256').update(JSON.stringify([actor,key,id])).digest('hex'), childKey = hash.slice(0,8) + '-' + hash.slice(8,12) + '-' + hash.slice(12,16) + '-' + hash.slice(16,20) + '-' + hash.slice(20,32);
          const saved = await query(client, "INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,'router_import_preview','registration',$2,'success',$3::jsonb) RETURNING id::text", [actor,String(id),JSON.stringify({ schemaVersion: 1, requestId: childKey, state: 'awaiting_confirmation', plan })]);
          if (!recordId(saved.rows[0]?.id)) fail('ROUTER_IMPORT_PREVIEW_UNCONFIRMED'); childIds.push(saved.rows[0].id);
        }
        const saved = await query(client, "INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json) VALUES('authentik_user',$1,'router_import_batch_preview','router_import_batch',$2,'success',$3::jsonb) RETURNING id::text", [actor,key,JSON.stringify({ schemaVersion: 1, requestId: key, registrationIds, childIds, state: 'preview' })]);
        if (!recordId(saved.rows[0]?.id)) fail('ROUTER_IMPORT_PREVIEW_UNCONFIRMED');
        const batch = await batchRecord(client, actor, { id: saved.rows[0].id }); if (!batch) fail('ROUTER_IMPORT_PREVIEW_UNCONFIRMED'); return batch.view;
      });
    },
    async confirmBatch(actor: string, input: { id: string; digest: string; confirmationText: string; confirmed: boolean }) {
      checkActor(actor);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmationText.length > 2000 || input.confirmed !== true) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
      if (options.executionEnabled !== true) fail('ROUTER_IMPORT_EXECUTOR_UNAVAILABLE');
      return transaction(async client => {
        const batch = await batchRecord(client, actor, { id: input.id }, true); if (!batch) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        if (batch.view.digest !== input.digest || batch.view.confirmationText !== input.confirmationText) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
        if (batch.view.confirmed) return batch.view;
        if (!batch.view.canConfirm) fail('ROUTER_IMPORT_PLAN_CHANGED');
        await batchLocks(client, batch.view.registrationIds);
        await query(client, 'SELECT id FROM public.admin_audit_log WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [batch.data.childIds]);
        const freshBatch = await batchRecord(client, actor, { id: input.id });
        if (!freshBatch || !freshBatch.view.canConfirm || freshBatch.view.digest !== input.digest) fail('ROUTER_IMPORT_PLAN_CHANGED');
        for (const child of freshBatch.children) { const plan = child.metadata_json.plan, fresh = await build(client, actor, plan.registrationId); if (plan.confirmationText !== confirmation(plan.registrationId, plan.targets.length) || JSON.stringify(fresh.targets.map(target => [target.username, target.routerId])) !== JSON.stringify(plan.targets.map(target => [target.username, target.routerId]))) fail('ROUTER_IMPORT_PLAN_CHANGED'); }
        const at = now();
        for (const child of freshBatch.children) {
          const saved = await query(client, "UPDATE public.admin_audit_log SET action='router_import_confirmed',metadata_json=metadata_json||jsonb_build_object('state','execution_pending','confirmedAt',$3::bigint) WHERE id=$1::bigint AND actor_id=$2 AND action='router_import_preview' AND metadata_json->>'state'='awaiting_confirmation' AND metadata_json->'plan'->>'digest'=$4 AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id", [child.id,actor,at,child.metadata_json.plan.digest]);
          if (saved.rows.length !== 1) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        }
        const parent = await query(client, "UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','confirmed','digest',$3::text,'confirmationText',$4::text) WHERE id=$1::bigint AND actor_id=$2 AND action='router_import_batch_preview' AND metadata_json->>'state'='preview' RETURNING id", [input.id,actor,input.digest,input.confirmationText]);
        if (parent.rows.length !== 1) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        const accepted = await batchRecord(client, actor, { id: input.id }); if (!accepted?.view.confirmed) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED'); return accepted.view;
      });
    },
    async cancelBatch(actor: string, input: { id: string; confirmed: boolean }) {
      checkActor(actor); if (!input || !recordId(input.id) || input.confirmed !== true) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
      return transaction(async client => {
        const batch = await batchRecord(client, actor, { id: input.id }, true); if (!batch) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        if (batch.data.state === 'cancelled') return batch.view;
        if (batch.view.confirmed) fail('ROUTER_IMPORT_PLAN_CHANGED');
        for (const id of batch.view.registrationIds) await lock(client, id);
        const changed = await query(client, "UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','cancelled') WHERE id=ANY($1::bigint[]) AND actor_id=$2 AND action='router_import_preview' AND metadata_json->>'state'='awaiting_confirmation' RETURNING id", [batch.data.childIds,actor]);
        if (changed.rows.length !== batch.children.length) fail('ROUTER_IMPORT_PLAN_CHANGED');
        const saved = await query(client, "UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','cancelled') WHERE id=$1::bigint AND actor_id=$2 AND action='router_import_batch_preview' AND metadata_json->>'state'='preview' RETURNING id", [input.id,actor]);
        if (saved.rows.length !== 1) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        const cancelled = await batchRecord(client, actor, { id: input.id }); if (!cancelled || cancelled.data.state !== 'cancelled') fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED'); return cancelled.view;
      });
    },
    async diagnose(actor: string, approvalId: string) {
      checkActor(actor);
      if (!recordId(approvalId)) fail('ROUTER_IMPORT_SELECTION_INVALID');
      return transaction(async client => {
        await query(client, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const row = await record(client, actor, { id: approvalId }, false, true);
        if (!row) return null;
        if (!recordId(row.id) || row.id !== approvalId || row.actor_id !== actor || !['router_import_preview','router_import_confirmed'].includes(row.action)) fail('ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE');
        try { validate(row, actor); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'ROUTER_IMPORT_STORED_JOB_INVALID') throw error;
          const target = typeof row.target_id === 'string' && /^[1-9][0-9]{0,9}$/.test(row.target_id) ? Number(row.target_id) : null;
          const metadata = row.metadata_json && typeof row.metadata_json === 'object' && !Array.isArray(row.metadata_json) ? row.metadata_json : null;
          let storedJobEvidence: { metadataType: string; metadataEmpty: boolean; linkedImportCompletion: boolean; deletionAfter: boolean | null; registrationExists: boolean | null } | null = null;
          if (metadata && Object.keys(metadata).length === 0) {
            const probe = await query(client, `SELECT jsonb_typeof(a.metadata_json) AS metadata_type,
              a.metadata_json='{}'::jsonb AS metadata_empty,
              EXISTS(SELECT 1 FROM public.admin_audit_log c WHERE c.actor_type='authentik_user' AND c.actor_id=$2
                AND c.action='router_import_completed' AND c.result='success' AND c.target_type='registration'
                AND c.target_id=a.target_id AND c.metadata_json->>'approvalId'=a.id::text AND c.occurred_at>=a.occurred_at) AS linked_import_completion,
              CASE WHEN $3::int IS NULL THEN NULL ELSE EXISTS(SELECT 1 FROM public.admin_audit_log d
                WHERE d.target_type='registration' AND d.target_id=a.target_id AND d.result='success'
                  AND d.action IN ('guest_deleted','guest_authoritative_deleted','guest_database_only_deleted','expired_guest_deleted')
                  AND d.id>a.id AND d.occurred_at>=a.occurred_at) END AS deletion_after,
              CASE WHEN $3::int IS NULL THEN NULL ELSE EXISTS(SELECT 1 FROM public.registrations r WHERE r.id=$3::int) END AS registration_exists
              FROM public.admin_audit_log a WHERE a.id=$1::bigint AND a.actor_type='authentik_user' AND a.actor_id=$2
                AND a.target_type='registration' AND a.result='success' AND a.action IN ('router_import_preview','router_import_confirmed')`,
              [row.id, actor, target !== null && validId(target) ? target : null]);
            const facts = probe.rows[0];
            if (probe.rows.length !== 1 || facts?.metadata_type !== 'object' || facts.metadata_empty !== true ||
                typeof facts.linked_import_completion !== 'boolean' ||
                ![true,false,null].includes(facts.deletion_after) || ![true,false,null].includes(facts.registration_exists) ||
                (target !== null && validId(target) && (typeof facts.deletion_after !== 'boolean' || typeof facts.registration_exists !== 'boolean'))) fail('ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE');
            storedJobEvidence = { metadataType: facts.metadata_type, metadataEmpty: facts.metadata_empty,
              linkedImportCompletion: facts.linked_import_completion, deletionAfter: facts.deletion_after, registrationExists: facts.registration_exists };
          }
          return { id: row.id, registrationId: target !== null && validId(target) ? target : null,
            status: 'invalid' as const, observedAt: now(), errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID',
            validationIssues: importValidationIssues(row, actor), inventoryChecked: false,
            storedJobEvidence,
            executionMarkerPresent: metadata ? ['startedAt','claimFingerprint','leaseUntil'].some(key => Object.hasOwn(metadata, key)) : null,
            registrationPresent: null, deviceReferencePresent: null, loginReferencePresent: null,
            completionRecordPresent: null, matchingCompletionRecordPresent: null,
            assessment: 'invalid_stored_job' as const, canRetry: false, canConfirm: false };
        }
        const plan = row.metadata_json.plan;
        const evidence = await query(client, `SELECT
          EXISTS(SELECT 1 FROM public.registrations WHERE id=$1) AS registration_present,
          EXISTS(SELECT 1 FROM public.registration_devices WHERE registration_id=$1 OR id=ANY($2::int[])) AS device_reference_present,
          EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$1 OR device_id=ANY($2::int[]) OR mikrotik_username=ANY($3::text[])) AS login_reference_present,
          EXISTS(SELECT 1 FROM public.admin_audit_log WHERE action='router_import_completed' AND target_type='registration' AND target_id=$1::text AND metadata_json->>'approvalId'=$4) AS completion_record_present,
          EXISTS(SELECT 1 FROM public.admin_audit_log WHERE actor_type='authentik_user' AND actor_id=$5 AND action='router_import_completed' AND result='success' AND target_type='registration' AND target_id=$1::text AND metadata_json->>'approvalId'=$4 AND metadata_json->>'digest'=$6) AS matching_completion_record_present`,
          [plan.registrationId, plan.targets.map(target => Number(target.username.split('-')[2])), plan.targets.map(target => target.username), row.id, actor, plan.digest]);
        const facts = evidence.rows[0];
        const keys = ['registration_present','device_reference_present','login_reference_present','completion_record_present','matching_completion_record_present'];
        if (!facts || keys.some(key => typeof facts[key] !== 'boolean')) fail('ROUTER_IMPORT_DIAGNOSIS_UNAVAILABLE');
        const metadata = row.metadata_json as unknown as Record<string, unknown>;
        const allowedErrors = new Set(['ROUTER_IMPORT_WORKER_PLAN_INVALID','ROUTER_IMPORT_WORKER_INTERRUPTED_OR_EXPIRED','ROUTER_IMPORT_EXECUTION_UNCONFIRMED']);
        const errorCode = typeof metadata.errorCode === 'string' && allowedErrors.has(metadata.errorCode) ? metadata.errorCode : null;
        const executionMarkerPresent = ['startedAt','claimFingerprint','leaseUntil'].some(key => Object.hasOwn(metadata, key));
        const inventoryPresent = facts.registration_present || facts.device_reference_present || facts.login_reference_present;
        const assessment = facts.completion_record_present ? 'completion_record_requires_verification'
          : row.metadata_json.state === 'needs_review' && row.action === 'router_import_confirmed' && errorCode === 'ROUTER_IMPORT_WORKER_PLAN_INVALID' && !executionMarkerPresent && !inventoryPresent ? 'rejected_before_execution_no_inventory_observed'
          : 'manual_review_required';
        return { id: row.id, registrationId: plan.registrationId, status: publicJob(row).status, observedAt: now(), errorCode,
          executionMarkerPresent, registrationPresent: facts.registration_present, deviceReferencePresent: facts.device_reference_present,
          loginReferencePresent: facts.login_reference_present, completionRecordPresent: facts.completion_record_present,
          matchingCompletionRecordPresent: facts.matching_completion_record_present, assessment, canRetry: false };
      });
    },
    async closeRejected(actor: string, input: { id: string; digest: string; confirmed: boolean }) {
      checkActor(actor);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || input.confirmed !== true) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
      return transaction(async client => {
        const candidate = await record(client, actor, { id: input.id });
        if (!candidate) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        await lock(client, candidate.metadata_json.plan.registrationId);
        const row = await record(client, actor, { id: input.id }, true);
        if (!row) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        const plan = row.metadata_json.plan, metadata = row.metadata_json as unknown as Record<string, unknown>;
        if (plan.digest !== input.digest) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
        if (row.action === 'router_import_confirmed' && metadata.state === 'cancelled' && metadata.reviewResolution === 'rejected_before_execution') return publicJob(row);
        if (row.action !== 'router_import_confirmed' || metadata.state !== 'needs_review' || metadata.errorCode !== 'ROUTER_IMPORT_WORKER_PLAN_INVALID' || ['startedAt','claimFingerprint','leaseUntil'].some(key => Object.hasOwn(metadata, key))) fail('ROUTER_IMPORT_PLAN_CHANGED');
        const saved = await query(client, `UPDATE public.admin_audit_log a
          SET metadata_json=a.metadata_json||jsonb_build_object('state','cancelled','reviewResolution','rejected_before_execution','reviewClosedAt',$7::bigint)
          WHERE a.id=$1::bigint AND a.actor_type='authentik_user' AND a.actor_id=$2 AND a.action='router_import_confirmed' AND a.result='success'
            AND a.target_type='registration' AND a.target_id=$3::text AND a.metadata_json->'plan'->>'digest'=$4
            AND a.metadata_json->>'state'='needs_review' AND a.metadata_json->>'errorCode'='ROUTER_IMPORT_WORKER_PLAN_INVALID'
            AND NOT(a.metadata_json ?| ARRAY['startedAt','claimFingerprint','leaseUntil'])
            AND NOT EXISTS(SELECT 1 FROM public.registrations WHERE id=$3::int)
            AND NOT EXISTS(SELECT 1 FROM public.registration_devices WHERE registration_id=$3::int OR id=ANY($5::int[]))
            AND NOT EXISTS(SELECT 1 FROM public.hotspot_logins WHERE registration_id=$3::int OR device_id=ANY($5::int[]) OR mikrotik_username=ANY($6::text[]))
            AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log receipt WHERE receipt.action='router_import_completed' AND receipt.target_type='registration' AND receipt.target_id=$3::text AND receipt.metadata_json->>'approvalId'=$1::text)
            AND NOT EXISTS(SELECT 1 FROM public.admin_audit_log other WHERE other.id<>a.id AND other.target_type='registration' AND other.target_id=$3::text AND other.action IN ('router_import_confirmed','router_maintenance_confirmed') AND other.metadata_json->>'state' IN ('execution_pending','executing','needs_review'))
          RETURNING a.id`, [row.id, actor, String(plan.registrationId), plan.digest, plan.targets.map(target => Number(target.username.split('-')[2])), plan.targets.map(target => target.username), now()]);
        if (saved.rows.length !== 1) fail('ROUTER_IMPORT_PLAN_CHANGED');
        const audit = await query(client, `INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('authentik_user',$1,'router_import_review_closed','registration',$2,'success',$3::jsonb) RETURNING id`,
          [actor, String(plan.registrationId), JSON.stringify({ approvalId: row.id, digest: plan.digest, reason: 'rejected_before_execution', guestDataChanged: false, routerChanged: false })]);
        if (audit.rows.length !== 1) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        const closed = await record(client, actor, { id: row.id });
        if (!closed || closed.metadata_json.state !== 'cancelled') fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        return publicJob(closed);
      });
    },
    async get(actor: string, selection: { id?: string; requestId?: string } = {}) {
      checkActor(actor);
      if (selection.id !== undefined && !recordId(selection.id) || selection.requestId !== undefined && !requestId(selection.requestId) || selection.id !== undefined && selection.requestId !== undefined) fail('ROUTER_IMPORT_SELECTION_INVALID');
      const normalized = selection.requestId ? { requestId: selection.requestId.toLowerCase() } : selection;
      return transaction(async client => {
        const row = await record(client, actor, normalized, false, true, normalized.id === undefined && normalized.requestId === undefined);
        if (!row) return null;
        try { return publicJob(validate(row, actor)); }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'ROUTER_IMPORT_STORED_JOB_INVALID') throw error;
          if (!recordId(row.id) || row.actor_id !== actor) throw error;
          const target = typeof row.target_id === 'string' && /^[1-9][0-9]*$/.test(row.target_id) ? Number(row.target_id) : null;
          return { id: row.id, registrationId: target !== null && validId(target) ? target : null,
            status: 'invalid' as const, canConfirm: false as const, canRetry: false as const,
            errorCode: 'ROUTER_IMPORT_STORED_JOB_INVALID' as const };
        }
      });
    },
    async preview(actor: string, input: { requestId: string; registrationId: number }) {
      checkActor(actor);
      if (!input || !requestId(input.requestId) || !validId(input.registrationId)) fail('ROUTER_IMPORT_SELECTION_INVALID');
      const key = input.requestId.toLowerCase();
      return transaction(async client => {
        await lock(client, input.registrationId);
        const requestLock = await query(client, "SELECT pg_try_advisory_xact_lock(hashtext('router-import-request'),hashtext($1)) AS locked", [actor + ':' + key]);
        if (requestLock.rows[0]?.locked !== true) fail('ROUTER_IMPORT_LOCK_BUSY');
        const previous = await record(client, actor, { requestId: key });
        if (previous) { if (previous.metadata_json.plan.registrationId !== input.registrationId) fail('ROUTER_IMPORT_REQUEST_REUSED'); return publicJob(previous); }
        const plan = await build(client, actor, input.registrationId);
        const metadata = { schemaVersion: 1, requestId: key, state: 'awaiting_confirmation', plan };
        const saved = await query(client, `INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
          VALUES('authentik_user',$1,'router_import_preview','registration',$2,'success',$3::jsonb) RETURNING id::text`, [actor, String(input.registrationId), JSON.stringify(metadata)]);
        if (saved.rows.length !== 1) fail('ROUTER_IMPORT_PREVIEW_UNCONFIRMED');
        const row = await record(client, actor, { id: saved.rows[0].id });
        if (!row) fail('ROUTER_IMPORT_PREVIEW_UNCONFIRMED');
        return publicJob(row);
      });
    },
    async confirm(actor: string, input: { id: string; digest: string; confirmationText: string; confirmed: boolean }) {
      checkActor(actor);
      if (!input || !recordId(input.id) || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest) || typeof input.confirmationText !== 'string' || input.confirmed !== true) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
      if (options.executionEnabled !== true) fail('ROUTER_IMPORT_EXECUTOR_UNAVAILABLE');
      return transaction(async client => {
        const candidate = await record(client, actor, { id: input.id });
        if (!candidate) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        await lock(client, candidate.metadata_json.plan.registrationId);
        const row = await record(client, actor, { id: input.id }, true);
        if (!row) fail('ROUTER_IMPORT_PREVIEW_NOT_FOUND');
        const plan = row.metadata_json.plan;
        if (plan.digest !== input.digest || plan.confirmationText !== input.confirmationText) fail('ROUTER_IMPORT_CONFIRMATION_INVALID');
        if (row.action === 'router_import_confirmed') return publicJob(row);
        if (plan.confirmationText !== confirmation(plan.registrationId, plan.targets.length)) fail('ROUTER_IMPORT_PLAN_CHANGED');
        if (row.metadata_json.state !== 'awaiting_confirmation' || plan.createdAt > now() || plan.expiresAt <= now()) fail('ROUTER_IMPORT_PLAN_CHANGED');
        const fresh = await build(client, actor, plan.registrationId);
        if (JSON.stringify(fresh.targets.map(target => [target.username, target.routerId])) !== JSON.stringify(plan.targets.map(target => [target.username, target.routerId]))) fail('ROUTER_IMPORT_PLAN_CHANGED');
        const saved = await query(client, `UPDATE public.admin_audit_log SET action='router_import_confirmed',
          metadata_json=metadata_json||jsonb_build_object('state','execution_pending','confirmedAt',$3::bigint)
          WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2 AND action='router_import_preview'
            AND metadata_json->>'state'='awaiting_confirmation' AND metadata_json->'plan'->>'digest'=$4
            AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000 RETURNING id`, [input.id, actor, now(), input.digest]);
        if (saved.rows.length !== 1) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        const result = await record(client, actor, { id: input.id });
        if (!result) fail('ROUTER_IMPORT_CONFIRMATION_UNCONFIRMED');
        return publicJob(result);
      });
    }
  });
}
