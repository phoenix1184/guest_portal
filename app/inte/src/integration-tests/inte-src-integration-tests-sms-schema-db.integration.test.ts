import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import type { PoolClient } from 'pg';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { hashSmsOtp } from '../../../prod/src/lib/prod-src-lib-sms-otp-crypto.js';
import { deleteGuestData } from '../../../prod/src/lib/prod-src-lib-delete-guest-data.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db, current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
  const tables = (await pool.query("SELECT to_regclass('public.sms_otp_challenges') AS challenges, to_regclass('public.sms_otp_security_budgets') AS budgets")).rows[0];
  assert.ok(tables.challenges && tables.budgets, 'Apply reviewed migration 014 to the test database before running these tests.');
});
after(async () => { await pool.end(); });

type Fixture = { client: PoolClient; registrationId: number; deviceId: number; id: string; digest: string };
async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const registrationId = (await client.query(
      "INSERT INTO public.registrations(email,status) VALUES($1,'pending') RETURNING id",
      ['sms-schema-' + randomUUID() + '@example.invalid'])).rows[0].id as number;
    const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
    const deviceId = (await client.query(
      "INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type) VALUES($1,$2,'pending','initial') RETURNING id",
      [registrationId, mac])).rows[0].id as number;
    const id = randomUUID();
    const digest = hashSmsOtp('482739', id, 'sms-schema-test-only-key'.padEnd(32, 'x'));
    await client.query(`INSERT INTO public.sms_otp_challenges
      (id,registration_id,device_id,phone,code_hash,code_length,purpose,max_attempts,expires_at)
      VALUES($1,$2,$3,'+41790000000',$4,6,'initial_registration',5,now()+interval '10 minutes')`,
      [id, registrationId, deviceId, digest]);
    await run({ client, registrationId, deviceId, id, digest });
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
async function rejected(client: PoolClient, statement: string, values: unknown[], code: string, constraint?: string): Promise<void> {
  await client.query('SAVEPOINT expected_failure');
  try {
    await assert.rejects(client.query(statement, values), (error: unknown) => {
      assert.ok(error !== null && typeof error === 'object');
      const detail = error as { code?: string; constraint?: string };
      assert.equal(detail.code, code);
      if (constraint) assert.equal(detail.constraint, constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
    await client.query('RELEASE SAVEPOINT expected_failure');
  }
}

test('SMS admin deletion DB: removes pending/consumed challenges and retains security budgets', async () => {
  for (const state of ['pending', 'consumed']) {
    await fixture(async ({ client, registrationId, deviceId, id }) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [registrationId]);
      await client.query("UPDATE public.registrations SET registration_method='sms',email=NULL,phone='+41790000000' WHERE id=$1", [registrationId]);
      if (state === 'consumed') {
        await client.query("UPDATE public.sms_otp_challenges SET status='consumed',consumed_at=now(),dispatch_status='accepted',accepted_at=now() WHERE id=$1", [id]);
      }
      const key = randomBytes(32).toString('hex');
      await client.query("INSERT INTO public.sms_otp_security_budgets(budget_key,used,expires_at) VALUES($1,2,now()+interval '1 hour')", [key]);
      await deleteGuestData(client, registrationId, 'sms-admin-deletion-test');
      for (const table of ['registrations', 'registration_devices', 'sms_otp_challenges']) {
        const value = table === 'registration_devices' ? deviceId : table === 'sms_otp_challenges' ? id : registrationId;
        assert.equal((await client.query(`SELECT id FROM public.${table} WHERE id=$1`, [value])).rowCount, 0);
      }
      assert.equal((await client.query('SELECT used FROM public.sms_otp_security_budgets WHERE budget_key=$1', [key])).rows[0].used, 2);
    });
  }
});

test('SMS admin deletion DB: rejects cross-registration SMS references in both directions without deleting data', async () => {
  for (const direction of ['incoming', 'outgoing']) {
    await fixture(async ({ client, registrationId, deviceId, id }) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [registrationId]);
      const foreignRegistration = (await client.query('INSERT INTO public.registrations(email) VALUES($1) RETURNING id', ['sms-admin-foreign-' + randomUUID() + '@example.invalid'])).rows[0].id;
      const foreignDevice = (await client.query('INSERT INTO public.registration_devices(registration_id,client_mac) VALUES($1,$2) RETURNING id', [foreignRegistration, '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase()])).rows[0].id;
      await client.query(direction === 'incoming' ? 'UPDATE public.sms_otp_challenges SET registration_id=$2 WHERE id=$1' : 'UPDATE public.sms_otp_challenges SET device_id=$2 WHERE id=$1', [id, direction === 'incoming' ? foreignRegistration : foreignDevice]);
      await assert.rejects(deleteGuestData(client, registrationId, 'sms-admin-deletion-test'), /CROSS_REGISTRATION_REFERENCE/);
      assert.equal((await client.query('SELECT id FROM public.registrations WHERE id=$1', [registrationId])).rowCount, 1);
      assert.equal((await client.query('SELECT id FROM public.registration_devices WHERE id=$1', [deviceId])).rowCount, 1);
      assert.equal((await client.query('SELECT id FROM public.sms_otp_challenges WHERE id=$1', [id])).rowCount, 1);
    });
  }
});

test('SMS schema DB: stores HMAC and configured limits without an OTP plaintext column', async () => {
  await fixture(async ({ client, id, digest }) => {
    const row = (await client.query('SELECT * FROM public.sms_otp_challenges WHERE id=$1', [id])).rows[0];
    assert.equal(row.code_hash, digest);
    assert.notEqual(row.code_hash, '482739');
    assert.equal(row.code_length, 6);
    assert.equal(row.max_attempts, 5);
    assert.equal(row.attempt_count, 0);
    assert.equal(row.status, 'pending');
    assert.equal(row.dispatch_status, 'pending');
    assert.equal(row.consumed_at, null);
    assert.equal(row.accepted_at, null);
    assert.ok(new Date(row.expires_at).getTime() > new Date(row.created_at).getTime());
    const columns = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='sms_otp_challenges'")).rows.map(row => row.column_name);
    for (const forbidden of ['code', 'otp', 'otp_code', 'text', 'message_text']) assert.equal(columns.includes(forbidden), false);
  });
});

test('SMS schema DB: checks phone, digest, code length, purpose, states, limits and timestamps', async () => {
  await fixture(async ({ client, id }) => {
    const cases: Array<[string, unknown[], string]> = [
      ['phone=$2', [id, '0790000000'], 'sms_otp_phone_check'],
      ['phone=$2', [id, '+012345678'], 'sms_otp_phone_check'],
      ['code_hash=$2', [id, '482739'], 'sms_otp_hash_check'],
      ['code_length=$2', [id, 3], 'sms_otp_length_check'],
      ['code_length=$2', [id, 7], 'sms_otp_length_check'],
      ['purpose=$2', [id, 'unsupported'], 'sms_otp_purpose_check'],
      ['status=$2', [id, 'unsupported'], 'sms_otp_status_check'],
      ['dispatch_status=$2', [id, 'Delivered'], 'sms_otp_dispatch_check'],
      ['attempt_count=$2', [id, -1], 'sms_otp_attempts_check'],
      ['attempt_count=$2', [id, 6], 'sms_otp_attempts_check'],
      ['max_attempts=$2', [id, 0], 'sms_otp_attempts_check'],
      ['expires_at=created_at', [id], 'sms_otp_expiry_check'],
      ["status='consumed'", [id], 'sms_otp_consumed_check'],
      ['consumed_at=now()', [id], 'sms_otp_consumed_check'],
      ["dispatch_status='accepted'", [id], 'sms_otp_accepted_check'],
      ['accepted_at=now()', [id], 'sms_otp_accepted_check'],
      ["status='locked'", [id], 'sms_otp_locked_check'],
      ["status='consumed',consumed_at=now()", [id], 'sms_otp_consumed_dispatch_check']
    ];
    for (const [assignment, values, constraint] of cases) {
      await rejected(client, `UPDATE public.sms_otp_challenges SET ${assignment} WHERE id=$1`, values, '23514', constraint);
    }
  });
});

test('SMS schema DB: only one pending challenge per device; explicit expiry permits replacement', async () => {
  await fixture(async ({ client, id }) => {
    const replacement = randomUUID();
    const statement = `INSERT INTO public.sms_otp_challenges
      (id,registration_id,device_id,phone,code_hash,code_length,purpose,max_attempts,expires_at)
      SELECT $2,registration_id,device_id,phone,code_hash,code_length,purpose,max_attempts,expires_at
      FROM public.sms_otp_challenges WHERE id=$1`;
    await rejected(client, statement, [id, replacement], '23505', 'sms_otp_pending_device_unique');
    await client.query("UPDATE public.sms_otp_challenges SET status='expired',updated_at=now() WHERE id=$1", [id]);
    assert.equal((await client.query(statement, [id, replacement])).rowCount, 1);
    assert.equal((await client.query("SELECT count(*)::integer AS count FROM public.sms_otp_challenges WHERE device_id=(SELECT device_id FROM public.sms_otp_challenges WHERE id=$1) AND status='pending'", [id])).rows[0].count, 1);
  });
});

test('SMS schema DB: accepted and uncertain dispatches can be marked consumed; locked requires exhausted attempts', async () => {
  for (const dispatch of ['accepted', 'outcome_unknown']) {
    await fixture(async ({ client, id }) => {
      await client.query(`UPDATE public.sms_otp_challenges
        SET dispatch_status=$2,accepted_at=CASE WHEN $2='accepted' THEN now() ELSE NULL END,
            status='consumed',consumed_at=now(),updated_at=now() WHERE id=$1`, [id, dispatch]);
      assert.equal((await client.query('SELECT status FROM public.sms_otp_challenges WHERE id=$1', [id])).rows[0].status, 'consumed');
    });
  }
  await fixture(async ({ client, id }) => {
    await client.query("UPDATE public.sms_otp_challenges SET status='locked',attempt_count=max_attempts,updated_at=now() WHERE id=$1", [id]);
    assert.equal((await client.query('SELECT status FROM public.sms_otp_challenges WHERE id=$1', [id])).rows[0].status, 'locked');
  });
});

test('SMS schema DB: foreign keys reject missing parents and deletion cascades remove challenges', async () => {
  await fixture(async ({ client, id }) => {
    await rejected(client, 'UPDATE public.sms_otp_challenges SET registration_id=$2 WHERE id=$1', [id, -2147483648], '23503');
    await rejected(client, 'UPDATE public.sms_otp_challenges SET device_id=$2 WHERE id=$1', [id, -2147483648], '23503');
  });
  for (const parent of ['device', 'registration']) {
    await fixture(async ({ client, id, deviceId, registrationId }) => {
      if (parent === 'device') await client.query('DELETE FROM public.registration_devices WHERE id=$1', [deviceId]);
      else await client.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
      assert.equal((await client.query('SELECT id FROM public.sms_otp_challenges WHERE id=$1', [id])).rowCount, 0);
    });
  }
});

test('SMS schema DB: budget keys and counters are constrained and expiry is stored', async () => {
  await fixture(async ({ client }) => {
    const key = randomBytes(32).toString('hex');
    const statement = "INSERT INTO public.sms_otp_security_budgets(budget_key,used,expires_at) VALUES($1,$2,now()+interval '1 hour')";
    await rejected(client, statement, ['raw-phone-number', 1], '23514', 'sms_otp_budget_key_check');
    await rejected(client, statement, [key, 0], '23514', 'sms_otp_budget_used_check');
    await rejected(client, statement, [key, -1], '23514', 'sms_otp_budget_used_check');
    await client.query(statement, [key, 1]);
    await rejected(client, statement, [key, 1], '23505');
    const row = (await client.query('SELECT used,expires_at > now() AS future FROM public.sms_otp_security_budgets WHERE budget_key=$1', [key])).rows[0];
    assert.equal(row.used, 1);
    assert.equal(row.future, true);
  });
});
