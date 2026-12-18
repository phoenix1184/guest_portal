import test from 'node:test';
import assert from 'node:assert/strict';
import { portalReadiness, PORTAL_HEARTBEAT_MAX_AGE_SECONDS } from '../dist/admin-prod-src-portal-readiness.js';

const db = rows => ({ calls: [], async query(text, values) { this.calls.push({ text, values }); if (rows instanceof Error) throw rows; return { rows }; } });

test('portal readiness: fresh heartbeat is ok, old one is stale', async () => {
  const fresh = db([{ fresh: true }]);
  assert.equal(await portalReadiness(fresh), 'ok');
  assert.deepEqual(fresh.calls[0].values, [PORTAL_HEARTBEAT_MAX_AGE_SECONDS]);
  assert.match(fresh.calls[0].text, /FROM public\.portal_heartbeat WHERE id = 1/);
  assert.equal(await portalReadiness(db([{ fresh: false }])), 'stale');
  assert.equal(await portalReadiness(db([{ fresh: null }])), 'stale');
});

test('portal readiness: missing row or unreadable table is unknown, never ok', async () => {
  assert.equal(await portalReadiness(db([])), 'unknown');
  assert.equal(await portalReadiness(db(new Error('relation "public.portal_heartbeat" does not exist'))), 'unknown');
});
