import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import type { PoolClient } from 'pg';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';
import { encryptCredential, decryptCredential } from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
  assert.ok((await pool.query("SELECT to_regclass('public.guest_activation_operations') AS object")).rows[0].object);
});
after(async () => { await pool.end(); });

type Fixture = { client: PoolClient; registrationId: number; deviceId: number; id: string; encrypted: ReturnType<typeof encryptCredential>; password: string };
async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    const registrationId: number = (await client.query(
      'INSERT INTO public.registrations(email) VALUES($1) RETURNING id',
      ['activation-schema-' + randomUUID() + '@example.invalid'])).rows[0].id;
    const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
    const deviceId: number = (await client.query(
      'INSERT INTO public.registration_devices(registration_id,client_mac) VALUES($1,$2) RETURNING id',
      [registrationId, mac])).rows[0].id;
    const id = randomUUID();
    const password = randomBytes(24).toString('base64url');
    const encrypted = encryptCredential(password);
    const username = `guest-${registrationId}-${deviceId}-${id.replaceAll('-','').slice(0,8)}`;
    await client.query(`INSERT INTO public.guest_activation_operations
      (id,registration_id,device_id,mikrotik_username,password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'day',now(),now()+interval '24 hours')`,
      [id,registrationId,deviceId,username,encrypted.ciphertext,encrypted.iv,encrypted.tag]);
    await run({ client,registrationId,deviceId,id,encrypted,password });
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
async function rejected(client: PoolClient, statement: string, values: unknown[], code: string): Promise<void> {
  await client.query('SAVEPOINT expected_failure');
  try {
    await assert.rejects(client.query(statement,values), (error: unknown) => {
      assert.ok(code.split("|").includes((error as { code?: string }).code ?? ""), String((error as { code?: string }).code) + " not in " + code);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
    await client.query('RELEASE SAVEPOINT expected_failure');
  }
}

test('Activation schema DB: current Base64 encryption round-trips and preparation has no live claim', async () => {
  await fixture(async ({ client,id,encrypted,password }) => {
    const row = (await client.query(
      'SELECT status,router_create_state,claim_token,lease_until,password_ciphertext,password_iv,password_tag FROM public.guest_activation_operations WHERE id=$1', [id])).rows[0];
    assert.equal(row.status,'prepared');
    assert.equal(row.router_create_state,'not_started');
    assert.equal(row.claim_token,null);
    assert.equal(row.lease_until,null);
    assert.equal(row.password_ciphertext,encrypted.ciphertext);
    assert.equal(row.password_iv,encrypted.iv);
    assert.equal(row.password_tag,encrypted.tag);
    assert.notEqual(row.password_ciphertext,password);
    assert.equal(decryptCredential({ ciphertext: row.password_ciphertext,iv: row.password_iv,tag: row.password_tag }),password);
    const columns = (await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='guest_activation_operations'")).rows.map(value => value.column_name);
    assert.equal(columns.includes('password'),false);
    assert.equal(columns.includes('password_plaintext'),false);
  });
});

test('Activation schema DB: duplicate device operation and inconsistent registration ownership are rejected', async () => {
  await fixture(async ({ client,id,registrationId,deviceId }) => {
    await rejected(client,`INSERT INTO public.guest_activation_operations
      (id,registration_id,device_id,mikrotik_username,password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at)
      SELECT $2::uuid,registration_id,device_id,
        'guest-'||registration_id::text||'-'||device_id::text||'-'||left(replace($2::uuid::text,'-',''),8),
        password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at
      FROM public.guest_activation_operations WHERE id=$1`,[id,randomUUID()],'23505');
    const foreignId: number = (await client.query('INSERT INTO public.registrations(email) VALUES($1) RETURNING id',
      ['activation-foreign-' + randomUUID() + '@example.invalid'])).rows[0].id;
    await rejected(client,`UPDATE public.guest_activation_operations
      SET registration_id=$2,mikrotik_username='guest-'||$2::integer::text||'-'||device_id::text||'-'||left(replace(id::text,'-',''),8)
      WHERE id=$1`,[id,foreignId],'23503');
    await rejected(client,'DELETE FROM public.registration_devices WHERE id=$1',[deviceId],'23503|23001');
    await rejected(client,'DELETE FROM public.registrations WHERE id=$1',[registrationId],'23503|23001');
  });
});

test('Activation schema DB: invalid credential, claim, retry and completion combinations fail closed', async () => {
  await fixture(async ({ client,id }) => {
    const invalid = [
      "password_iv='abcd'", "password_tag='abcd'", "password_ciphertext='not base64!'",
      "mikrotik_username='unbound-name'", "mikrotik_user_id='*0'",
      "router_create_state='confirmed'", "status='running'",
      "claim_token='00000000-0000-4000-8000-000000000001'::uuid",
      "status='retry_pending'", "next_attempt_at=now()", "status='succeeded'",
      "status='succeeded',completed_at=now()",
      "status='cancelled',completed_at=now()", "status='cleanup_pending'",
      "ends_at=starts_at", "attempt_count=-1"
    ];
    for (const assignment of invalid) {
      await rejected(client,`UPDATE public.guest_activation_operations SET ${assignment} WHERE id=$1`,[id],'23514');
    }
    await client.query(`UPDATE public.guest_activation_operations
      SET status='running',claim_token=$2,lease_until=now()+interval '1 minute',attempt_count=1 WHERE id=$1`,[id,randomUUID()]);
    await client.query(`UPDATE public.guest_activation_operations
      SET status='succeeded',claim_token=NULL,lease_until=NULL,router_create_state='confirmed',
        mikrotik_user_id='*A5',completed_at=now() WHERE id=$1`,[id]);
    await rejected(client,'UPDATE public.guest_activation_operations SET cancellation_requested_at=now() WHERE id=$1',[id],'23514');
    await client.query(`UPDATE public.guest_activation_operations SET status='cleanup_pending',
      completed_at=NULL,cancellation_requested_at=now() WHERE id=$1`,[id]);
    await client.query("UPDATE public.guest_activation_operations SET status='cancelled',completed_at=now() WHERE id=$1",[id]);
  });
});
