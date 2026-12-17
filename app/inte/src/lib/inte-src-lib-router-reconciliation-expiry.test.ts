import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { createRouterReconciliationObserver } from '../../../prod/src/lib/prod-src-lib-router-reconciliation-observer.js';
import { ROUTER_REFERENCE_INVENTORY_SQL } from '../../../prod/src/lib/prod-src-lib-router-reference-inventory.js';

const databaseEnd = '2026-11-05T15:00:12.345Z';
const cases = [
  ['exact', databaseEnd, 'valid', databaseEnd, 'matched'],
  ['same UTC minute', databaseEnd, 'valid', '2026-11-05T15:00:59.999Z', 'matched'],
  ['minute boundary', '2026-11-05T15:00:59.999Z', 'valid', '2026-11-05T15:01:00.000Z', 'different'],
  ['different day', databaseEnd, 'valid', '2026-11-06T15:00:12.345Z', 'different'],
  ['missing marker', databaseEnd, 'missing', null, 'marker_missing'],
  ['invalid marker', databaseEnd, 'invalid', null, 'marker_invalid'],
  ['malformed valid marker', databaseEnd, 'valid', 'invalid', 'marker_invalid'],
  ['missing DB end', null, 'valid', databaseEnd, 'database_missing']
] as const;

for (const registrationId of [1, 9, 42]) for (const [name, dbEnd, markerState, markerEnd, expected] of cases) {
  test('Production expiry observer: registration ' + registrationId + ' / ' + name, async () => {
    const username = `guest-${registrationId}-24-abcdef12`;
    const row = { registration_id: registrationId, device_id: 24, mikrotik_username: username,
      mikrotik_user_id: '*10', expected_presence: 'present', source_kind: 'hotspot_login',
      operation_status: null, reference_valid: true, database_ends_at: dbEnd };
    const snapshot = { users: [{ id: '*10', username, expiry: { state: markerState, expiresAt: markerEnd } }],
      sessions: [], cookies: [] };
    const original = JSON.stringify({ row, snapshot });
    let reads = 0, snapshots = 0;
    const database = { async query(sql: string) {
      assert.equal(sql, ROUTER_REFERENCE_INVENTORY_SQL); reads++;
      return { rows: [structuredClone(row)] };
    } } as unknown as Pick<PoolClient, 'query'>;
    const observe = createRouterReconciliationObserver({ database, now: () => 1000,
      snapshot: async () => { snapshots++; return structuredClone(snapshot); } });
    const output = await observe(new AbortController().signal);
    const report = output.result.report as { rows: unknown[]; orphans: unknown[];
      expiryComparisons: { comparison: { state: string; databaseEndsAt: string | null; routerEndsAt: string | null } }[] };
    assert.equal(reads, 2); assert.equal(snapshots, 1);
    assert.equal(report.rows.length, 1); assert.equal(report.orphans.length, 0);
    assert.equal(report.expiryComparisons.length, 1);
    const comparison = report.expiryComparisons[0]!.comparison;
    assert.equal(comparison.state, expected);
    assert.equal(comparison.databaseEndsAt, dbEnd);
    assert.equal(comparison.routerEndsAt, markerState === 'valid' && markerEnd !== 'invalid' ? markerEnd : null);
    assert.equal(output.result.state, expected === 'matched' ? 'aligned' : 'differences');
    assert.equal(JSON.stringify({ row, snapshot }), original);
  });
}

test('Production expiry inventory: stored device deadline without reconstructed registration deadline', () => {
  assert.ok(ROUTER_REFERENCE_INVENTORY_SQL.includes('count(*)=1 AND count(h.ends_at)=1'));
  assert.ok(ROUTER_REFERENCE_INVENTORY_SQL.includes('min(LEAST(h.ends_at,COALESCE(r.expires_at,h.ends_at)))'));
  assert.ok(!ROUTER_REFERENCE_INVENTORY_SQL.includes('r.verified_at+make_interval'));
  assert.ok(ROUTER_REFERENCE_INVENTORY_SQL.includes('h.mikrotik_user_id IS NOT DISTINCT FROM i.mikrotik_user_id'));
});
