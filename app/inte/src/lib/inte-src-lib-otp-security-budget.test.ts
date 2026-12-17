import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetKey, sendBudgets, verificationBudgets, reserveOtpBudgets }
  from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import type { Pool } from 'pg';

const secret = 'a'.repeat(64);

test('budget keys are deterministic, domain separated and contain no raw identity', () => {
  const key = budgetKey(secret, 'send', ['guest@example.test']);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, budgetKey(secret, 'send', ['guest@example.test']));
  assert.notEqual(key, budgetKey(secret, 'verify', ['guest@example.test']));
  assert.notEqual(key, budgetKey('b'.repeat(64), 'send', ['guest@example.test']));
  assert.throws(() => budgetKey('', 'send', []));
});

test('send limits bind separately to recipient and device, not source IP', () => {
  const a = sendBudgets(secret, 'a@example.test', 'AA:BB:CC:DD:EE:FF');
  const b = sendBudgets(secret, 'a@example.test', '00:11:22:33:44:55');
  assert.equal(a[0].key, b[0].key);
  assert.notEqual(a[1].key, b[1].key);
  assert.deepEqual(a.map(x => [x.maximum, x.seconds]), [[1, 60], [1, 60], [5, 3600], [5, 3600], [100, 3600], [500, 86400]]);
});

test('global email send limits bind neither recipient nor device and preserve the four existing limits', () => {
  const a = sendBudgets(secret, 'first@example.test', 'device-a', { maxPerHour: 12, maxPerDay: 40 });
  const b = sendBudgets(secret, 'second@example.test', 'device-b', { maxPerHour: 12, maxPerDay: 40 });
  assert.equal(a.length, 6);
  assert.deepEqual(a.slice(0, 4).map(value => [value.maximum, value.seconds]), [[1, 60], [1, 60], [5, 3600], [5, 3600]]);
  assert.deepEqual(a.slice(4), b.slice(4));
  assert.deepEqual(a.slice(4).map(value => [value.maximum, value.seconds]), [[12, 3600], [40, 86400]]);
  assert.equal(new Set(a.map(value => value.key)).size, 6);
});

test('changing a global email maximum does not reset its budget identity', () => {
  const a = sendBudgets(secret, 'first@example.test', 'device-a', { maxPerHour: 12, maxPerDay: 40 });
  const b = sendBudgets(secret, 'first@example.test', 'device-a', { maxPerHour: 13, maxPerDay: 41 });
  assert.deepEqual(a.map(value => value.key), b.map(value => value.key));
  assert.notEqual(a[4].key, a[5].key);
});

test('global email send limits reject invalid values and accept PostgreSQL integer boundaries', () => {
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, 2147483648, Number.MAX_SAFE_INTEGER, '12']) {
    for (const field of ['maxPerHour', 'maxPerDay']) {
      const limits = { maxPerHour: 12, maxPerDay: 40, [field]: value };
      assert.throws(() => sendBudgets(secret, 'first@example.test', 'device-a', limits as never), /Invalid global email send limits/);
    }
  }
  assert.throws(() => sendBudgets(secret, 'first@example.test', 'device-a', null as never), /Invalid global email send limits/);
  const limits = sendBudgets(secret, 'first@example.test', 'device-a', { maxPerHour: 1, maxPerDay: 2147483647 });
  assert.equal(limits[4].maximum, 1);
  assert.equal(limits[5].maximum, 2147483647);
});

test('replacement OTP does not reset recipient/device verification budget', () => {
  const a = verificationBudgets(secret, 'a@example.test', 'AA:BB:CC:DD:EE:FF', 1);
  const b = verificationBudgets(secret, 'a@example.test', 'AA:BB:CC:DD:EE:FF', 2);
  assert.notEqual(a[0].key, b[0].key);
  assert.deepEqual(a.slice(1), b.slice(1));
  assert.equal(a[0].maximum, 5);
  assert.throws(() => verificationBudgets(secret, 'a', 'b', 0));
});

test('invalid or duplicate budgets are rejected before opening a database connection', async () => {
  const pool = { connect: () => { throw new Error('unexpected connection'); } } as unknown as Pool;
  await assert.rejects(reserveOtpBudgets(pool, []), /Invalid OTP budgets/);
  const budget = sendBudgets(secret, 'a', 'b')[0];
  await assert.rejects(reserveOtpBudgets(pool, [budget, budget]), /Invalid OTP budget/);
});

import { budgetAlertLevel, setBudgetAlertHandler, type BudgetAlert } from '../../../prod/src/lib/prod-src-lib-otp-security-budget.js';
import { createBudgetAlertNotifier } from '../../../prod/src/lib/prod-src-lib-gotify.js';

test('budget alarm level fires once at 80 percent and once when full', () => {
  assert.equal(budgetAlertLevel(79, 100), null);
  assert.equal(budgetAlertLevel(80, 100), 'warn');
  assert.equal(budgetAlertLevel(81, 100), null);
  assert.equal(budgetAlertLevel(100, 100), 'full');
  assert.equal(budgetAlertLevel(4, 5), 'warn');
  assert.equal(budgetAlertLevel(3, 4), null);
  assert.equal(budgetAlertLevel(1, 1), 'full');
});

test('reserveOtpBudgets reports only alert-marked budgets and only after commit', async () => {
  const seen: BudgetAlert[] = [];
  setBudgetAlertHandler(alert => { seen.push(alert); });
  try {
    const used = new Map<string, number>([['a'.repeat(64), 80], ['b'.repeat(64), 3]]);
    const calls: string[] = [];
    const pool = { connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        calls.push(String(sql).trim().split(/\s+/)[0]);
        if (String(sql).includes('INSERT INTO')) return { rows: [{ used: used.get(String(params?.[0])) }] };
        return { rows: [] };
      },
      release: () => undefined
    }) } as unknown as Pool;
    const result = await reserveOtpBudgets(pool, [
      { key: 'a'.repeat(64), maximum: 100, seconds: 3600, alert: 'Test global' },
      { key: 'b'.repeat(64), maximum: 5, seconds: 60 }
    ]);
    assert.deepEqual(result, { allowed: true });
    assert.deepEqual(seen, [{ label: 'Test global', level: 'warn', used: 80, maximum: 100 }]);
    assert.equal(calls.at(-1), 'COMMIT');
  } finally {
    setBudgetAlertHandler(undefined);
  }
});

test('a failing alarm handler never changes the budget result', async () => {
  setBudgetAlertHandler(() => { throw new Error('boom'); });
  try {
    const pool = { connect: async () => ({
      query: async (sql: string) => String(sql).includes('INSERT INTO') ? { rows: [{ used: 5 }] } : { rows: [] },
      release: () => undefined
    }) } as unknown as Pool;
    assert.deepEqual(await reserveOtpBudgets(pool, [{ key: 'c'.repeat(64), maximum: 5, seconds: 60, alert: 'x' }]), { allowed: true });
  } finally {
    setBudgetAlertHandler(undefined);
  }
});

test('budget alarm notifier is silent in the test environment', () => {
  let fetched = 0;
  const notify = createBudgetAlertNotifier((async () => { fetched += 1; return new Response('{}'); }) as never);
  notify({ label: 'x', level: 'full', used: 5, maximum: 5 });
  assert.equal(fetched, 0);
});
