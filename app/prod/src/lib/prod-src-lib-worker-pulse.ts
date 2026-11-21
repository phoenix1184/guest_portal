// One shared beat for the queue workers (revocation, extension, reactivation, router lanes).
//
// - Busy: right after a beat in which a worker found work, the next beat follows after busyMs
//   (same pace as the former per-worker 5 s timers).
// - Idle: otherwise only every idleMs. This also covers time-based work (retry_pending with
//   next_attempt_at, expired leases) that no notification announces.
// - Wake-up: the database notifies channel "guest_portal_work" (row triggers on the queue tables,
//   migration 20261129-worker-wakeup-notify.sql); a notification triggers a beat almost at once.
//
// Workers keep their own in-flight guards; a beat only calls their tick functions.
import pg from "pg";

export const WORKER_WAKEUP_CHANNEL = "guest_portal_work";

type Timer = { unref?: () => unknown };
export type PulseTimers = {
  setTimeout(fn: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
  now(): number;
};
export type PulseListener = {
  /** Connect and LISTEN; call onNotify for every notification and onLost when the connection drops. */
  start(onNotify: () => void, onLost: () => void): Promise<void>;
  stop(): Promise<void>;
};
type PulseLogger = { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };

export type WorkerPulse = {
  /** Register a tick function; it is called on every beat. Returns an unsubscribe function. */
  subscribe(tick: () => void): () => void;
  /** A worker found work in this round: keep the busy pace for the next beat. */
  markBusy(): void;
  /** Ask for a beat soon (e.g. after a notification). */
  wake(): void;
  stop(): Promise<void>;
};

export function createWorkerPulse(options: {
  busyMs?: number; idleMs?: number; wakeDelayMs?: number; reconnectMs?: number;
  timers?: PulseTimers; listener?: PulseListener; logger?: PulseLogger;
} = {}): WorkerPulse {
  const busyMs = options.busyMs ?? 5_000;
  const idleMs = options.idleMs ?? 30_000;
  const wakeDelayMs = options.wakeDelayMs ?? 250;
  const reconnectMs = options.reconnectMs ?? 10_000;
  const timers: PulseTimers = options.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout),
    now: () => Date.now()
  };
  for (const [name, value] of Object.entries({ busyMs, idleMs, wakeDelayMs, reconnectMs })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`WORKER_PULSE_INVALID_${name.toUpperCase()}`);
  }
  if (busyMs > idleMs) throw new Error("WORKER_PULSE_BUSY_ABOVE_IDLE");

  const ticks = new Set<() => void>();
  let stopped = false;
  let busy = false;
  let timer: Timer | undefined;
  let dueAt = Infinity;
  let reconnectTimer: Timer | undefined;

  function schedule(ms: number): void {
    if (stopped) return;
    const at = timers.now() + ms;
    if (timer && at >= dueAt) return;          // an earlier beat is already planned
    if (timer) timers.clearTimeout(timer);
    dueAt = at;
    timer = timers.setTimeout(beat, ms);
    timer.unref?.();
  }

  function beat(): void {
    timer = undefined; dueAt = Infinity;
    if (stopped) return;
    busy = false;
    for (const tick of ticks) {
      try { tick(); } catch { /* a failing tick must not stop the others */ }
    }
    // Ticks start async work and call markBusy() as soon as they find something, which pulls the
    // next beat forward to busyMs; otherwise the idle beat stays.
    schedule(idleMs);
  }

  const pulse: WorkerPulse = {
    subscribe(tick) {
      ticks.add(tick);
      schedule(0);                              // first run right after start, like before
      return () => { ticks.delete(tick); };
    },
    markBusy() {
      if (stopped || busy) return;
      busy = true;
      schedule(busyMs);
    },
    wake() { schedule(wakeDelayMs); },
    async stop() {
      stopped = true;
      if (timer) timers.clearTimeout(timer);
      if (reconnectTimer) timers.clearTimeout(reconnectTimer);
      timer = reconnectTimer = undefined;
      ticks.clear();
      await options.listener?.stop().catch(() => undefined);
    }
  };

  const listener = options.listener;
  if (listener) {
    const connect = (): void => {
      if (stopped) return;
      listener.start(() => pulse.wake(), () => {
        if (stopped) return;
        options.logger?.warn({ event: "guest_worker_wakeup_lost" }, "Worker wake-up connection lost, retrying");
        reconnectTimer = timers.setTimeout(connect, reconnectMs); reconnectTimer.unref?.();
        pulse.wake();                           // catch up on anything missed while disconnected
      }).then(() => pulse.wake()).catch(() => {
        if (stopped) return;
        options.logger?.warn({ event: "guest_worker_wakeup_unavailable" }, "Worker wake-up unavailable, polling only");
        reconnectTimer = timers.setTimeout(connect, reconnectMs); reconnectTimer.unref?.();
      });
    };
    connect();
  }
  return pulse;
}

/** LISTEN on its own connection (not from the pool); the pool's limits do not apply to it. */
export function createPgWakeupListener(connection: pg.ClientConfig, channel = WORKER_WAKEUP_CHANNEL): PulseListener {
  if (!/^[a-z_][a-z0-9_]*$/.test(channel)) throw new Error("WORKER_WAKEUP_CHANNEL_INVALID");
  let client: pg.Client | undefined;
  let stopping = false;
  return {
    async start(onNotify, onLost) {
      stopping = false;
      const current = new pg.Client({ ...connection, application_name: "guest_portal_wakeup",
        keepAlive: true, connectionTimeoutMillis: 5_000 });
      client = current;
      let lost = false;
      const lose = () => {
        if (lost || stopping) return;
        lost = true;
        current.removeAllListeners("notification");
        void current.end().catch(() => undefined);
        onLost();
      };
      current.on("error", lose);
      current.on("end", lose);
      current.on("notification", (message) => { if (message.channel === channel) onNotify(); });
      try {
        await current.connect();
        await current.query(`LISTEN ${channel}`);
      } catch (error) {
        lost = true;
        await current.end().catch(() => undefined);
        throw error;
      }
    },
    async stop() {
      stopping = true;
      const current = client; client = undefined;
      if (current) await current.end().catch(() => undefined);
    }
  };
}
