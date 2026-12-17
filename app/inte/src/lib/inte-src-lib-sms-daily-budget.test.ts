import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import {
  smsBudgetKey, smsSendBudgets, reserveSmsBudgets, type EnabledSmsConfig
} from "../../../prod/src/lib/prod-src-lib-sms-registration.js";

const sms: EnabledSmsConfig = {
  enabled: true, provider: { name: "seven", apiKey: "unit-test-only-token" }, sender: "DailyBudgetTest", allowedCountries: ["CH"],
  otpLength: 6, otpTtlMinutes: 10, otpMaxAttempts: 5, resendCooldownSeconds: 60,
  sendMaxPerPhoneHour: 3, sendMaxPerDeviceHour: 3, sendMaxPerHour: 30, sendMaxPerDay: 60,
  requestTimeoutMs: 10000, otpHmacSecret: "unit-test-only-daily-budget-key".padEnd(32, "x")
};
const phone = "+41791234567";
const clientMac = "02:AA:BB:CC:DD:01";

test("SMS daily budget: adds the configured 24-hour cap while preserving existing send budgets", () => {
  const budgets = smsSendBudgets(sms, phone, clientMac);
  assert.equal(budgets.length, 5);
  assert.deepEqual(budgets.map(budget => [budget.maximum, budget.seconds]), [
    [1, 60], [3, 3600], [3, 3600], [30, 3600], [60, 86400]
  ]);
  assert.equal(budgets[4]!.key, smsBudgetKey(sms.otpHmacSecret, "send-global-day", []));
  assert.notEqual(budgets[4]!.key, budgets[3]!.key);
  assert.equal(new Set(budgets.map(budget => budget.key)).size, 5);
});

test("SMS daily budget: changing recipient and device never changes the global daily identity", () => {
  const first = smsSendBudgets(sms, phone, clientMac);
  const second = smsSendBudgets(sms, "+41791234568", "02:AA:BB:CC:DD:02");
  assert.equal(first[4]!.key, second[4]!.key);
  assert.equal(first[3]!.key, second[3]!.key);
  for (const index of [0, 1, 2]) assert.notEqual(first[index]!.key, second[index]!.key);
  for (const budget of [...first, ...second]) assert.match(budget.key, /^[a-f0-9]{64}$/);
});

test("SMS daily budget: changing the configured maximum does not create a fresh budget key", () => {
  const first = smsSendBudgets(sms, phone, clientMac);
  const reduced = smsSendBudgets({ ...sms, sendMaxPerDay: 7 }, phone, clientMac);
  assert.deepEqual(reduced.slice(0, 4), first.slice(0, 4));
  assert.deepEqual(reduced[4], { ...first[4]!, maximum: 7 });
});

test("SMS daily budget: missing, non-positive and unsafe maxima fail before opening a DB connection", async () => {
  let connections = 0;
  const pool = { async connect() { connections += 1; throw new Error("Unexpected DB connection"); } } as unknown as Pool;
  for (const maximum of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const invalid = { ...sms, sendMaxPerDay: maximum } as unknown as EnabledSmsConfig;
    await assert.rejects(reserveSmsBudgets(pool, smsSendBudgets(invalid, phone, clientMac)), /Invalid SMS budget/);
    assert.equal(connections, 0);
  }
});
