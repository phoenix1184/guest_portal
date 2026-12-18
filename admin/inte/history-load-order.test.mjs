import { readServerSource } from './server-source.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

// The history script runs in the browser; check that a late answer of an older request cannot render.
const source = readServerSource('js');
const start = source.indexOf('async function loadHistory(');
const end = source.indexOf('\n    }\n', source.indexOf('options.throwOnError', start));
const body = source.slice(start, end);

test('history: only the newest request renders results and errors', () => {
  assert.ok(start > 0 && end > start);
  assert.match(source.slice(start - 300, start), /let historyLoadId = 0;/);
  assert.match(body, /const loadId = \+\+historyLoadId;/);
  const afterJson = body.indexOf('await response.json()');
  const guardAfterJson = body.indexOf('if (loadId !== historyLoadId) return;', afterJson);
  assert.ok(afterJson > 0 && guardAfterJson > afterJson);
  assert.ok(guardAfterJson < body.indexOf('renderHistory(items)'), 'guard must run before rendering');
  const catchAt = body.indexOf('catch (error)');
  assert.ok(body.indexOf('if (loadId !== historyLoadId) return;', catchAt) > catchAt, 'a stale error must stay silent');
});
