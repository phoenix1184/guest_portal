import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { encryptCredential, decryptCredential } from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';
import { createRouterImportDatabase, type RouterImportContext } from '../../../prod/src/lib/prod-src-lib-router-import-database.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db, current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
  const guards = await pool.query(`SELECT conname FROM pg_constraint WHERE connamespace='public'::regnamespace
    AND conname IN ('registration_devices_import_mac_check','registrations_import_duration_check','hotspot_logins_import_times_check')`);
  assert.equal(guards.rows.length, 3, 'Migration 024 must be applied to the test database first');
});
after(async () => { await pool.end(); });

type Mode = 'success' | 'expired' | 'changed_after_insert';
async function fixture(mode: Mode, expiry?: (username: string, read: number) => string | undefined) {
  const registrationId: number = Number((await pool.query("SELECT nextval('public.registrations_id_seq') AS id")).rows[0].id);
  const ids = (await pool.query("SELECT nextval('public.registration_devices_id_seq') AS id FROM generate_series(1,2)")).rows.map(row => Number(row.id));
  const actor = 'router-import-fixture-' + randomUUID();
  const password = 'FIXTURE_ONLY_' + randomUUID();
  const targets = ids.map((deviceId, index) => ({ username: 'guest-' + registrationId + '-' + deviceId + '-' + randomBytes(4).toString('hex'), routerId: index === 0 ? '*A1' : '*A2' })).sort((a, b) => a.username.localeCompare(b.username));
  const digest = randomBytes(32).toString('hex');
  const metadata = { schemaVersion: 1, state: 'executing', leaseUntil: Date.now() + 120000,
    plan: { registrationId, targets, digest, expiresAt: Date.now() + (mode === 'expired' ? -1000 : 120000) } };
  const approvalId: string = (await pool.query(`INSERT INTO public.admin_audit_log(actor_type,actor_id,action,target_type,target_id,result,metadata_json)
    VALUES('authentik_user',$1,'router_import_confirmed','registration',$2,'success',$3::jsonb) RETURNING id::text`, [actor, String(registrationId), JSON.stringify(metadata)])).rows[0].id;
  const context: RouterImportContext = { approvalId, actor, registrationId, digest, targets, signal: AbortSignal.timeout(30000) };
  let snapshots = 0, reads = 0;
  const executor = createRouterImportDatabase({ pool,
    async snapshot() {
      snapshots++;
      return { users: targets.map((target, index) => ({ username: target.username, id: mode === 'changed_after_insert' && snapshots > 1 && index === 0 ? '*F1' : target.routerId })), sessions: [], cookies: [] };
    },
    async readAccount(username) {
      reads++;
      const target = targets.find(value => value.username === username);
      assert.ok(target);
      return { username, registrationId, deviceId: Number(username.split('-')[2]), routerId: target.routerId, profile: 'day',
        disabled: target === targets[1], macAddress: null, limitUptime: '1d', uptime: '1h', credential: encryptCredential(password),
        ...(expiry ? { expiresAt: expiry(username, reads) } : {}) };
    }
  });
  async function assertAbsent() {
    const counts = (await pool.query(`SELECT
      (SELECT count(*)::int FROM public.registrations WHERE id=$1) AS registrations,
      (SELECT count(*)::int FROM public.registration_devices WHERE registration_id=$1) AS devices,
      (SELECT count(*)::int FROM public.hotspot_logins WHERE registration_id=$1) AS logins,
      (SELECT count(*)::int FROM public.admin_audit_log WHERE actor_id=$2 AND action='router_import_completed') AS receipts`, [registrationId, actor])).rows[0];
    assert.deepEqual(counts, { registrations: 0, devices: 0, logins: 0, receipts: 0 });
  }
  async function cleanup() {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='3s'");
      await client.query("SET LOCAL statement_timeout='12s'");
      await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [registrationId]);
      await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
      await client.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
      await client.query('DELETE FROM public.admin_audit_log WHERE actor_id=$1', [actor]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  return { context, executor, password, ids, actor, assertAbsent, cleanup, counts: () => ({ snapshots, reads }) };
}
async function usingFixture(mode: Mode, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, expiry?: (username: string, read: number) => string | undefined) {
  const f = await fixture(mode, expiry);
  try { await run(f); } finally { await f.cleanup(); }
}

for (const mixed of [false, true]) test('Router import PostgreSQL: exact marker deadlines and unknown start / mixed=' + mixed, async () => {
  const base = Date.now() + (mixed ? 6 : 48) * 3600000;
  await usingFixture('success', async f => {
    assert.equal((await f.executor.execute(f.context)).routerChanged, false);
    const owner = (await pool.query('SELECT verified_at,expires_at,access_duration_hours FROM public.registrations WHERE id=$1', [f.context.registrationId])).rows[0];
    assert.equal(owner.verified_at, null); assert.equal(owner.access_duration_hours, null);
    const rows = (await pool.query('SELECT mikrotik_username,starts_at,ends_at,active,password_ciphertext,password_iv,password_tag FROM public.hotspot_logins WHERE registration_id=$1 ORDER BY mikrotik_username', [f.context.registrationId])).rows;
    assert.equal(rows.length, 2); assert.equal(rows[0].starts_at, null); assert.equal(rows[0].ends_at.getTime(), base);
    if (mixed) { assert.ok(rows[1].starts_at instanceof Date); assert.equal(rows[1].ends_at.getTime() - rows[1].starts_at.getTime(), 86400000); }
    else { assert.equal(rows[1].starts_at, null); assert.equal(rows[1].ends_at.getTime(), base + 3600000); }
    assert.equal(owner.expires_at.getTime(), Math.max(...rows.map(row => row.ends_at.getTime())));
    for (const [index, row] of rows.entries()) { assert.equal(row.active, index === 0); assert.equal(decryptCredential({ ciphertext: row.password_ciphertext, iv: row.password_iv, tag: row.password_tag }), f.password); }
    const audits = (await pool.query("SELECT metadata_json FROM public.admin_audit_log WHERE actor_id=$1 AND action='router_import_completed'", [f.actor])).rows;
    assert.equal(audits.length, 1); assert.equal(audits[0].metadata_json.accessTimeSource, mixed ? 'mixed_router_expiry_and_fallback' : 'router_expiry_marker');
    assert.equal(audits[0].metadata_json.accessDurationHours, null); assert.equal(JSON.stringify(audits).includes(f.password), false);
    for (const row of rows) assert.equal(JSON.stringify(audits).includes(row.password_ciphertext), false);
    assert.equal(f.counts().reads, mixed ? 3 : 4);
  }, (_username, read) => mixed && read === 2 ? undefined : new Date(base + (!mixed && read % 2 === 0 ? 3600000 : 0)).toISOString());
});
for (const value of ['invalid', '2026-02-30T00:00:00.000Z', '2000-01-01T00:00:00.000Z']) test('Router import PostgreSQL: rejects invalid or expired marker / ' + value, async () => {
  await usingFixture('success', async f => {
    await assert.rejects(f.executor.execute(f.context), value.startsWith('2000') ? /ROUTER_IMPORT_ACCESS_EXPIRED/ : /ROUTER_IMPORT_EXPIRY_INVALID/);
    await f.assertAbsent();
  }, () => value);
});
test('Router import PostgreSQL: final marker change rolls back guest records and completion receipt', async () => {
  const base = Date.now() + 172800000;
  await usingFixture('success', async f => { await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_PLAN_CHANGED/); assert.equal(f.counts().reads, 3); assert.equal(f.counts().snapshots, 2); await f.assertAbsent(); }, (_username, read) => new Date(base + (read > 2 ? 3600000 : 0)).toISOString());
});

test('Router import PostgreSQL: original Admin store and Worker round-trip through JSONB', { timeout: 120000 }, async t => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const { createRouterImportWorker } = await import('../../../prod/src/lib/prod-src-lib-router-import-worker.js');
  const guard = await pool.connect();
  try {
    const acquired = (await guard.query("SELECT pg_try_advisory_lock(hashtext('guest-portal-db-test-suite')) AS acquired")).rows[0].acquired;
    if (acquired) await guard.query("SELECT pg_advisory_unlock(hashtext('guest-portal-db-test-suite'))");
    assert.equal(acquired, false, 'Run only through the guarded test-database coordinator');
  } finally { guard.release(); }
  const artifact = new URL('../../../../admin-test-artifacts/admin-prod-src-router-import-store.js', import.meta.url);
  // Reviewed current Admin source SHA-256: fc83fd21252a544c34ac09f19924ec1340b493a77b9a62fdc9e52ea409b0c73b.
  // Rebaseline from current source and Docker test build; historical source diff unavailable.
  assert.equal(createHash('sha256').update(await readFile(artifact)).digest('hex'), '3931273bbd613ec17d78d03b457bd0a36205cf5c8aabbe1185bb5c00e2bcebcb', 'Admin import-store artifact changed: review source and build provenance before updating this pin');
  const storeModule = await import(artifact.href);
  assert.equal(typeof storeModule.createRouterImportStore, 'function');
  assert.equal(typeof storeModule.sealRouterImportPlan, 'function');
  for (const mode of ['success','recover','block-recovery','rollback-recovery'] as const) await t.test(mode, async () => {
    await usingFixture('success', async f => {
      await pool.query('DELETE FROM public.admin_audit_log WHERE id=$1::bigint AND actor_id=$2', [f.context.approvalId, f.actor]);
      const users = f.context.targets.map(target => ({ id: target.routerId, username: target.username }));
      const report = { rows: [], orphans: users.map(user => ({ username: user.username, users: [user], sessions: [], cookies: [], issues: ['database_reference_missing'] })) };
      try {
        await pool.query(`INSERT INTO public.router_reconciliation_jobs(id,requested_by,status,attempt_count,started_at,completed_at,result_json)
          VALUES($1,$2,'succeeded',1,clock_timestamp(),clock_timestamp(),$3::jsonb)`, [randomUUID(), f.actor, JSON.stringify({ state: 'differences', checking: false, checkedAt: Date.now(), report, observations: [] })]);
        const store = storeModule.createRouterImportStore({ pool, executionEnabled: true });
        let job = await store.preview(f.actor, { requestId: randomUUID(), registrationId: f.context.registrationId });
        assert.equal(job.status, 'awaiting_confirmation'); await f.assertAbsent();
        const stored = (await pool.query('SELECT metadata_json FROM public.admin_audit_log WHERE id=$1::bigint AND actor_id=$2', [job.id, f.actor])).rows[0].metadata_json;
        assert.deepEqual(stored.plan.targets, f.context.targets);
        assert.equal(storeModule.sealRouterImportPlan(stored.plan), job.digest);
        const reorderedTargets = stored.plan.targets.map((target: { username: string; routerId: string }) => ({ routerId: target.routerId, username: target.username }));
        assert.equal(storeModule.sealRouterImportPlan({ ...stored.plan, targets: reorderedTargets }), job.digest);
        const changedTargets = [{ ...reorderedTargets[0], routerId: '*FFFF' }, ...reorderedTargets.slice(1)];
        assert.notEqual(storeModule.sealRouterImportPlan({ ...stored.plan, targets: changedTargets }), job.digest);
        assert.equal((await store.get(f.actor, { id: job.id })).digest, job.digest);
        assert.equal(await store.get('foreign-fixture-admin', { id: job.id }), null);
        await store.confirm(f.actor, { id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true });
        if (mode !== 'success') {
          await pool.query("UPDATE public.admin_audit_log SET metadata_json=metadata_json||jsonb_build_object('state','needs_review','errorCode','ROUTER_IMPORT_WORKER_PLAN_INVALID') WHERE id=$1::bigint AND actor_id=$2", [job.id, f.actor]);
          const diagnosis = await store.diagnose(f.actor, job.id);
          assert.equal(diagnosis.assessment, 'rejected_before_execution_no_inventory_observed'); assert.equal(diagnosis.canRetry, false);
          if (mode === 'block-recovery') {
            await pool.query("INSERT INTO public.registrations(id,registration_method,status) VALUES($1,'email','pending')", [f.context.registrationId]);
            assert.equal((await store.diagnose(f.actor, job.id)).assessment, 'manual_review_required');
            await assert.rejects(store.closeRejected(f.actor, { id: job.id, digest: job.digest, confirmed: true }), /ROUTER_IMPORT_PLAN_CHANGED/);
            assert.equal(f.counts().reads, 0);
            return;
          }
          if (mode === 'rollback-recovery') {
            const failingStore = storeModule.createRouterImportStore({ executionEnabled: true, pool: { async connect() {
              const client = await pool.connect();
              return new Proxy(client, { get(target, key, receiver) {
                if (key === 'query') return async (command: import('pg').QueryConfig) => {
                  const result = await target.query(command);
                  if (command.text.startsWith('INSERT INTO public.admin_audit_log') && command.text.includes("'router_import_review_closed'")) await target.query('SELECT 1/0');
                  return result;
                };
                const value = Reflect.get(target, key, receiver); return typeof value === 'function' ? value.bind(target) : value;
              } });
            } } });
            await assert.rejects(failingStore.closeRejected(f.actor, { id: job.id, digest: job.digest, confirmed: true }));
            assert.equal((await store.get(f.actor, { id: job.id })).status, 'needs_review');
            assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.admin_audit_log WHERE actor_id=$1 AND action='router_import_review_closed'", [f.actor])).rows[0].count, 0);
            await f.assertAbsent();
            return;
          }
          const body = { id: job.id, digest: job.digest, confirmed: true };
          assert.equal((await store.closeRejected(f.actor, body)).status, 'cancelled');
          assert.equal((await store.closeRejected(f.actor, body)).status, 'cancelled');
          await f.assertAbsent();
          assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.admin_audit_log WHERE actor_id=$1 AND action='router_import_review_closed'", [f.actor])).rows[0].count, 1);
          job = await store.preview(f.actor, { requestId: randomUUID(), registrationId: f.context.registrationId });
          await store.confirm(f.actor, { id: job.id, digest: job.digest, confirmationText: job.confirmationText, confirmed: true });
        }
        const pending = (await pool.query("SELECT id::text FROM public.admin_audit_log WHERE action='router_import_confirmed' AND metadata_json->>'state' IN ('execution_pending','executing') ORDER BY id")).rows;
        assert.deepEqual(pending.map(row => row.id), [job.id], 'Never dispatch unrelated work');
        let executions = 0;
        const worker = createRouterImportWorker({ pool, enabled: true, execute: async context => { executions++; return f.executor.execute(context); } });
        try {
          assert.equal(await worker.runOnce(), true);
          assert.equal((await store.get(f.actor, { id: job.id })).status, 'succeeded');
          assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.hotspot_logins WHERE registration_id=$1', [f.context.registrationId])).rows[0].count, 2);
          assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.admin_audit_log WHERE actor_id=$1 AND action='router_import_completed' AND metadata_json->>'approvalId'=$2", [f.actor, job.id])).rows[0].count, 1);
          assert.equal(f.counts().reads, 2);
          assert.equal(await worker.runOnce(), false);
          assert.equal(executions, 1);
        } finally { await worker.stop(); }
      } finally { await pool.query('DELETE FROM public.router_reconciliation_jobs WHERE requested_by=$1', [f.actor]); }
    });
  });
});

test('Router import PostgreSQL: two devices persist atomically with unknown fields and decryptable credentials', async () => {
  await usingFixture('success', async f => {
    const receipt = await f.executor.execute(f.context);
    assert.equal(receipt.routerChanged, false);
    assert.deepEqual([...receipt.deviceIds].sort((a, b) => a - b), [...f.ids].sort((a, b) => a - b));
    const owner = (await pool.query('SELECT registration_method,email,phone,full_name,client_mac,access_duration_hours,verified_at,expires_at FROM public.registrations WHERE id=$1', [f.context.registrationId])).rows[0];
    assert.deepEqual({ ...owner, verified_at: null, expires_at: null }, { registration_method: 'router_import', email: null, phone: null, full_name: null, client_mac: null, access_duration_hours: 24, verified_at: null, expires_at: null });
    assert.ok(owner.verified_at instanceof Date);
    assert.ok(owner.expires_at instanceof Date);
    assert.equal(owner.expires_at.getTime() - owner.verified_at.getTime(), 24 * 60 * 60 * 1000);
    assert.ok(Math.abs(Date.now() - owner.verified_at.getTime()) < 30000);
    const rows = (await pool.query(`SELECT d.request_type,d.client_mac,d.status,d.verified_at,d.activated_at,h.mikrotik_username,h.mikrotik_user_id,h.login_method,h.active,h.starts_at,h.ends_at,h.password_ciphertext,h.password_iv,h.password_tag
      FROM public.registration_devices d JOIN public.hotspot_logins h ON h.registration_id=d.registration_id AND h.device_id=d.id
      WHERE d.registration_id=$1 ORDER BY h.mikrotik_username`, [f.context.registrationId])).rows;
    assert.equal(rows.length, 2);
    for (const [index, row] of rows.entries()) {
      assert.equal(row.request_type, 'router_import'); assert.equal(row.login_method, 'router_import');
      assert.equal(row.client_mac, null);
      assert.equal(row.starts_at.getTime(), owner.verified_at.getTime());
      assert.equal(row.ends_at.getTime(), owner.expires_at.getTime());
      assert.equal(row.verified_at.getTime(), owner.verified_at.getTime());
      assert.equal(row.activated_at?.getTime() ?? null, index === 0 ? owner.verified_at.getTime() : null);
      assert.equal(row.mikrotik_username, f.context.targets[index].username); assert.equal(row.mikrotik_user_id, f.context.targets[index].routerId);
      assert.equal(row.active, index === 0); assert.equal(row.status, index === 0 ? 'active' : 'cancelled');
      assert.equal(decryptCredential({ ciphertext: row.password_ciphertext, iv: row.password_iv, tag: row.password_tag }), f.password);
      assert.notEqual(row.password_ciphertext, f.password);
    }
    const audit = (await pool.query("SELECT metadata_json FROM public.admin_audit_log WHERE actor_id=$1 AND action='router_import_completed'", [f.actor])).rows;
    assert.equal(audit.length, 1);
    assert.equal(JSON.stringify(audit).includes(f.password), false);
    for (const row of rows) assert.equal(JSON.stringify(audit).includes(row.password_ciphertext), false);
    assert.equal(audit[0].metadata_json.expiryUnknown, false);
    assert.equal(audit[0].metadata_json.accessTimeSource, 'import_time_fallback');
    assert.equal(audit[0].metadata_json.accessDurationHours, 24);
    await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_TARGET_EXISTS/);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.hotspot_logins WHERE registration_id=$1', [f.context.registrationId])).rows[0].count, 2);
  });
});
test('Router import PostgreSQL: expired approval cannot create guest records', async () => {
  await usingFixture('expired', async f => {
    await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_APPROVAL_INVALID/);
    await f.assertAbsent(); assert.equal(f.counts().reads, 0);
  });
});
test('Router import PostgreSQL: another actor cannot use the persisted approval', async () => {
  await usingFixture('success', async f => {
    await assert.rejects(f.executor.execute({ ...f.context, actor: 'other-fixture-admin' }), /ROUTER_IMPORT_APPROVAL_INVALID/);
    await f.assertAbsent(); assert.equal(f.counts().reads, 0);
  });
});
test('Router import PostgreSQL: existing registration is never overwritten', async () => {
  await usingFixture('success', async f => {
    const knownExpiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
    await pool.query("INSERT INTO public.registrations(id,registration_method,status,expires_at) VALUES($1,'email','pending',$2)", [f.context.registrationId, knownExpiry]);
    await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_TARGET_EXISTS/);
    assert.deepEqual((await pool.query('SELECT registration_method,status,expires_at FROM public.registrations WHERE id=$1', [f.context.registrationId])).rows[0], { registration_method: 'email', status: 'pending', expires_at: knownExpiry });
    assert.equal(f.counts().reads, 0);
  });
});
test('Router import PostgreSQL: late router identity change rolls back all inserted records', async () => {
  await usingFixture('changed_after_insert', async f => {
    await assert.rejects(f.executor.execute(f.context), /ROUTER_IMPORT_PLAN_CHANGED/);
    assert.equal(f.counts().reads, 2); assert.equal(f.counts().snapshots, 2);
    await f.assertAbsent();
  });
});
test('Router import PostgreSQL: ordinary registrations retain required MAC, duration and timestamps', async () => {
  await usingFixture('success', async f => {
    await f.executor.execute(f.context);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cases = [
        { text: "INSERT INTO public.registrations(registration_method,access_duration_hours) VALUES('email',NULL)", values: [], constraint: 'registrations_import_duration_check' },
        { text: "INSERT INTO public.registration_devices(registration_id,client_mac,request_type) VALUES($1,NULL,'initial')", values: [f.context.registrationId], constraint: 'registration_devices_import_mac_check' },
        { text: "INSERT INTO public.hotspot_logins(registration_id,mikrotik_username,profile,login_method,starts_at,ends_at) VALUES($1,'normal-import-test','day','email_otp',NULL,NULL)", values: [f.context.registrationId], constraint: 'hotspot_logins_import_times_check' }
      ];
      for (const item of cases) {
        await client.query('SAVEPOINT required_field_guard');
        await assert.rejects(client.query(item.text, item.values), error => {
          const value = error as { code?: string; constraint?: string };
          return value.code === '23514' && value.constraint === item.constraint;
        });
        await client.query('ROLLBACK TO SAVEPOINT required_field_guard');
        await client.query('RELEASE SAVEPOINT required_field_guard');
      }
    } finally { await client.query('ROLLBACK').catch(() => undefined); client.release(); }
  });
});
