import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { startAccessExtensionWorker, extendRouterExpiryComment, type ExtensionRouter } from '../../../prod/src/lib/prod-src-lib-access-extension-worker.js';
import { startAccessReactivationWorker, type ReactivationRouter } from '../../../prod/src/lib/prod-src-lib-access-reactivation-worker.js';

// Approval of a 30-day request: the access is extended (or reactivated) to access start + 30 days
// and the router accounts are switched to the holiday profile. The decision is stored on the
// registration only after the router change was confirmed.
const logger = { info() {}, error() {} };
const HOUR = 3600_000;
const mac = () => '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const row = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(row.db, 'guest_portal_test'); assert.equal(row.role, 'guest_portal_test_runner');
});
after(async () => { await pool.end(); });

async function cleanup(registrationId: number | undefined, actor: string) {
  if (registrationId === undefined) return;
  await pool.query('UPDATE public.registrations SET access_revoked_at=NULL,access_revocation_operation_id=NULL WHERE id=$1', [registrationId]);
  await pool.query('DELETE FROM public.guest_access_extensions WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.guest_access_reactivation_targets t USING public.guest_access_reactivations a WHERE t.reactivation_id=a.id AND a.registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.guest_access_reactivations WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.guest_access_operations WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.guest_activation_operations WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.hotspot_logins WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
  await pool.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
  await pool.query("DELETE FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1 AND actor_id=$2", [String(registrationId), actor]);
}

for (const scenario of ['success', 'decided-meanwhile', 'profile-unconfirmed'] as const) {
  test('Holiday approval PostgreSQL (running access): ' + scenario, { timeout: 15000 }, async () => {
    const actor = 'holiday-db-' + randomUUID(), extensionId = randomUUID();
    let registrationId: number | undefined;
    try {
      const starts = new Date(Math.floor((Date.now() - HOUR) / 1000) * 1000);
      const previous = new Date(starts.getTime() + 24 * HOUR), next = new Date(starts.getTime() + 720 * HOUR);
      registrationId = (await pool.query(`INSERT INTO public.registrations(email,status,verified_at,expires_at,holiday_requested_at)
        VALUES($1,'verified',$2,$3,$2) RETURNING id`, [actor + '@example.invalid', starts, previous])).rows[0].id;
      const deviceId: number = (await pool.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,verified_at,activated_at)
        VALUES($1,$2,'active',$3,$3) RETURNING id`, [registrationId, mac(), starts])).rows[0].id;
      const username = `guest-${registrationId}-${deviceId}-abcdef12`;
      const loginId: number = (await pool.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,profile,starts_at,ends_at)
        VALUES($1,$2,$3,'*B1','default',$4,$5) RETURNING id`, [registrationId, deviceId, username, starts, previous])).rows[0].id;
      // The succeeded activation operation of this login: a later re-login compares its profile with the login row.
      await pool.query(`INSERT INTO public.guest_activation_operations(id,registration_id,device_id,mikrotik_username,mikrotik_user_id,
          password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at,status,router_create_state,completed_at)
        VALUES($1,$2,$3,$4,'*B1','AAAA','AAAAAAAAAAAAAAAA','AAAAAAAAAAAAAAAAAAAAAA==','default',$5,$6,'succeeded','confirmed',now())`,
        ['abcdef12-0000-4000-8000-' + randomUUID().slice(-12), registrationId, deviceId, username, starts, previous]);
      await pool.query(`INSERT INTO public.guest_access_extensions(id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at,kind)
        VALUES($1,$2,$3,$1,696,$4,$5,'holiday_approval')`, [extensionId, registrationId, actor, previous, next]);
      await pool.query(`INSERT INTO public.guest_access_extension_targets(extension_id,hotspot_login_id,device_id,mikrotik_username,mikrotik_user_id,previous_ends_at,new_ends_at)
        VALUES($1,$2,$3,$4,'*B1',$5,$6)`, [extensionId, loginId, deviceId, username, previous, next]);
      if (scenario === 'decided-meanwhile') {
        await pool.query("UPDATE public.registrations SET holiday_decision='rejected',holiday_decided_at=now(),holiday_decided_by=$2 WHERE id=$1", [registrationId, actor]);
      }
      let limit = 86400, comment = 'guest-activation:test | gp-expiry-v1=' + previous.toISOString(), profile = 'default';
      const profiles: string[] = [];
      const router: ExtensionRouter = {
        read: async () => limit,
        set: async (_name, _id, seconds) => { limit = seconds; },
        ensureExpiry: async (_name, _id, oldAt, newAt) => { comment = extendRouterExpiryComment(comment, oldAt, newAt); },
        ensureProfile: async (name, id, wanted) => {
          assert.equal(name, username); assert.equal(id, '*B1'); profiles.push(wanted);
          if (scenario === 'profile-unconfirmed') throw new Error('ROUTER_UPDATE_UNCONFIRMED');
          profile = wanted;
        }
      };
      await (await startAccessExtensionWorker(logger, { once: true, router }))();
      const state = (await pool.query(`SELECT e.status,e.last_error_code,r.is_holiday_guest,r.access_duration_hours,r.holiday_decision,
          r.holiday_decided_by,r.expires_at,h.ends_at,h.profile,
          (SELECT count(*)::int FROM public.admin_audit_log a WHERE a.action='guest_holiday_approved' AND a.target_id=r.id::text) AS audits
        FROM public.guest_access_extensions e JOIN public.registrations r ON r.id=e.registration_id
        JOIN public.hotspot_logins h ON h.id=$2 WHERE e.id=$1`, [extensionId, loginId])).rows[0];
      if (scenario === 'success') {
        assert.equal(state.status, 'succeeded');
        assert.deepEqual(profiles, ['holiday']); assert.equal(profile, 'holiday');
        assert.equal(limit, 86400 + 696 * 3600);
        assert.ok(comment.endsWith('gp-expiry-v1=' + next.toISOString()));
        assert.equal(state.is_holiday_guest, true); assert.equal(state.access_duration_hours, 720);
        assert.equal(state.holiday_decision, 'approved'); assert.equal(state.holiday_decided_by, actor);
        assert.equal(state.expires_at.getTime(), next.getTime()); assert.equal(state.ends_at.getTime(), next.getTime());
        assert.equal(state.profile, 'holiday'); assert.equal(state.audits, 1);
        const op = (await pool.query('SELECT profile,ends_at FROM public.guest_activation_operations WHERE registration_id=$1', [registrationId])).rows[0];
        assert.equal(op.profile, 'holiday'); assert.equal(op.ends_at.getTime(), next.getTime());
      } else {
        // Nothing is marked as approved unless the router change was confirmed.
        assert.notEqual(state.status, 'succeeded');
        assert.equal(state.is_holiday_guest, false); assert.equal(state.access_duration_hours, 24);
        assert.equal(state.ends_at.getTime(), previous.getTime()); assert.equal(state.profile, 'default'); assert.equal(state.audits, 0);
        assert.equal((await pool.query('SELECT profile FROM public.guest_activation_operations WHERE registration_id=$1', [registrationId])).rows[0].profile, 'default');
        if (scenario === 'decided-meanwhile') {
          assert.equal(state.status, 'needs_review'); assert.equal(state.last_error_code, 'ACCESS_CHANGED');
          assert.deepEqual(profiles, []);
        } else {
          assert.equal(state.status, 'retry_pending'); assert.equal(state.holiday_decision, null);
        }
      }
    } finally {
      await cleanup(registrationId, actor);
    }
  });
}

test('Holiday approval PostgreSQL (expired access): reactivation restores devices with the holiday profile', { timeout: 15000 }, async () => {
  const outstanding = await pool.query("SELECT id FROM public.guest_access_reactivations WHERE status IN ('pending','retry_pending')");
  assert.equal(outstanding.rowCount, 0, 'Refuse to execute unrelated queued reactivations');
  const actor = 'holiday-db-' + randomUUID(), operation = randomUUID(), revocation = randomUUID();
  let registrationId: number | undefined;
  try {
    const starts = new Date(Math.floor((Date.now() - 26 * HOUR) / 1000) * 1000);
    const ends = new Date(starts.getTime() + 24 * HOUR), target = new Date(starts.getTime() + 720 * HOUR);
    registrationId = (await pool.query(`INSERT INTO public.registrations(email,status,verified_at,expires_at,holiday_requested_at)
      VALUES($1,'cancelled',$2,$3,$2) RETURNING id`, [actor + '@example.invalid', starts, ends])).rows[0].id;
    const deviceId: number = (await pool.query(`INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type,verified_at)
      VALUES($1,$2,'cancelled','initial',$3) RETURNING id`, [registrationId, mac(), starts])).rows[0].id;
    const previousName = `guest-${registrationId}-${deviceId}-abcdef12`;
    const loginId: number = (await pool.query(`INSERT INTO public.hotspot_logins(registration_id,device_id,mikrotik_username,mikrotik_user_id,profile,active,starts_at,ends_at)
      VALUES($1,$2,$3,'*C1','default',false,$4,$5) RETURNING id`, [registrationId, deviceId, previousName, starts, ends])).rows[0].id;
    await pool.query(`INSERT INTO public.guest_access_operations(id,registration_id,operation_type,status,idempotency_key,requested_by,completed_at)
      VALUES($1,$2,'revoke_access','succeeded',$3,'system:expiry-cleanup',clock_timestamp())`, [revocation, registrationId, randomUUID()]);
    await pool.query('UPDATE public.registrations SET access_revoked_at=clock_timestamp(),access_revocation_operation_id=$2 WHERE id=$1', [registrationId, revocation]);
    await pool.query(`INSERT INTO public.guest_access_reactivations(id,registration_id,revocation_operation_id,requested_by,idempotency_key,reactivation_mode,duration_hours,previous_expires_at,starts_at,new_expires_at)
      VALUES($1,$2,$3,$4,$5,'holiday_approval',NULL,$6,clock_timestamp(),$7)`, [operation, registrationId, revocation, actor, randomUUID(), ends, target]);
    const username = `guest-${registrationId}-${deviceId}-${operation.slice(0, 8)}`;
    await pool.query(`INSERT INTO public.guest_access_reactivation_targets(reactivation_id,device_id,hotspot_login_id,previous_mikrotik_username,previous_mikrotik_user_id,mikrotik_username,profile)
      VALUES($1,$2,$3,$4,'*C1',$5,'holiday')`, [operation, deviceId, loginId, previousName, username]);
    const created: string[] = [];
    const accounts = new Map<string, { id: string; username: string; profile: string }>();
    const router: ReactivationRouter = {
      async lookup(name) { const value = accounts.get(name); return value ? [{ ...value }] : []; },
      async create(input) {
        assert.equal(input.username, username); created.push(input.profile);
        const value = { id: '*C2', username: input.username, profile: input.profile };
        accounts.set(input.username, value); return value;
      }
    };
    await (await startAccessReactivationWorker(logger, { once: true, router }))();
    const state = (await pool.query(`SELECT a.status,a.last_error_code,r.status AS registration_status,r.is_holiday_guest,r.access_duration_hours,
        r.holiday_decision,r.expires_at,h.active,h.profile,h.ends_at,
        (SELECT count(*)::int FROM public.admin_audit_log x WHERE x.action='guest_holiday_approved' AND x.target_id=r.id::text) AS audits
      FROM public.guest_access_reactivations a JOIN public.registrations r ON r.id=a.registration_id
      JOIN public.hotspot_logins h ON h.id=$2 WHERE a.id=$1`, [operation, loginId])).rows[0];
    assert.equal(state.status, 'succeeded', String(state.last_error_code));
    assert.deepEqual(created, ['holiday']);
    assert.equal(state.registration_status, 'verified');
    assert.equal(state.is_holiday_guest, true); assert.equal(state.access_duration_hours, 720);
    assert.equal(state.holiday_decision, 'approved');
    assert.equal(state.expires_at.getTime(), target.getTime());
    assert.equal(state.active, true); assert.equal(state.profile, 'holiday');
    assert.equal(state.ends_at.getTime(), target.getTime());
    assert.equal(state.audits, 1);
  } finally {
    await cleanup(registrationId, actor);
  }
});

test('Holiday approval PostgreSQL: schema rules reject inconsistent rows', { timeout: 15000 }, async () => {
  const actor = 'holiday-db-' + randomUUID();
  let registrationId: number | undefined;
  try {
    registrationId = (await pool.query(`INSERT INTO public.registrations(email,status) VALUES($1,'pending') RETURNING id`,
      [actor + '@example.invalid'])).rows[0].id;
    // A decision needs a request, a time and an actor.
    await assert.rejects(pool.query("UPDATE public.registrations SET holiday_decision='approved',holiday_decided_at=now(),holiday_decided_by='x' WHERE id=$1", [registrationId]), { code: '23514' });
    await assert.rejects(pool.query("UPDATE public.registrations SET holiday_requested_at=now(),holiday_decision='maybe',holiday_decided_at=now(),holiday_decided_by='x' WHERE id=$1", [registrationId]), { code: '23514' });
    await assert.rejects(pool.query("UPDATE public.registrations SET holiday_requested_at=now(),holiday_decision='approved' WHERE id=$1", [registrationId]), { code: '23514' });
    // Ordinary extensions keep the fixed durations; only holiday approvals may use the remaining hours.
    const at = new Date();
    await assert.rejects(pool.query(`INSERT INTO public.guest_access_extensions(id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at)
      VALUES($1,$2,'x',$1,696,$3,$3::timestamptz+interval '696 hours')`, [randomUUID(), registrationId, at]), { code: '23514' });
    await assert.rejects(pool.query(`INSERT INTO public.guest_access_extensions(id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at,kind)
      VALUES($1,$2,'x',$1,721,$3,$3::timestamptz+interval '721 hours','holiday_approval')`, [randomUUID(), registrationId, at]), { code: '23514' });
    await assert.rejects(pool.query(`INSERT INTO public.guest_access_extensions(id,registration_id,requested_by,idempotency_key,duration_hours,previous_expires_at,new_expires_at,kind)
      VALUES($1,$2,'x',$1,24,$3,$3::timestamptz+interval '24 hours','other')`, [randomUUID(), registrationId, at]), { code: '23514' });
  } finally {
    await cleanup(registrationId, actor);
  }
});
