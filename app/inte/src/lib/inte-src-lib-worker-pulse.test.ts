import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerPulse, type PulseListener, type PulseTimers } from "../../../prod/src/lib/prod-src-lib-worker-pulse.js";

/** Deterministic clock: timers fire only when the test advances time. */
function fakeTimers() {
  let now = 0, id = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: PulseTimers = {
    setTimeout: (fn, ms) => { const key = ++id; pending.set(key, { at: now + ms, fn }); return { key } as never; },
    clearTimeout: (t) => { pending.delete((t as unknown as { key: number }).key); },
    now: () => now
  };
  return {
    timers,
    pending: () => [...pending.values()].map((p) => p.at - now).sort((a, b) => a - b),
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].filter(([, p]) => p.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]); now = next[1].at; next[1].fn();
      }
      now = end;
    }
  };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Worker pulse: first beat right after subscribing, then idle beats", () => {
  const clock = fakeTimers();
  const pulse = createWorkerPulse({ timers: clock.timers, busyMs: 5000, idleMs: 30000 });
  let beats = 0;
  pulse.subscribe(() => { beats += 1; });
  clock.advance(0);
  assert.equal(beats, 1);
  clock.advance(29_999); assert.equal(beats, 1);
  clock.advance(1); assert.equal(beats, 2);
  clock.advance(60_000); assert.equal(beats, 4);
});

test("Worker pulse: a worker that finds work keeps the 5 s pace; idle falls back to 30 s", () => {
  const clock = fakeTimers();
  const pulse = createWorkerPulse({ timers: clock.timers, busyMs: 5000, idleMs: 30000 });
  let beats = 0, workLeft = 2;
  pulse.subscribe(() => { beats += 1; if (workLeft > 0) { workLeft -= 1; pulse.markBusy(); } });
  clock.advance(0);  assert.equal(beats, 1);
  clock.advance(5000); assert.equal(beats, 2);       // busy pace
  clock.advance(5000); assert.equal(beats, 3);       // last busy round found nothing more
  clock.advance(5000); assert.equal(beats, 3);       // now idle
  clock.advance(25_000); assert.equal(beats, 4);
});

test("Worker pulse: wake() (database notification) brings the next beat forward", () => {
  const clock = fakeTimers();
  const pulse = createWorkerPulse({ timers: clock.timers, wakeDelayMs: 250 });
  let beats = 0;
  pulse.subscribe(() => { beats += 1; });
  clock.advance(0); assert.equal(beats, 1);
  clock.advance(1000);
  pulse.wake(); pulse.wake(); pulse.wake();            // a burst of notifications -> one beat
  clock.advance(250); assert.equal(beats, 2);
  assert.deepEqual(clock.pending(), [30_000]);         // back to the idle beat afterwards
});

test("Worker pulse: one failing tick does not stop the others", () => {
  const clock = fakeTimers();
  const pulse = createWorkerPulse({ timers: clock.timers });
  let ok = 0;
  pulse.subscribe(() => { throw new Error("tick failed"); });
  pulse.subscribe(() => { ok += 1; });
  clock.advance(0);
  assert.equal(ok, 1);
});

test("Worker pulse: stop() cancels all beats and unsubscribe removes a worker", async () => {
  const clock = fakeTimers();
  const pulse = createWorkerPulse({ timers: clock.timers });
  let a = 0, b = 0;
  const unsubscribe = pulse.subscribe(() => { a += 1; });
  pulse.subscribe(() => { b += 1; });
  clock.advance(0);
  unsubscribe();
  clock.advance(30_000);
  assert.deepEqual([a, b], [1, 2]);
  await pulse.stop();
  clock.advance(120_000);
  assert.deepEqual([a, b], [1, 2]);
  assert.deepEqual(clock.pending(), []);
});

test("Worker pulse: notifications wake it, a lost connection reconnects and catches up", async () => {
  const clock = fakeTimers();
  const calls: Array<{ notify: () => void; lost: () => void }> = [];
  const listener: PulseListener = {
    async start(notify, lost) { calls.push({ notify, lost }); },
    async stop() {}
  };
  const warnings: string[] = [];
  const pulse = createWorkerPulse({ timers: clock.timers, listener, reconnectMs: 10_000,
    logger: { warn: (obj) => { warnings.push((obj as { event: string }).event); } } });
  let beats = 0;
  pulse.subscribe(() => { beats += 1; });
  await flush();
  clock.advance(250); assert.equal(beats, 1);           // first beat (connect also asked for one)
  calls[0]!.notify();
  clock.advance(250); assert.equal(beats, 2);
  calls[0]!.lost();
  assert.deepEqual(warnings, ["guest_worker_wakeup_lost"]);
  clock.advance(250); assert.equal(beats, 3);           // catch-up beat after the loss
  clock.advance(10_000);
  assert.equal(calls.length, 2);                        // reconnected
  await pulse.stop();
});

test("Worker pulse: an unavailable listener only logs and keeps polling", async () => {
  const clock = fakeTimers();
  const listener: PulseListener = { async start() { throw new Error("no database"); }, async stop() {} };
  const warnings: string[] = [];
  const pulse = createWorkerPulse({ timers: clock.timers, listener,
    logger: { warn: (obj) => { warnings.push((obj as { event: string }).event); } } });
  let beats = 0;
  pulse.subscribe(() => { beats += 1; });
  await flush();
  clock.advance(30_000);
  assert.ok(beats >= 2);
  assert.deepEqual(warnings, ["guest_worker_wakeup_unavailable"]);
  await pulse.stop();
});

test("Worker pulse: rejects invalid timing", () => {
  assert.throws(() => createWorkerPulse({ busyMs: 0 }), /WORKER_PULSE_INVALID_BUSYMS/);
  assert.throws(() => createWorkerPulse({ busyMs: 40_000, idleMs: 30_000 }), /WORKER_PULSE_BUSY_ABOVE_IDLE/);
});
