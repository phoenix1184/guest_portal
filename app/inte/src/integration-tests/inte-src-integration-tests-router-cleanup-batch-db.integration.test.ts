import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import type { PoolClient } from 'pg';
import { pool } from '../../../prod/src/db/prod-src-db-index.js';

before(async () => {
  assert.equal(process.env.APP_ENV,'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db,'guest_portal_test');
  assert.equal(identity.role,'guest_portal_test_runner');
  const indexes = (await pool.query("SELECT to_regclass('public.router_cleanup_jobs_one_open_per_target') AS current_index,to_regclass('public.router_cleanup_jobs_one_open') AS old_index")).rows[0];
  assert.ok(indexes.current_index,'Apply reviewed migration 026 to the test database before these tests.');
  assert.equal(indexes.old_index,null);
});
after(async () => { await pool.end(); });

type Fixture = { client: PoolClient; ids: string[]; insert: (name: string,actor?: string) => Promise<string> };
const target = () => 'guest-820001-820001-' + randomUUID().replaceAll('-','').slice(0,8);
async function fixture(run: (f: Fixture) => Promise<void>): Promise<void> {
  const client = await pool.connect(), ids: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    const insert = async (name: string,actor = 'batch-db-fixture'): Promise<string> => {
      const id = randomUUID();
      await client.query('INSERT INTO public.router_cleanup_jobs(id,requested_by,target_username) VALUES($1,$2,$3)',[id,actor,name]);
      ids.push(id); return id;
    };
    await run({ client,ids,insert });
  } finally {
    try {
      await client.query('ROLLBACK');
      const remaining = await client.query('SELECT count(*)::int AS count FROM public.router_cleanup_jobs WHERE id=ANY($1::uuid[])',[ids]);
      assert.equal(remaining.rows[0].count,0,'Every fixture job must be rolled back.');
    } finally { client.release(); }
  }
}
async function rejected(client: PoolClient,work: () => Promise<unknown>,code: string,constraint?: string): Promise<void> {
  await client.query('SAVEPOINT expected_failure');
  try {
    await assert.rejects(work(),(error: unknown) => {
      const value = error as { code?: string; constraint?: string };
      assert.equal(value.code,code);
      if (constraint) assert.equal(value.constraint,constraint);
      return true;
    });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
    await client.query('RELEASE SAVEPOINT expected_failure');
  }
}

test('Cleanup batch DB: different targets admit simultaneous nonexecuting previews', async () => {
  await fixture(async f => {
    await f.insert(target()); await f.insert(target()); await f.insert(target(),'another-actor');
    const jobs = (await f.client.query('SELECT status,confirmed_at,claim_token FROM public.router_cleanup_jobs WHERE id=ANY($1::uuid[])',[f.ids])).rows;
    assert.equal(jobs.length,3);
    assert.ok(jobs.every(job => job.status==='preview_pending' && job.confirmed_at===null && job.claim_token===null));
  });
});
test('Cleanup batch DB: an open target is unique across both same and different actors', async () => {
  await fixture(async f => {
    const name = target(); await f.insert(name);
    for (const actor of ['batch-db-fixture','another-actor']) await rejected(f.client,() => f.insert(name,actor),'23505','router_cleanup_jobs_one_open_per_target');
    assert.equal(f.ids.length,1);
  });
});
test('Cleanup batch DB: every active state keeps duplicate targets blocked', async () => {
  await fixture(async f => {
    const name = target(), actor = 'batch-db-fixture', id = await f.insert(name,actor), digest = 'ab'.repeat(32);
    const plan = { version: 2,actor,username: name,registrationId: 820001,createdAt: Date.now(),databaseDigest: 'cd'.repeat(32),entries: { users: [],sessions: [],cookies: [] },digest };
    const steps: [string,string,unknown[]][] = [
      ['preview_pending','',[]],
      ['preview_running',"UPDATE public.router_cleanup_jobs SET status='preview_running',claim_token=$2::uuid,lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1",[id,randomUUID()]],
      ['awaiting_confirmation',"UPDATE public.router_cleanup_jobs SET status='awaiting_confirmation',plan_json=$2::jsonb,plan_digest=$3,plan_expires_at=clock_timestamp()+interval '90 seconds',claim_token=NULL,lease_until=NULL WHERE id=$1",[id,JSON.stringify(plan),digest]],
      ['execution_pending',"UPDATE public.router_cleanup_jobs SET status='execution_pending',confirmed_digest=$2,confirmed_at=clock_timestamp() WHERE id=$1",[id,digest]],
      ['executing',"UPDATE public.router_cleanup_jobs SET status='executing',claim_token=$2::uuid,lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1",[id,randomUUID()]]
    ];
    for (const [status,sql,values] of steps) {
      if (sql) await f.client.query(sql,values);
      assert.equal((await f.client.query('SELECT status FROM public.router_cleanup_jobs WHERE id=$1',[id])).rows[0].status,status);
      await rejected(f.client,() => f.insert(name,'another-actor'),'23505','router_cleanup_jobs_one_open_per_target');
    }
  });
});
test('Cleanup batch DB: identity immutability and preview-first transitions remain enforced', async () => {
  await fixture(async f => {
    const id = await f.insert(target());
    await rejected(f.client,() => f.client.query('UPDATE public.router_cleanup_jobs SET target_username=$2 WHERE id=$1',[id,target()]),'P0001');
    await rejected(f.client,() => f.client.query("UPDATE public.router_cleanup_jobs SET status='executing' WHERE id=$1",[id]),'P0001');
    await rejected(f.client,() => f.client.query("INSERT INTO public.router_cleanup_jobs(id,requested_by,target_username,status) VALUES($1,$2,$3,'execution_pending')",[randomUUID(),'batch-db-fixture',target()]),'P0001');
    assert.equal((await f.client.query('SELECT status FROM public.router_cleanup_jobs WHERE id=$1',[id])).rows[0].status,'preview_pending');
  });
});
for (const status of ['cancelled','expired']) test('Cleanup batch DB: terminal preview releases only its own target / ' + status, async () => {
  await fixture(async f => {
    const name = target(), other = target(), id = await f.insert(name), otherId = await f.insert(other);
    await f.client.query('UPDATE public.router_cleanup_jobs SET status=$2,completed_at=clock_timestamp() WHERE id=$1',[id,status]);
    await f.insert(name,'another-actor');
    await rejected(f.client,() => f.insert(other,'another-actor'),'23505','router_cleanup_jobs_one_open_per_target');
    assert.equal((await f.client.query('SELECT status FROM public.router_cleanup_jobs WHERE id=$1',[otherId])).rows[0].status,'preview_pending');
    assert.equal(f.ids.length,3);
  });
});
