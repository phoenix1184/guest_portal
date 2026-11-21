async function runBatchRegressions(t: import('node:test').TestContext): Promise<void> {
    await t.test('REGRESSION 503: database-only batch survives worker redaction and replay', async () => {
      await withFixture('delete_database', async f => {
        const module = await import(new URL('../../../../admin-test-artifacts/admin-prod-src-router-maintenance-store.js', import.meta.url).href);
        const store = module.createRouterMaintenanceStore({ pool: port, executionEnabled: true });
        const input = { requestId: randomUUID(), action: 'delete_database', registrationIds: [f.registrationId] }, batch = await store.previewBatch(f.actor, input);
        await f.client.query("UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('privateFixture','REMOVE_ME') WHERE id=$1::bigint", [batch.id]);
        const body = approval(batch); await store.confirmBatch(f.actor, body); await f.pending(batch.jobs[0].id);
        const accounts = structuredClone([...f.accounts]), worker = f.worker();
        try { assert.equal(await worker.runOnce(), true); } finally { await worker.stop(); }
        const finished = await store.getBatch(f.actor, batch.id); assert.equal(finished.confirmed, true); assert.equal(finished.canConfirm, false); assert.equal(finished.jobs[0].status, 'succeeded');
        assert.deepEqual(await f.guest(), { registration: null, devices: [], logins: [] }); assert.deepEqual([...f.accounts], accounts); assert.equal(f.state.creates, 0);
        const parent = await f.metadata(batch.id); assert.deepEqual(Object.keys(parent).sort(), ['action','childIds','registrationIds','requestId','schemaVersion'].sort()); assert.equal(parent.requestId, input.requestId); assert.deepEqual(parent.childIds, [batch.jobs[0].id]);
        assert.equal(await store.getBatch('foreign-' + randomUUID(), batch.id), null);
        const audits = async () => (await f.client.query('SELECT id::text,action,metadata_json FROM public.admin_audit_log WHERE actor_id=$1 ORDER BY id', [f.actor])).rows, beforeReplay = await audits();
        assert.deepEqual(await store.confirmBatch(f.actor, body), finished); const restarted = f.worker(); try { assert.equal(await restarted.runOnce(), false); } finally { await restarted.stop(); } assert.deepEqual(await audits(), beforeReplay); assert.deepEqual([...f.accounts], accounts);
      });
    });
    for (const changed of [false, true]) await t.test('REGRESSION 409: import batch JSONB identities / changed=' + changed, async () => {
      await withFixture('adopt_router', async f => {
        const module = await import(new URL('../../../../admin-test-artifacts/admin-prod-src-router-import-store.js', import.meta.url).href);
        await f.client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [f.registrationId]); await f.client.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [f.registrationId]); await f.client.query('DELETE FROM public.registrations WHERE id=$1', [f.registrationId]); await f.evidence();
        const store = module.createRouterImportStore({ pool: port, executionEnabled: true }), batch = await store.previewBatch(f.actor, { requestId: randomUUID(), registrationIds: [f.registrationId] }), body = approval(batch);
        const child = (await f.client.query('SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint', [batch.jobs[0].id])).rows[0].metadata_json;
        assert.deepEqual(child.plan.targets.map((target: { username: string; routerId: string }) => [target.username, target.routerId]), [[f.username, '*31']]);
        assert.notEqual(JSON.stringify(child.plan.targets), JSON.stringify([{ username: f.username, routerId: '*31' }]), 'Real JSONB key ordering must exercise the former object-string comparison bug');
        await assert.rejects(store.confirm(f.actor, approval(batch.jobs[0])), /ROUTER_IMPORT_BATCH_CHILD_OWNED/);
        assert.equal(await store.getBatch('foreign-' + randomUUID(), { id: batch.id }), null);
        if (changed) { f.accounts.set(f.username, { ...f.accounts.get(f.username)!, id: '*32' }); await f.evidence(); await assert.rejects(store.confirmBatch(f.actor, body), /ROUTER_IMPORT_PLAN_CHANGED/); assert.equal((await store.getBatch(f.actor, { id: batch.id })).confirmed, false); assert.equal((await f.metadata(batch.jobs[0].id)).state, 'awaiting_confirmation'); }
        else { const accepted = await store.confirmBatch(f.actor, body); assert.equal(accepted.confirmed, true); assert.equal(accepted.jobs[0].status, 'execution_pending'); const saved = await f.metadata(batch.jobs[0].id); assert.deepEqual(await store.confirmBatch(f.actor, body), accepted); assert.deepEqual(await f.metadata(batch.jobs[0].id), saved); }
        assert.deepEqual(await f.guest(), { registration: null, devices: [], logins: [] }); assert.equal(f.state.creates, 0);
        await f.client.query("UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','cancelled') WHERE id=$1::bigint AND metadata_json->>'state'='execution_pending'", [batch.jobs[0].id]);
      });
    });
}
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { encryptCredential } from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';
import { assertTestModeContract, readAppEnv } from '../../../prod/src/lib/prod-src-lib-app-mode.js';
import { createPortalRouterMaintenance } from '../../../prod/src/lib/prod-src-lib-router-maintenance-runtime.js';
import type { RestoredRouterAccount } from '../../../prod/src/lib/prod-src-lib-router-access-restoration.js';
import { createRouterOrphanCleanup } from '../../../prod/src/lib/prod-src-lib-router-orphan-cleanup.js';

type Action = 'adopt_router' | 'restore_router' | 'delete_database';
type Input = { requestId: string; action: Action; registrationId: number };
type Job = { id: string; digest: string; confirmationText: string; status: string };
type Approval = { id: string; digest: string; confirmationText: string; confirmed: boolean };
type Port = { connect(): Promise<PoolClient> };
type Store = {
  preview(actor: string, input: Input): Promise<Job>;
  confirm(actor: string, input: Approval): Promise<Job>;
  cancel(actor: string, id: string): Promise<Job>;
  get(actor: string, selection: { id: string }): Promise<Job | null>;
};
type Snapshot = Record<'users' | 'sessions' | 'cookies', Array<{ id: string; username: string }>>;
type RuntimeOptions = Parameters<typeof createPortalRouterMaintenance>[0];
let createStore: (options: { pool: Port; executionEnabled: boolean }) => Store;
let compare: (references: Array<Record<string, unknown>>, snapshot: Snapshot) => { state: string };
const approval = (job: Job): Approval => ({ id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true });

async function take(): Promise<PoolClient> {
  assert.equal(readAppEnv(), 'test');
  const contract = assertTestModeContract();
  assert.equal(contract.host, process.env.TEST_EXPECTED_POSTGRES_HOST);
  assert.equal(contract.database, 'guest_portal_test');
  assert.equal(contract.user, 'guest_portal_test_runner');
  const client = await pool.connect();
  try {
    const row = (await client.query('SELECT current_database() AS db,current_user AS role')).rows[0];
    assert.equal(row.db, 'guest_portal_test');
    assert.equal(row.role, 'guest_portal_test_runner');
    await client.query("SET statement_timeout='12s'");
    await client.query("SET lock_timeout='3s'");
    return client;
  } catch (error) { client.release(true); throw error; }
}
const port: Port = { connect: take };

async function loadArtifacts(): Promise<void> {
  const root = new URL('../../../../admin-test-artifacts/', import.meta.url);
  // Docker compiles these artifacts from the current Admin source context.
  const required = [
    'admin-prod-src-router-maintenance-store.js',
    'admin-prod-src-router-maintenance-plan.js',
    'admin-prod-src-router-maintenance-state.js',
    'admin-prod-src-router-reconciliation.js'
  ] as const;
  for (const name of required) {
    assert.ok((await readFile(new URL(name, root))).byteLength > 0, 'Missing or empty Admin test artifact: ' + name);
  }
  const store = await import(new URL('admin-prod-src-router-maintenance-store.js', root).href);
  const reconciliation = await import(new URL('admin-prod-src-router-reconciliation.js', root).href);
  assert.equal(typeof store.createRouterMaintenanceStore, 'function');
  assert.equal(typeof reconciliation.compareRouterState, 'function');
  createStore = store.createRouterMaintenanceStore;
  compare = reconciliation.compareRouterState;
}

async function fixture(action: Action) {
  const client = await take();
  const actor = 'maintenance-db-' + randomUUID();
  const password = randomBytes(24).toString('base64url');
  const encrypted = encryptCredential(password);
  const deadline = new Date(Date.now() + 86400000);
  let registrationId = 0;
  const deviceIds: number[] = [];
  let username = '';
  try {
    await client.query('BEGIN');
    registrationId = (await client.query(`INSERT INTO public.registrations(email,status,verified_at,expires_at)
      VALUES($1,'verified',clock_timestamp(),$2) RETURNING id`, [actor + '@example.invalid', deadline])).rows[0].id;
    for (const kind of ['initial', 'additional']) {
      const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
      deviceIds.push((await client.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type,verified_at)
        VALUES($1,$2,'verified',$3,clock_timestamp()) RETURNING id`, [registrationId, mac, kind])).rows[0].id);
    }
    username = `guest-${registrationId}-${deviceIds[0]}-${randomUUID().slice(0, 8)}`;
    await client.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,
      password_ciphertext,password_iv,password_tag,profile,active,starts_at,ends_at)
      VALUES($1,$2,$3,'*10',$4,$5,$6,'day',true,clock_timestamp(),$7)`,
    [registrationId, deviceIds[0], username, encrypted.ciphertext, encrypted.iv, encrypted.tag, deadline]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined); client.release(true); throw error;
  }
  const store = createStore({ pool: port, executionEnabled: true });
  const input: Input = { action, registrationId, requestId: randomUUID() };
  const accounts = new Map<string, RestoredRouterAccount>();
  accounts.set('infrastructure-fixture', { id: '*AA', username: 'infrastructure-fixture', profile: 'day', limitUptimeSeconds: 3600 });
  if (action !== 'restore_router') accounts.set(username, { id: '*31', username, profile: 'day', limitUptimeSeconds: 3600 });
  const state = { creates: 0, snapshots: 0, decrypts: 0, loseResponse: false, expiryMode: 'valid' as 'valid' | 'missing' | 'different', approvalId: '', failures: [] as string[] };
  const snapshot = async (signal: AbortSignal): Promise<Snapshot> => {
    signal.throwIfAborted(); state.snapshots++;
    return { users: [...accounts.values()].map(({ id, username }) => ({ id, username })), sessions: [], cookies: [] };
  };
  async function evidence(state?: 'needs_review' | 'in_progress'): Promise<void> {
    const report = compare([{ registrationId, deviceId: deviceIds[0], username, userId: '*10', expectedPresence: 'present' }],
      await snapshot(new AbortController().signal));
    await client.query(`WITH stamp AS (SELECT clock_timestamp() AS at)
      INSERT INTO public.router_reconciliation_jobs(id,requested_by,requested_at,status,attempt_count,started_at,completed_at,result_json)
      SELECT $1,$2,stamp.at,'succeeded',1,stamp.at,stamp.at,$3::jsonb FROM stamp`,
    [randomUUID(), actor, JSON.stringify({ state: state ?? report.state, checking: false, checkedAt: Date.now(), report, observations: [] })]);
  }
  async function guest() {
    return (await client.query(`SELECT jsonb_build_object(
      'registration',(SELECT to_jsonb(r) FROM public.registrations r WHERE r.id=$1),
      'devices',(SELECT COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id),'[]'::jsonb) FROM public.registration_devices d WHERE d.registration_id=$1),
      'logins',(SELECT COALESCE(jsonb_agg(to_jsonb(h) ORDER BY h.id),'[]'::jsonb) FROM public.hotspot_logins h WHERE h.registration_id=$1)) AS value`,
    [registrationId])).rows[0].value;
  }
  async function pending(id?: string): Promise<void> {
    const rows = (await client.query(`SELECT id::text FROM public.admin_audit_log
      WHERE actor_type='authentik_user' AND target_type='registration' AND action='router_maintenance_confirmed'
      AND result='success' AND metadata_json->>'schemaVersion'='1'
      AND metadata_json->>'state' IN ('execution_pending','executing') ORDER BY id`)).rows;
    assert.deepEqual(rows.map(row => row.id), id ? [id] : [], 'Refuse to process unrelated maintenance work');
  }
  async function metadata(id: string) {
    const rows = (await client.query(`SELECT metadata_json FROM public.admin_audit_log
      WHERE id=$1::bigint AND actor_id=$2 AND target_type='registration' AND target_id=$3`, [id, actor, String(registrationId)])).rows;
    assert.equal(rows.length, 1); return rows[0].metadata_json;
  }
  function worker(workerPort: Port = port) {
    const restoration: RuntimeOptions['restoration'] = {
      decrypt: value => { state.decrypts++; assert.deepEqual(value, encrypted); return password; },
      lookup: async (name, signal) => { signal.throwIfAborted(); const found = accounts.get(name); return found ? [structuredClone(found)] : []; },
      create: async (value, signal) => {
        signal.throwIfAborted();
        assert.equal(value.username, username); assert.equal(value.password, password);
        assert.equal(value.profile, 'day'); assert.equal(accounts.has(username), false);
        assert.equal(value.comment, `guest-maintenance:${state.approvalId}:${deviceIds[0]} | gp-expiry-v1=${deadline.toISOString()}`);
        assert.match(value.limitUptime, /^[1-9][0-9]*s$/);
        const seconds = Number(value.limitUptime.slice(0, -1));
        assert.ok(seconds <= Math.ceil((deadline.getTime() - Date.now()) / 1000) + 1);
        state.creates++;
        const expiresAt = state.expiryMode === 'missing' ? null : new Date(deadline.getTime() + (state.expiryMode === 'different' ? 1000 : 0)).toISOString();
        const account: RestoredRouterAccount = { id: '*51', username, profile: 'day', limitUptimeSeconds: seconds, expiresAt };
        accounts.set(username, account);
        if (state.loseResponse) throw new Error('SIMULATED_RESPONSE_LOST_AFTER_CREATE');
        return structuredClone(account);
      }
    };
    return createPortalRouterMaintenance({ pool: workerPort as unknown as RuntimeOptions['pool'], enabled: true, snapshot, restoration,
      onFailure: phase => { state.failures.push(phase); } });
  }
  async function close(): Promise<void> {
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object(
        'state','needs_review','errorCode','TEST_FIXTURE_RETIRED','completedAt',floor(extract(epoch FROM clock_timestamp())*1000))
        WHERE actor_type='authentik_user' AND actor_id=$1 AND target_type='registration' AND target_id=$2
        AND action='router_maintenance_confirmed' AND metadata_json->>'state' IN ('execution_pending','executing')`, [actor, String(registrationId)]);
      await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [registrationId]);
      await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
      await client.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
      await client.query('COMMIT');
    } catch (error) { discard = true; await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(discard); }
  }
  return { actor, input, store, client, registrationId, deviceIds, username, accounts, state, evidence, guest, pending, metadata, worker, close };
}

async function withFixture(action: Action, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>): Promise<void> {
  const f = await fixture(action);
  try { await f.pending(); await f.evidence(); await run(f); } finally { await f.close(); }
}

test('Router maintenance PostgreSQL: sequential store and worker integration', { concurrency: false, timeout: 300000 }, async t => {
  try {
    const client = await take();
    try {
      const locked = (await client.query("SELECT pg_try_advisory_lock(hashtext('guest-portal-db-test-suite')) AS acquired")).rows[0].acquired;
      if (locked) await client.query("SELECT pg_advisory_unlock(hashtext('guest-portal-db-test-suite'))");
      assert.equal(locked, false, 'Run only through the guarded DB-suite coordinator');
    } finally { client.release(); }
    await loadArtifacts();
    await runBatchRegressions(t);
    await t.test('router-only version 2 preview round-trips through PostgreSQL and rejects invalid bindings', async () => {
      await withFixture('adopt_router', async f => {
        const jobId = randomUUID(), claim = randomUUID();
        const before = await f.guest();
        const cleanup = createRouterOrphanCleanup({
          pool: port as unknown as RuntimeOptions['pool'],
          transport: {
            async snapshot() { return { users: [...f.accounts.values()].map(({ id, username }) => ({ id, username })), sessions: [], cookies: [] }; },
            async remove() { throw new Error('PREVIEW_TEST_MUST_NOT_DELETE'); }
          },
          async audit() { throw new Error('PREVIEW_TEST_MUST_NOT_EXECUTE'); }
        });
        await f.client.query('INSERT INTO public.router_cleanup_jobs(id,requested_by,target_username) VALUES($1,$2,$3)', [jobId, f.actor, f.username]);
        try {
          await f.client.query("UPDATE public.router_cleanup_jobs SET status='preview_running',claim_token=$2,lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1", [jobId, claim]);
          const plan = await cleanup.preview(f.actor, f.username);
          assert.equal(plan.version, 2); assert.match(plan.databaseDigest, /^[a-f0-9]{64}$/);
          const save = (value: unknown) => f.client.query(
            "UPDATE public.router_cleanup_jobs SET status='awaiting_confirmation',plan_json=$2::jsonb,plan_digest=$3,plan_expires_at=to_timestamp(($2::jsonb->>'createdAt')::double precision/1000)+interval '2 minutes',claim_token=NULL,lease_until=NULL WHERE id=$1 AND status='preview_running' AND claim_token=$4 RETURNING id", [jobId, JSON.stringify(value), plan.digest, claim]);
          for (const kind of ['missing-binding', 'invalid-binding', 'unknown-version']) {
            const invalid: Record<string, unknown> = { ...plan };
            if (kind === 'missing-binding') delete invalid.databaseDigest;
            if (kind === 'invalid-binding') invalid.databaseDigest = 'invalid';
            if (kind === 'unknown-version') invalid.version = 3;
            await assert.rejects(save(invalid), (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === '23514');
            const unchanged = (await f.client.query('SELECT status,plan_json FROM public.router_cleanup_jobs WHERE id=$1', [jobId])).rows[0];
            assert.equal(unchanged.status, 'preview_running');
            assert.equal(unchanged.plan_json, null);
          }
          assert.equal((await save(plan)).rows.length, 1);
          const stored = (await f.client.query('SELECT status,plan_json,confirmed_at FROM public.router_cleanup_jobs WHERE id=$1', [jobId])).rows[0];
          assert.equal(stored.status, 'awaiting_confirmation');
          assert.deepEqual(stored.plan_json, plan); assert.equal(stored.confirmed_at, null);
          assert.deepEqual(await f.guest(), before);
          assert.equal(f.state.creates, 0);
        } finally {
          await f.client.query("UPDATE public.router_cleanup_jobs SET status=CASE WHEN status='preview_running' THEN 'failed' ELSE 'cancelled' END,completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL,error_code=CASE WHEN status='preview_running' THEN 'PREVIEW_FAILED' ELSE NULL END WHERE id=$1 AND status IN ('preview_pending','preview_running','awaiting_confirmation')", [jobId]);
        }
      });
    });
    for (const scenario of ['replay', 'owner', 'cancel', 'lock', 'rollback'] as const) {
      await t.test('Cleanup batch PostgreSQL: ' + scenario, async () => {
        await withFixture('adopt_router', async f => {
          const module = await import(new URL('../../../../admin-test-artifacts/admin-prod-src-router-cleanup-batch-store.js', import.meta.url).href);
          type Receipt = { id: string; status: string; canConfirm: boolean; jobs: Array<{ id: string; status: string }> };
          type BatchStore = {
            previewBatch(actor: string, input: { requestId: string; targets: Array<{ kind: 'router'; username: string }> }): Promise<Receipt>;
            getBatch(actor: string, lookup: { id: string }): Promise<Receipt | null>;
            cancelBatch(actor: string, input: { id: string; confirmed: boolean }): Promise<Receipt>;
          };
          const make = (connection: Port = port): BatchStore => module.createRouterCleanupBatchStore({ pool: connection, executionEnabled: true });
          const store = make(), input = { requestId: randomUUID(), targets: [
            { kind: 'router' as const, username: f.username },
            { kind: 'router' as const, username: `guest-${f.registrationId}-${f.deviceIds[1]}-${randomUUID().slice(0, 8)}` }
          ] };
          const rows = async () => (await f.client.query('SELECT id,status,confirmed_digest FROM public.router_cleanup_jobs WHERE requested_by=$1 ORDER BY id', [f.actor])).rows;
          const audits = async () => (await f.client.query('SELECT id::text,metadata_json FROM public.admin_audit_log WHERE actor_id=$1 ORDER BY id', [f.actor])).rows;
          const before = await f.guest(); let receipt: Receipt | undefined;
          try {
            if (scenario === 'lock') {
              await f.client.query('BEGIN');
              try {
                await f.client.query('SELECT pg_advisory_xact_lock($1::bigint)', [f.registrationId]);
                await assert.rejects(store.previewBatch(f.actor, input), /CLEANUP_BATCH_OPERATION_IN_PROGRESS/);
              } finally { await f.client.query('ROLLBACK'); }
              assert.deepEqual(await rows(), []);
            } else if (scenario === 'rollback') {
              const auditBefore = await audits();
              const failing: Port = { async connect() {
                const client = await take();
                return new Proxy(client, { get(target, key, receiver) {
                  if (key === 'query') return async (command: import('pg').QueryConfig) => {
                    const result = await target.query(command);
                    if (command.text.startsWith('INSERT INTO public.admin_audit_log')) await target.query('SELECT 1/0');
                    return result;
                  };
                  const value = Reflect.get(target, key, receiver); return typeof value === 'function' ? value.bind(target) : value;
                } });
              } };
              await assert.rejects(make(failing).previewBatch(f.actor, input), (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === '22012');
              assert.deepEqual(await rows(), []); assert.deepEqual(await audits(), auditBefore);
            } else {
              receipt = await store.previewBatch(f.actor, input);
              assert.equal(receipt.jobs.length, 2); assert.equal(receipt.canConfirm, false);
              assert.ok(receipt.jobs.every(job => job.status === 'preview_pending'));
              const stored = await rows(), audit = await audits();
              if (scenario === 'replay') assert.deepEqual(await store.previewBatch(f.actor, input), receipt);
              if (scenario === 'owner') { assert.equal(await store.getBatch('foreign-' + randomUUID(), { id: receipt.id }), null); await assert.rejects(store.cancelBatch('foreign-' + randomUUID(), { id: receipt.id, confirmed: true }), /CLEANUP_BATCH_NOT_FOUND/); }
              if (scenario !== 'cancel') { assert.deepEqual(await store.getBatch(f.actor, { id: receipt.id }), receipt); assert.deepEqual(await rows(), stored); assert.deepEqual(await audits(), audit); }
              const cancelled = await store.cancelBatch(f.actor, { id: receipt.id, confirmed: true });
              assert.equal(cancelled.status, 'cancelled'); assert.ok(cancelled.jobs.every(job => job.status === 'cancelled'));
              assert.deepEqual(await store.cancelBatch(f.actor, { id: receipt.id, confirmed: true }), cancelled);
            }
            assert.deepEqual(await f.guest(), before); assert.equal(f.state.creates, 0);
          } finally { if (receipt) await store.cancelBatch(f.actor, { id: receipt.id, confirmed: true }); }
        });
      });
    }
    for (const scenario of ['confirm-replay', 'database-changed', 'confirm-rollback'] as const) {
      await t.test('Cleanup batch confirmation PostgreSQL: ' + scenario, async () => {
        await withFixture('adopt_router', async f => {
          const module = await import(new URL('../../../../admin-test-artifacts/admin-prod-src-router-cleanup-batch-store.js', import.meta.url).href);
          type Receipt = { id: string; status: string; digest: string | null; confirmationText: string | null; canConfirm: boolean; jobs: Array<{ id: string; username: string; status: string }> };
          type Store = {
            previewBatch(actor: string, input: { requestId: string; targets: Array<{ kind: 'router'; username: string }> }): Promise<Receipt>;
            getBatch(actor: string, input: { id: string }): Promise<Receipt>;
            confirmBatch(actor: string, input: Approval): Promise<Receipt>;
          };
          const make = (connection: Port = port): Store => module.createRouterCleanupBatchStore({ pool: connection, executionEnabled: true });
          const second = `guest-${f.registrationId}-${f.deviceIds[1]}-${randomUUID().slice(0, 8)}`;
          await f.client.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,password_ciphertext,password_iv,password_tag,profile,active,starts_at,ends_at)
            SELECT registration_id,$2,$3,'*32',password_ciphertext,password_iv,password_tag,profile,active,starts_at,ends_at FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$4`, [f.registrationId, f.deviceIds[1], second, f.deviceIds[0]]);
          f.accounts.set(second, { id: '*32', username: second, profile: 'day', limitUptimeSeconds: 3600 });
          const store = make(), names = [f.username, second];
          const batch = await store.previewBatch(f.actor, { requestId: randomUUID(), targets: names.map(username => ({ kind: 'router', username })) });
          const cleanup = createRouterOrphanCleanup({ pool: port as unknown as RuntimeOptions['pool'], transport: {
            async snapshot() { return { users: [...f.accounts.values()].map(({ id, username }) => ({ id, username })), sessions: [], cookies: [] }; },
            async remove() { throw new Error('CONFIRMATION_TEST_MUST_NOT_DELETE'); }
          }, async audit() { throw new Error('CONFIRMATION_TEST_MUST_NOT_EXECUTE'); } });
          const ids = batch.jobs.map(job => job.id);
          const rows = async () => (await f.client.query('SELECT id,status,confirmed_digest,confirmed_at FROM public.router_cleanup_jobs WHERE id=ANY($1::uuid[]) ORDER BY id', [ids])).rows;
          const metadata = async () => (await f.client.query('SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint AND actor_id=$2', [batch.id, f.actor])).rows[0].metadata_json;
          try {
            for (const job of batch.jobs) {
              const claim = randomUUID();
              await f.client.query("UPDATE public.router_cleanup_jobs SET status='preview_running',claim_token=$2,lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1", [job.id, claim]);
              const plan = await cleanup.preview(f.actor, job.username);
              await f.client.query("UPDATE public.router_cleanup_jobs SET status='awaiting_confirmation',plan_json=$2::jsonb,plan_digest=$3,plan_expires_at=to_timestamp(($2::jsonb->>'createdAt')::double precision/1000)+interval '2 minutes',claim_token=NULL,lease_until=NULL WHERE id=$1 AND claim_token=$4", [job.id, JSON.stringify(plan), plan.digest, claim]);
            }
            const ready = await store.getBatch(f.actor, { id: batch.id });
            assert.equal(ready.canConfirm, true); assert.ok(ready.digest); assert.ok(ready.confirmationText);
            const input: Approval = { id: batch.id, digest: ready.digest!, confirmationText: ready.confirmationText!, confirmed: true };
            const before = await rows(), parentBefore = await metadata(), guestBefore = await f.guest();
            if (scenario === 'database-changed') {
              await f.client.query("UPDATE public.hotspot_logins SET mikrotik_user_id='*33' WHERE registration_id=$1 AND device_id=$2", [f.registrationId, f.deviceIds[0]]);
              await assert.rejects(store.confirmBatch(f.actor, input), /CLEANUP_BATCH_PLAN_CHANGED/);
            } else if (scenario === 'confirm-rollback') {
              let injected = 0;
              const failing: Port = { async connect() {
                const client = await take();
                return new Proxy(client, { get(target, key, receiver) {
                  if (key === 'query') return async (command: import('pg').QueryConfig) => {
                    const result = await target.query(command);
                    const text = typeof command === 'string' ? command : command.text;
                    if (text.startsWith('UPDATE public.admin_audit_log SET metadata_json=')) { injected++; await target.query('SELECT 1/0'); }
                    return result;
                  };
                  const value = Reflect.get(target, key, receiver); return typeof value === 'function' ? value.bind(target) : value;
                } });
              } };
              await assert.rejects(make(failing).confirmBatch(f.actor, input), (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === '22012');
              assert.equal(injected, 1);
            } else {
              const accepted = await store.confirmBatch(f.actor, input);
              assert.ok(accepted.jobs.every(job => job.status === 'execution_pending'));
              const confirmed = await rows(), parentConfirmed = await metadata();
              assert.ok(confirmed.every(row => row.confirmed_digest !== null && row.confirmed_at !== null));
              assert.deepEqual(await store.confirmBatch(f.actor, input), accepted);
              assert.deepEqual(await rows(), confirmed); assert.deepEqual(await metadata(), parentConfirmed);
              const runtime = await import('../../../prod/src/lib/prod-src-lib-router-reconciliation-runtime.js');
              const removals: string[] = [];
              const fetcher: typeof fetch = async (input, init) => {
                const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
                assert.equal(url.origin, 'http://router.test.invalid'); assert.equal(init?.method, 'POST');
                const body = JSON.parse(String(init?.body));
                if (url.pathname === '/rest/ip/hotspot/user/remove') {
                  assert.deepEqual(Object.keys(body), ['.id']);
                  const account = [...f.accounts.values()].find(value => value.id === body['.id']);
                  assert.ok(account); assert.ok(names.includes(account.username));
                  assert.equal(removals.includes(account.username), false);
                  removals.push(account.username); f.accounts.delete(account.username);
                  return new Response(null, { status: 204 });
                }
                assert.ok(['/rest/ip/hotspot/user/print', '/rest/ip/hotspot/active/print', '/rest/ip/hotspot/cookie/print'].includes(url.pathname));
                const values = url.pathname === '/rest/ip/hotspot/user/print'
                  ? [...f.accounts.values()].map(value => ({ '.id': value.id, name: value.username, comment: '' })) : [];
                return new Response(JSON.stringify(values), { headers: { 'Content-Type': 'application/json' } });
              };
              const worker = () => runtime.createPortalRouterReconciliation({ pool: port as unknown as Parameters<typeof runtime.createPortalRouterReconciliation>[0]['pool'],
                mikrotik: { baseUrl: 'http://router.test.invalid/rest', username: 'test-only', password: 'test-only', timeoutMs: 1000 },
                snapshotOptions: { fetcher, allowTestTransport: true } });
              const first = worker();
              try { assert.equal(await first.runOnce(), true); assert.equal(await first.runOnce(), true); }
              finally { await first.stop(); }
              assert.deepEqual([...removals].sort(), [...names].sort());
              assert.equal(f.accounts.get('infrastructure-fixture')?.id, '*AA');
              const finished = await store.getBatch(f.actor, { id: batch.id });
              assert.ok(finished.jobs.every(job => job.status === 'succeeded')); assert.equal(finished.canConfirm, false);
              const outcomes = (await f.client.query('SELECT result_json FROM public.router_cleanup_jobs WHERE id=ANY($1::uuid[])', [ids])).rows;
              assert.equal(outcomes.length, 2); assert.ok(outcomes.every(row => row.result_json.status === 'succeeded' && row.result_json.removed === 1));
              const auditBeforeRestart = (await f.client.query('SELECT id::text,action,metadata_json FROM public.admin_audit_log WHERE actor_id=$1 ORDER BY id', [f.actor])).rows;
              const restarted = worker();
              try { assert.equal(await restarted.runOnce(), false); }
              finally { await restarted.stop(); }
              assert.equal(removals.length, 2); assert.deepEqual(await store.confirmBatch(f.actor, input), finished);
              assert.deepEqual((await f.client.query('SELECT id::text,action,metadata_json FROM public.admin_audit_log WHERE actor_id=$1 ORDER BY id', [f.actor])).rows, auditBeforeRestart);
            }
            if (scenario !== 'confirm-replay') { assert.deepEqual(await rows(), before); assert.deepEqual(await metadata(), parentBefore); }
            if (scenario !== 'database-changed') assert.deepEqual(await f.guest(), guestBefore);
          } finally {
            await f.client.query("UPDATE public.router_cleanup_jobs SET status=CASE WHEN status='preview_running' THEN 'failed' ELSE 'cancelled' END,completed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL WHERE id=ANY($1::uuid[]) AND requested_by=$2 AND status IN ('preview_pending','preview_running','awaiting_confirmation','execution_pending')", [ids, f.actor]);
          }
        });
      });
    }
    for (const state of ['needs_review', 'in_progress'] as const) for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) {
      await t.test('completed mixed inventory preserves explicit approval / ' + state + ' / ' + action, async () => {
        await withFixture(action, async f => {
          const before = await f.guest(), accounts = structuredClone([...f.accounts]);
          await f.evidence(state);
          const job = await f.store.preview(f.actor, f.input);
          assert.equal(job.status, 'awaiting_confirmation');
          assert.deepEqual(await f.guest(), before);
          assert.equal((await f.metadata(job.id)).state, 'awaiting_confirmation');
          await f.store.confirm(f.actor, approval(job));
          assert.equal((await f.metadata(job.id)).state, 'execution_pending');
          assert.deepEqual(await f.guest(), before);
          assert.deepEqual([...f.accounts], accounts); assert.equal(f.state.creates, 0);
        });
      });
    }
    for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) {
      await t.test('needs_review on selected registration still blocks another intent / ' + action, async () => {
        await withFixture(action, async f => {
          const job = await f.store.preview(f.actor, f.input);
          await f.store.confirm(f.actor, approval(job));
          await f.client.query("UPDATE public.admin_audit_log SET metadata_json=jsonb_set(metadata_json,'{state}','\"needs_review\"'::jsonb) WHERE id=$1::bigint AND actor_id=$2", [job.id, f.actor]);
          const before = await f.guest();
          await f.evidence('needs_review');
          await assert.rejects(f.store.preview(f.actor, { ...f.input, requestId: randomUUID() }), /MAINTENANCE_OPERATION_IN_PROGRESS/);
          assert.deepEqual(await f.guest(), before);
          assert.equal((await f.metadata(job.id)).state, 'needs_review'); assert.equal(f.state.creates, 0);
        });
      });
    }
    for (const kind of ['checking', 'expired', 'incomplete', 'unknown']) {
      await t.test('needs_review inventory cannot bypass evidence checks / ' + kind, async () => {
        await withFixture('restore_router', async f => {
          await f.evidence('needs_review');
          const row = (await f.client.query('SELECT id,result_json FROM public.router_reconciliation_jobs WHERE requested_by=$1 ORDER BY requested_at DESC,id DESC LIMIT 1', [f.actor])).rows[0];
          const data = row.result_json;
          if (kind === 'checking') data.checking = true;
          if (kind === 'expired') data.checkedAt = Date.now() - 120001;
          if (kind === 'incomplete') delete data.report.rows[0].cookies;
          if (kind === 'unknown') data.state = 'unknown';
          if (kind === 'unknown') {
            const stored = (await f.client.query('SELECT result_json FROM public.router_reconciliation_jobs WHERE id=$1 AND requested_by=$2', [row.id, f.actor])).rows[0].result_json;
            const guestBefore = await f.guest();
            await assert.rejects(
              f.client.query('UPDATE public.router_reconciliation_jobs SET result_json=$2::jsonb WHERE id=$1 AND requested_by=$3', [row.id, JSON.stringify(data), f.actor]),
              (error: unknown) => !!error && typeof error === 'object' && 'code' in error &&
                error.code === '23514' && 'constraint' in error && error.constraint === 'router_reconciliation_jobs_result_json_check'
            );
            const after = (await f.client.query('SELECT result_json FROM public.router_reconciliation_jobs WHERE id=$1 AND requested_by=$2', [row.id, f.actor])).rows[0].result_json;
            assert.deepEqual(after, stored);
            assert.deepEqual(await f.guest(), guestBefore);
            assert.equal(f.state.creates, 0);
            return;
          }
          await f.client.query('UPDATE public.router_reconciliation_jobs SET result_json=$2::jsonb WHERE id=$1 AND requested_by=$3', [row.id, JSON.stringify(data), f.actor]);
          const before = await f.guest();
          await assert.rejects(f.store.preview(f.actor, f.input), /MAINTENANCE_EVIDENCE_INVALID/);
          assert.deepEqual(await f.guest(), before); assert.equal(f.state.creates, 0);
        });
      });
    }
    for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) {
      await t.test('store approval is actor-bound and idempotent / ' + action, async () => {
        await withFixture(action, async f => {
          const before = await f.guest();
          const job = await f.store.preview(f.actor, f.input);
          assert.equal(job.status, 'awaiting_confirmation');
          assert.equal((await f.store.preview(f.actor, f.input)).id, job.id);
          assert.equal(await f.store.get('foreign-' + randomUUID(), { id: job.id }), null);
          await assert.rejects(f.store.confirm('foreign-' + randomUUID(), approval(job)), /MAINTENANCE_PREVIEW_NOT_FOUND/);
          assert.equal((await f.store.confirm(f.actor, approval(job))).status, 'execution_pending');
          const receipt = await f.metadata(job.id);
          await f.store.confirm(f.actor, approval(job));
          assert.deepEqual(await f.metadata(job.id), receipt);
          await assert.rejects(f.store.cancel(f.actor, job.id), /MAINTENANCE_ALREADY_CONFIRMED/);
          assert.deepEqual(await f.guest(), before);
        });
      });
      await t.test('worker succeeds exactly once / ' + action, async () => {
        await withFixture(action, async f => {
          const before = await f.guest();
          const job = await f.store.preview(f.actor, f.input);
          await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id;
          await f.pending(job.id);
          const worker = f.worker();
          try {
            assert.equal(await worker.runOnce(), true);
            assert.equal((await f.metadata(job.id)).state, 'succeeded');
            assert.equal((await f.store.get(f.actor, { id: job.id }))?.status, 'succeeded');
            const expected = structuredClone(before);
            if (action === 'delete_database') assert.deepEqual(await f.guest(), { registration: null, devices: [], logins: [] });
            else { expected.logins[0].mikrotik_user_id = action === 'adopt_router' ? '*31' : '*51'; assert.deepEqual(await f.guest(), expected); }
            assert.equal(f.state.creates, action === 'restore_router' ? 1 : 0);
            assert.deepEqual(f.state.failures, []);
            assert.equal(f.accounts.get('infrastructure-fixture')?.id, '*AA');
            const calls = { ...f.state };
            assert.equal(await worker.runOnce(), false);
            assert.deepEqual(f.state, calls);
          } finally { await worker.stop(); }
        });
      });
      await t.test('changed state prevents execution / ' + action, async () => {
        await withFixture(action, async f => {
          const job = await f.store.preview(f.actor, f.input);
          await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id;
          await f.client.query("UPDATE public.registration_devices SET updated_at=clock_timestamp()+interval '1 second' WHERE id=$1", [f.deviceIds[0]]);
          const before = await f.guest(); await f.pending(job.id);
          const worker = f.worker();
          try {
            await worker.runOnce(); assert.equal((await f.metadata(job.id)).state, 'needs_review');
            assert.deepEqual(await f.guest(), before); assert.equal(f.state.creates, 0);
          } finally { await worker.stop(); }
        });
      });
    }
    for (const phase of ['preview', 'confirm'] as const) {
      await t.test('advisory lock rejects competing maintenance / ' + phase, async () => {
        await withFixture('restore_router', async f => {
          const job = phase === 'confirm' ? await f.store.preview(f.actor, f.input) : null;
          await f.client.query('BEGIN');
          try {
            await f.client.query('SELECT pg_advisory_xact_lock($1::bigint)', [f.registrationId]);
            await assert.rejects(job ? f.store.confirm(f.actor, approval(job)) : f.store.preview(f.actor, f.input), /MAINTENANCE_OPERATION_IN_PROGRESS/);
          } finally { await f.client.query('ROLLBACK'); }
          if (job) assert.equal((await f.metadata(job.id)).state, 'awaiting_confirmation');
        });
      });
    }
    await t.test('row lock timeout cannot confirm approval', async () => {
      await withFixture('restore_router', async f => {
        const job = await f.store.preview(f.actor, f.input);
        await f.client.query('BEGIN');
        try {
          await f.client.query('SELECT id FROM public.registrations WHERE id=$1 FOR UPDATE', [f.registrationId]);
          await assert.rejects(f.store.confirm(f.actor, approval(job)),
            (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === '55P03');
        } finally { await f.client.query('ROLLBACK'); }
        assert.equal((await f.metadata(job.id)).state, 'awaiting_confirmation');
      });
    });
    for (const phase of ['preview', 'confirm'] as const) {
      await t.test('four independent connections preserve one intent / ' + phase, async () => {
        await withFixture('restore_router', async f => {
          const job = phase === 'confirm' ? await f.store.preview(f.actor, f.input) : null;
          const pids = new Set<number>(); let open!: () => void; let arrivals = 0;
          const gate = new Promise<void>(resolve => { open = resolve; }); const timer = setTimeout(open, 4000);
          const parallel: Port = { async connect() {
            const client = await take();
            try { pids.add((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid); if (++arrivals === 4) open(); await gate; return client; }
            catch (error) { client.release(true); throw error; }
          } };
          try {
            const store = createStore({ pool: parallel, executionEnabled: true });
            const results = await Promise.allSettled(Array.from({ length: 4 }, () => job ? store.confirm(f.actor, approval(job)) : store.preview(f.actor, f.input)));
            const jobs: Job[] = [];
            for (const result of results) {
              if (result.status === 'fulfilled') jobs.push(result.value);
              else assert.match(String(result.reason instanceof Error ? result.reason.message : result.reason), /^MAINTENANCE_(OPERATION_IN_PROGRESS|REQUEST_IN_PROGRESS)$/);
            }
            assert.equal(pids.size, 4); assert.ok(jobs.length); assert.equal(new Set(jobs.map(value => value.id)).size, 1);
            assert.equal(pool.totalCount - pool.idleCount, 1);
          } finally { clearTimeout(timer); open(); }
        });
      });
      await t.test('SQL failure rolls back original audit write / ' + phase, async () => {
        await withFixture('restore_router', async f => {
          const job = phase === 'confirm' ? await f.store.preview(f.actor, f.input) : null;
          const receipts = async () => (await f.client.query('SELECT id::text,action,metadata_json FROM public.admin_audit_log WHERE actor_id=$1 ORDER BY id', [f.actor])).rows;
          const before = await f.guest(), auditBefore = await receipts();
          const failing: Port = { async connect() {
            const client = await take();
            return new Proxy(client, { get(target, key, receiver) {
              if (key === 'query') return async (command: import('pg').QueryConfig) => {
                const result = await target.query(command);
                if (phase === 'preview' ? command.text.startsWith('INSERT INTO public.admin_audit_log') : command.text.startsWith("UPDATE public.admin_audit_log SET action='router_maintenance_confirmed'")) await target.query('SELECT 1/0');
                return result;
              };
              const value = Reflect.get(target, key, receiver); return typeof value === 'function' ? value.bind(target) : value;
            } });
          } };
          const store = createStore({ pool: failing, executionEnabled: true });
          await assert.rejects(job ? store.confirm(f.actor, approval(job)) : store.preview(f.actor, f.input),
            (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === '22012');
          assert.deepEqual(await receipts(), auditBefore); assert.deepEqual(await f.guest(), before); assert.equal(pool.totalCount - pool.idleCount, 1);
        });
      });
    }
    for (const action of ['adopt_router', 'restore_router', 'delete_database'] as const) {
      await t.test('two workers execute one approval / ' + action, async () => {
        await withFixture(action, async f => {
          const job = await f.store.preview(f.actor, f.input); await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id;
          await f.pending(job.id); const first = f.worker(), second = f.worker();
          try {
            const results = await Promise.all([first.runOnce(), second.runOnce()]); assert.equal(results.filter(Boolean).length, 1);
            assert.equal((await f.metadata(job.id)).state, 'succeeded'); assert.equal(f.state.creates, action === 'restore_router' ? 1 : 0);
            assert.equal(pool.totalCount - pool.idleCount, 1);
          } finally { await Promise.all([first.stop(), second.stop()]); }
        });
      });
    }
    for (const action of ['adopt_router', 'restore_router'] as const) {
      await t.test('domain SQL error rolls back references without replay / ' + action, async () => {
        await withFixture(action, async f => {
          const before = await f.guest(), job = await f.store.preview(f.actor, f.input);
          await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id;
          await f.pending(job.id);
          let injected = 0;
          const failing: Port = { async connect() {
            const client = await take();
            return new Proxy(client, { get(target, key, receiver) {
              if (key === 'query') return async (command: import('pg').QueryConfig) => {
                const result = await target.query(command);
                if (command.text.includes('UPDATE public.hotspot_logins h SET mikrotik_user_id=')) {
                  assert.equal(result.rows.length, 1); injected++;
                  await target.query('SELECT 1/0');
                }
                return result;
              };
              const value = Reflect.get(target, key, receiver); return typeof value === 'function' ? value.bind(target) : value;
            } });
          } };
          const worker = f.worker(failing);
          try {
            assert.equal(await worker.runOnce(), true); assert.equal(injected, 1);
            const data = await f.metadata(job.id); assert.equal(data.state, 'needs_review');
            assert.deepEqual(await f.guest(), before); assert.deepEqual(f.state.failures, ['execute']);
            assert.equal(f.state.creates, action === 'restore_router' ? 1 : 0);
            if (action === 'restore_router') {
              assert.equal(f.accounts.get(f.username)?.id, '*51');
              assert.equal(data.restoration?.[String(f.deviceIds[0])]?.state, 'router_confirmed');
            }
            const receipts = (await f.client.query("SELECT action FROM public.admin_audit_log WHERE actor_id=$1 AND action IN ('router_reference_adopted','router_access_restored')", [f.actor])).rows;
            assert.equal(receipts.length, 0); assert.equal(await worker.runOnce(), false);
          } finally { await worker.stop(); }
          const restarted = f.worker();
          try { assert.equal(await restarted.runOnce(), false); assert.equal(f.state.creates, action === 'restore_router' ? 1 : 0); }
          finally { await restarted.stop(); }
          assert.equal(injected, 1); assert.equal(pool.totalCount - pool.idleCount, 1);
        });
      });
    }
    await t.test('cancelled preview cannot be confirmed', async () => {
      await withFixture('restore_router', async f => {
        const job = await f.store.preview(f.actor, f.input);
        assert.equal((await f.store.cancel(f.actor, job.id)).status, 'cancelled');
        assert.equal((await f.store.cancel(f.actor, job.id)).status, 'cancelled');
        await assert.rejects(f.store.confirm(f.actor, approval(job)), /MAINTENANCE_PREVIEW_NOT_CONFIRMABLE/);
      });
    });
    await t.test('unconfirmed preview never dispatches', async () => {
      await withFixture('restore_router', async f => {
        const before = await f.guest(); await f.store.preview(f.actor, f.input);
        const worker = f.worker(); const snapshots = f.state.snapshots;
        try { assert.equal(await worker.runOnce(), false); assert.equal(f.state.snapshots, snapshots); assert.deepEqual(await f.guest(), before); }
        finally { await worker.stop(); }
      });
    });
    for (const expiryMode of ['missing', 'different'] as const) await t.test('restored account with unconfirmed expiry remains in review without replay / ' + expiryMode, async () => {
      await withFixture('restore_router', async f => {
        const before = await f.guest(), job = await f.store.preview(f.actor, f.input);
        await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id; f.state.expiryMode = expiryMode;
        await f.pending(job.id); const worker = f.worker();
        try {
          assert.equal(await worker.runOnce(), true); const data = await f.metadata(job.id);
          assert.equal(data.state, 'needs_review'); assert.equal(f.state.creates, 1); assert.equal(f.accounts.get(f.username)?.id, '*51');
          assert.equal(data.restoration?.[String(f.deviceIds[0])]?.state, 'creation_started'); assert.deepEqual(await f.guest(), before);
          assert.deepEqual(f.state.failures, ['execute']); assert.equal(await worker.runOnce(), false);
        } finally { await worker.stop(); }
        const restarted = f.worker();
        try { assert.equal(await restarted.runOnce(), false); assert.equal(f.state.creates, 1); } finally { await restarted.stop(); }
      });
    });
    await t.test('lost response cannot cause duplicate creation after restart', async () => {
      await withFixture('restore_router', async f => {
        const before = await f.guest(); const job = await f.store.preview(f.actor, f.input);
        await f.store.confirm(f.actor, approval(job)); f.state.approvalId = job.id; f.state.loseResponse = true;
        await f.pending(job.id); const worker = f.worker();
        try {
          await worker.runOnce(); const data = await f.metadata(job.id);
          assert.equal(data.state, 'needs_review');
          assert.equal(data.restoration?.[String(f.deviceIds[0])]?.state, 'creation_started');
          assert.equal(f.state.creates, 1); assert.deepEqual(await f.guest(), before);
          assert.equal(await worker.runOnce(), false);
        } finally { await worker.stop(); }
        const restarted = f.worker();
        try { assert.equal(await restarted.runOnce(), false); assert.equal(f.state.creates, 1); } finally { await restarted.stop(); }
      });
    });
  } finally { await pool.end(); }
});
