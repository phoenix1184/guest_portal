import { readServerSource } from './server-source.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = readServerSource('js');
const start = source.indexOf('function watchPortalHeartbeat()');
const body = source.slice(start, source.indexOf('})();', start));

test('portal warning banner: shown only for a stale heartbeat, polls /readyz, keeps state on network errors', () => {
  assert.ok(start > 0);
  assert.match(body, /fetch\("\/readyz"/);
  assert.match(body, /banner\.hidden = body\.portal !== "stale";/);
  assert.match(body, /role", "alert"/);
  assert.match(body, /catch \{[^}]*keep the last state/);
  assert.match(body, /setInterval\(check, 30000\)/);
});
