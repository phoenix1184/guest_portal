import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { assertTestModeContract, readAppEnv } from '../../../prod/src/lib/prod-src-lib-app-mode.js';
import { startAccessReactivationWorker, type ReactivationRouter } from '../../../prod/src/lib/prod-src-lib-access-reactivation-worker.js';

const logger = { info() {}, error() {} };
test('Resume original PostgreSQL: manual unlock preserves deadlines and fails closed', { concurrency: false, timeout: 120000 }, async t => {
  try {
    assert.equal(readAppEnv(), 'test');
    const contract = assertTestModeContract();
    assert.equal(contract.host, process.env.TEST_EXPECTED_POSTGRES_HOST);
    assert.equal(contract.database, 'guest_portal_test');
    assert.equal(contract.user, 'guest_portal_test_runner');
    const guard = await pool.connect();
    try {
      const identity = (await guard.query('SELECT current_database() AS db,current_user AS role')).rows[0];
      assert.equal(identity.db, 'guest_portal_test'); assert.equal(identity.role, 'guest_portal_test_runner');
      const lock = (await guard.query("SELECT pg_try_advisory_lock(hashtext('guest-portal-db-test-suite')) AS acquired")).rows[0].acquired;
      if (lock) await guard.query("SELECT pg_advisory_unlock(hashtext('guest-portal-db-test-suite'))");
      assert.equal(lock, false, 'Run only through the guarded DB-suite coordinator');
    } finally { guard.release(); }
    for (const scenario of ['success', 'earlier-device', 'expired', 'delete-guest', 'system-expiry', 'changed-deadline', 'uncertain-create']) {
      await t.test(scenario, async () => {
        const outstanding = await pool.query("SELECT id FROM public.guest_access_reactivations WHERE status IN ('pending','retry_pending')");
        assert.equal(outstanding.rowCount, 0, 'Refuse to execute unrelated queued reactivations');
        const actor = 'resume-db-' + randomUUID(), operation = randomUUID(), cleanup = randomUUID();
        const now = Date.now(), expired = scenario === 'expired';
        const ends = new Date(now + (expired ? -10000 : 3600000));
        const deviceEnds = new Date(ends.getTime() - (scenario === 'earlier-device' ? 600000 : 0));
        const starts = new Date(now - 7200000);
        const queued = new Date(expired ? ends.getTime() - 1000 : now);
        let registration = 0, device = 0, login = 0, creates = 0;
        const accounts = new Map<string, { id: string; username: string; profile: string }>();
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          registration = (await client.query(`INSERT INTO public.registrations(email,status,verified_at,expires_at)
            VALUES($1,'cancelled',$2,$3) RETURNING id`, [actor + '@example.invalid', starts, ends])).rows[0].id;
          device = (await client.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type,verified_at)
            VALUES($1,'02:00:00:00:00:41','cancelled','initial',$2) RETURNING id`, [registration, starts])).rows[0].id;
          const previous = `guest-${registration}-${device}-abcdef12`;
          login = (await client.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,profile,active,starts_at,ends_at)
            VALUES($1,$2,$3,'*41','day',false,$4,$5) RETURNING id`, [registration, device, previous, starts, deviceEnds])).rows[0].id;
          await client.query(`INSERT INTO public.guest_access_operations(id,registration_id,operation_type,status,idempotency_key,requested_by,completed_at)
            VALUES($1,$2,$3,'succeeded',$4,$5,clock_timestamp())`, [cleanup, registration, scenario === 'delete-guest' ? 'delete_guest' : 'revoke_access', randomUUID(), scenario === 'system-expiry' ? 'system:expiry-cleanup' : actor]);
          await client.query(`UPDATE public.registrations SET access_revoked_at=clock_timestamp(),access_revocation_operation_id=$2 WHERE id=$1`, [registration, cleanup]);
          await client.query(`INSERT INTO public.guest_access_reactivations(id,registration_id,revocation_operation_id,requested_by,idempotency_key,reactivation_mode,duration_hours,previous_expires_at,starts_at,new_expires_at)
            VALUES($1,$2,$3,$4,$5,'resume_original',NULL,$6,$7,$6)`, [operation, registration, cleanup, actor, randomUUID(), ends, queued]);
          await client.query(`INSERT INTO public.guest_access_reactivation_targets(reactivation_id,device_id,hotspot_login_id,previous_mikrotik_username,previous_mikrotik_user_id,mikrotik_username,profile,original_ends_at)
            VALUES($1,$2,$3,$4,'*41',$5,'day',$6)`, [operation, device, login, previous, `guest-${registration}-${device}-${operation.slice(0,8)}`, deviceEnds]);
          if (scenario === 'changed-deadline') await client.query('UPDATE public.registrations SET expires_at=$2 WHERE id=$1', [registration, new Date(ends.getTime() + 60000)]);
          await client.query('COMMIT');
          const router: ReactivationRouter = {
            async lookup(username) { const value = accounts.get(username); return value ? [{ ...value }] : []; },
            async create(input) {
              creates++;
              assert.equal(input.username, `guest-${registration}-${device}-${operation.slice(0,8)}`);
              assert.equal(input.profile, 'day');
              assert.match(input.limitUptime, /^[1-9][0-9]*s$/);
              const seconds = Number(input.limitUptime.slice(0,-1));
              assert.ok(seconds <= Math.ceil((Math.min(ends.getTime(), deviceEnds.getTime()) - Date.now()) / 1000));
              const value = { id: '*51', username: input.username, profile: input.profile };
              accounts.set(input.username, value);
              if (scenario === 'uncertain-create') throw new Error('SIMULATED_LOST_CREATE_RESPONSE');
              return value;
            }
          };
          await (await startAccessReactivationWorker(logger, { once: true, router }))();
          const result = (await client.query('SELECT status,last_error_code,new_expires_at FROM public.guest_access_reactivations WHERE id=$1', [operation])).rows[0];
          const owner = (await client.query('SELECT status,expires_at,access_revoked_at,access_revocation_operation_id FROM public.registrations WHERE id=$1', [registration])).rows[0];
          const access = (await client.query('SELECT active,starts_at,ends_at,mikrotik_user_id FROM public.hotspot_logins WHERE id=$1', [login])).rows[0];
          const success = scenario === 'success' || scenario === 'earlier-device';
          assert.equal(result.status, success ? 'succeeded' : expired ? 'cancelled' : 'needs_review');
          assert.equal(result.new_expires_at.getTime(), ends.getTime());
          assert.equal(owner.expires_at.getTime(), ends.getTime() + (scenario === 'changed-deadline' ? 60000 : 0));
          assert.equal(owner.status, success ? 'verified' : 'cancelled');
          assert.equal(access.active, success);
          assert.equal(access.starts_at.getTime(), starts.getTime());
          assert.equal(access.ends_at.getTime(), deviceEnds.getTime());
          assert.equal(creates, success || scenario === 'uncertain-create' ? 1 : 0);
          if (success) { assert.equal(owner.access_revoked_at, null); assert.equal(owner.access_revocation_operation_id, null); assert.equal(access.mikrotik_user_id, '*51'); }
          else { assert.notEqual(owner.access_revoked_at, null); assert.equal(owner.access_revocation_operation_id, cleanup); assert.equal(access.mikrotik_user_id, '*41'); }
          if (scenario === 'uncertain-create') assert.equal(result.last_error_code, 'ROUTER_CREATE_UNCERTAIN');
          await (await startAccessReactivationWorker(logger, { once: true, router }))();
          assert.equal(creates, success || scenario === 'uncertain-create' ? 1 : 0, 'No duplicate creation after replay');
        } finally {
          await client.query('ROLLBACK').catch(() => undefined);
          try {
            await client.query('BEGIN');
            if (registration) {
              await client.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [registration]);
              await client.query('DELETE FROM public.guest_access_reactivation_targets WHERE reactivation_id=$1', [operation]);
              await client.query('DELETE FROM public.guest_access_reactivations WHERE id=$1 AND registration_id=$2', [operation, registration]);
              await client.query('DELETE FROM public.guest_access_operations WHERE id=$1 AND registration_id=$2', [cleanup, registration]);
              await client.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [registration]);
              await client.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registration]);
              await client.query('DELETE FROM public.registrations WHERE id=$1', [registration]);
              await client.query("DELETE FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1 AND actor_id=$2", [String(registration), actor]);
            }
            await client.query('COMMIT');
          } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
          finally { client.release(); }
        }
      });
    }
  } finally { await pool.end(); }
});
