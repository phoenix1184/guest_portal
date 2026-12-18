import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beatOnce, startPortalHeartbeat } from '../../../prod/src/lib/prod-src-lib-portal-heartbeat.js';

test('Portal heartbeat: one upsert of the single row', async () => {
  const statements: string[] = [];
  await beatOnce({ query: async text => { statements.push(text); } });
  assert.equal(statements.length, 1);
  assert.match(statements[0]!, /INSERT INTO public\.portal_heartbeat \(id, beat_at\) VALUES \(1, clock_timestamp\(\)\) ON CONFLICT \(id\) DO UPDATE/);
});

test('Portal heartbeat: a failing write logs once per outage and never throws; recovery re-arms the log', async () => {
  let fail = true, writes = 0;
  const warnings: Record<string, unknown>[] = [];
  const stop = startPortalHeartbeat({ warn: fields => { warnings.push(fields); } },
    { query: async () => { writes += 1; if (fail) throw Object.assign(new Error('secret detail'), { code: '42P01' }); } }, 5);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.ok(writes >= 3);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], { event: 'guest_portal_heartbeat_failed', errorCode: '42P01' });
  assert.ok(!JSON.stringify(warnings).includes('secret detail'));
  fail = false;
  await new Promise(resolve => setTimeout(resolve, 40));
  fail = true;
  await new Promise(resolve => setTimeout(resolve, 40));
  stop();
  assert.equal(warnings.length, 2);
});

test('Portal heartbeat: starts before the listener, because Fastify rejects new hooks once it listens', async () => {
  const { readFileSync } = await import('node:fs');
  const server = readFileSync('prod/src/prod-src-server.ts', 'utf8');
  const heartbeat = server.indexOf('startPortalHeartbeat(app.log)');
  assert.ok(heartbeat > 0);
  assert.ok(heartbeat < server.indexOf('await app.listen('), 'heartbeat hook must be registered before app.listen');
});
