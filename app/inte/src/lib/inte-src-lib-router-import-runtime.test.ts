import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';

const source = readFileSync('prod/src/lib/prod-src-lib-guest-access-worker.ts', 'utf8');
const tree = ts.createSourceFile('worker.ts', source, ts.ScriptTarget.ES2022, true);
const declarations = tree.statements.filter(ts.isFunctionDeclaration).filter(node => node.name?.text === 'startGuestAccessWorker');
assert.equal(declarations.length, 1);
const body = declarations[0].getText(tree);
assert.ok(body.startsWith('export async function startGuestAccessWorker'));
const javascript = ts.transpileModule('(' + body.replace(/^export\s+/, '') + ')', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
type StartOptions = { once?: boolean; testTransport?: object; reconciliation?: { runOnce(): Promise<unknown>; stop(): Promise<void> } };
type Start = (logger: Record<string, (fields: unknown, message: string) => void>, options?: StartOptions) => Promise<() => Promise<void>>;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function settle() { await new Promise<void>(resolve => setImmediate(resolve)); }

// Execute the actual exported start function in an isolated VM. Replace only
// external dependencies and timers; never change the host process environment.
function fixture(t: TestContext, flag?: string, appEnv = 'production') {
  const state = { events: [] as string[], logs: [] as unknown[], importOptions: [] as Record<string, unknown>[], maintenanceFactories: 0, timers: 0, clears: 0, unrefs: 0, queueReads: 0, importRuns: 0, closed: false,
    tick: undefined as (() => void) | undefined, stop: undefined as (() => Promise<void>) | undefined, importHook: async (): Promise<void> => {}, importStopHook: async (): Promise<void> => {} };
  const pool = {
    async query(input: string) {
      const sql = input.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT id,registration_id FROM public.guest_access_operations')) { state.queueReads++; return { rows: [] }; }
      if (sql === 'SELECT access_revoked_at,access_revocation_operation_id FROM public.registrations LIMIT 0' || sql === 'SELECT id,status FROM public.guest_access_operations LIMIT 0') return { rows: [] };
      throw new Error('UNEXPECTED_TEST_SQL');
    },
    async connect(): Promise<never> { throw new Error('UNEXPECTED_TEST_CONNECTION'); }
  };
  const encrypt = () => { throw new Error('UNEXPECTED_TEST_ENCRYPTION'); };
  const mikrotik = Object.freeze({ baseUrl: 'http://router.invalid/rest', username: 'test-only', password: 'test-only' });
  const reconciliation = { async runOnce() { state.events.push('reconciliation'); return false; }, async stop() { state.events.push('reconciliation-stop'); } };
  const env: Record<string, string> = { APP_ENV: appEnv }; if (flag !== undefined) env.ROUTER_IMPORT_ENABLED = flag;
  const handle = { unref() { state.unrefs++; } };
  const run = new Script(javascript).runInNewContext({
    Promise, Error, process: { env }, pool, config: { mikrotik }, encryptCredential: encrypt, decryptCredential: () => { throw new Error('UNEXPECTED_TEST_DECRYPTION'); },
    createConfiguredPortalRouterMaintenance: () => { state.maintenanceFactories++; return { async runOnce() { state.events.push('maintenance'); return false; }, async stop() { state.events.push('maintenance-stop'); } }; },
    createConfiguredPortalRouterImport: (options: Record<string, unknown>) => { state.importOptions.push(options); return {
      async runOnce() { state.importRuns++; state.events.push('import'); await state.importHook(); state.events.push('import-end'); return false; },
      async stop() { state.events.push('import-stop'); await state.importStopHook(); }
    }; },
    setInterval(callback: () => void, interval: number) { assert.equal(interval, 5000); state.timers++; state.tick = callback; return handle; },
    clearInterval(value: unknown) { assert.equal(value, handle); state.clears++; }
  }, { timeout: 1000 }) as Start;
  const logger = Object.fromEntries(['debug','info','warn','error'].map(level => [level, (fields: unknown, message: string) => state.logs.push({ level, fields, message })]));
  async function start(options: StartOptions = {}) {
    const stop = await run(logger, { reconciliation, ...options });
    state.stop = async () => { try { await stop(); } finally { state.closed = true; } };
    return state.stop;
  }
  t.after(async () => { if (state.stop && !state.closed) await state.stop(); });
  return { state, start, pool, mikrotik, encrypt };
}

for (const flag of [undefined, '', 'false', ' false ']) test('Import runtime: disabled flag never constructs or runs import / ' + JSON.stringify(flag), async t => {
  const f = fixture(t, flag), stop = await f.start({ once: true });
  assert.equal(f.state.importOptions.length, 0); assert.equal(f.state.importRuns, 0);
  assert.deepEqual(f.state.events, ['maintenance','reconciliation']); assert.equal(f.state.timers, 0);
  await stop(); assert.deepEqual(f.state.events.slice(-2), ['maintenance-stop','reconciliation-stop']);
});

for (const flag of ['true',' true ']) test('Import runtime: enabled import uses existing dependencies and serialized order / ' + JSON.stringify(flag), async t => {
  const f = fixture(t, flag), stop = await f.start({ once: true });
  assert.equal(f.state.importOptions.length, 1); const options = f.state.importOptions[0];
  assert.equal(options.pool, f.pool); assert.equal(options.mikrotik, f.mikrotik); assert.equal(options.encrypt, f.encrypt); assert.equal(options.enabled, true);
  assert.deepEqual(f.state.events, ['maintenance','import','import-end','reconciliation']); assert.equal(f.state.timers, 0);
  await stop(); for (const event of ['maintenance-stop','import-stop','reconciliation-stop']) assert.ok(f.state.events.includes(event));
});

for (const flag of ['TRUE','1','yes']) test('Import runtime: invalid enable flag fails before timer or import construction / ' + flag, async t => {
  const f = fixture(t, flag); await assert.rejects(f.start(), /ROUTER_IMPORT_ENABLE_INVALID/);
  assert.equal(f.state.importOptions.length, 0); assert.equal(f.state.timers, 0); assert.equal(f.state.queueReads, 0);
});

test('Import runtime: ordinary test startup remains idle even when flag is true', async t => {
  const f = fixture(t, 'true', 'test'), stop = await f.start();
  assert.equal(f.state.maintenanceFactories, 0); assert.equal(f.state.importOptions.length, 0); assert.equal(f.state.queueReads, 0); assert.equal(f.state.timers, 0);
  await stop(); assert.deepEqual(f.state.events, []);
});

test('Import runtime: explicit legacy test transport still never constructs import', async t => {
  const f = fixture(t, 'true', 'test'), stop = await f.start({ once: true, testTransport: {} });
  assert.equal(f.state.maintenanceFactories, 0); assert.equal(f.state.importOptions.length, 0); assert.equal(f.state.importRuns, 0);
  assert.deepEqual(f.state.events, ['reconciliation']); await stop();
});

test('Import runtime: one existing timer; pending import blocks auxiliary overlap but not revocation polling', async t => {
  const f = fixture(t, 'true'), entered = deferred(), finish = deferred();
  f.state.importHook = async () => { entered.resolve(); await finish.promise; };
  const stop = await f.start();
  try {
    await entered.promise; assert.equal(f.state.timers, 1); assert.equal(f.state.unrefs, 1);
    assert.equal(f.state.importRuns, 1); assert.equal(f.state.events.includes('reconciliation'), false);
    await settle();
    assert.equal(f.state.queueReads, 1, 'initial revocation poll has completed before advancing the timer');
    assert.ok(f.state.tick);
    for (let poll = 0; poll < 3; poll++) {
      const previousReads: number = f.state.queueReads;
      f.state.tick(); f.state.tick(); f.state.tick(); await settle();
      assert.equal(f.state.queueReads, previousReads + 1, 'one revocation poll per settled tick group while import remains pending');
      assert.equal(f.state.importRuns, 1);
      assert.equal(f.state.events.filter(event => event === 'maintenance').length, 1);
    }
    finish.resolve(); await settle(); assert.deepEqual(f.state.events, ['maintenance','import','import-end','reconciliation']);
  } finally { finish.resolve(); await stop(); }
  const runs = f.state.importRuns; f.state.tick?.(); await settle(); assert.equal(f.state.importRuns, runs); assert.equal(f.state.clears, 1);
});

test('Import runtime: shutdown signals import before waiting and awaits both execution and stop', async t => {
  const f = fixture(t, 'true'), entered = deferred(), workDone = deferred(), stopEntered = deferred(), stopDone = deferred();
  f.state.importHook = async () => { entered.resolve(); await workDone.promise; };
  f.state.importStopHook = async () => { stopEntered.resolve(); await stopDone.promise; };
  const stop = await f.start(); await entered.promise;
  let resolved = false; const stopping = stop().then(() => { resolved = true; });
  try {
    await stopEntered.promise; assert.equal(resolved, false); assert.equal(f.state.clears, 1); assert.ok(f.state.events.includes('maintenance-stop')); assert.ok(f.state.events.includes('reconciliation-stop'));
    workDone.resolve(); await settle(); assert.equal(resolved, false);
    stopDone.resolve(); await stopping; assert.equal(resolved, true); assert.equal(f.state.events.includes('reconciliation'), false);
    f.state.tick?.(); await settle(); assert.equal(f.state.importRuns, 1);
  } finally { workDone.resolve(); stopDone.resolve(); await stopping; }
});

test('Import runtime: throwing import callback yields sanitized diagnostics and shutdown still runs', async t => {
  const f = fixture(t, 'true'); f.state.importHook = async () => { throw new Error('PRIVATE_IMPORT_FAILURE'); };
  const stop = await f.start(); await settle();
  assert.equal(f.state.importRuns, 1); assert.equal(f.state.events.includes('reconciliation'), false);
  assert.ok(JSON.stringify(f.state.logs).includes('router_reconciliation_queue_unavailable')); assert.equal(JSON.stringify(f.state.logs).includes('PRIVATE_'), false);
  await stop(); assert.ok(f.state.events.includes('import-stop'));
});

test('Import runtime: one failed shutdown callback cannot skip the other workers', async t => {
  const f = fixture(t, 'true'); f.state.importStopHook = async () => { throw new Error('PRIVATE_STOP_FAILURE'); };
  const stop = await f.start({ once: true });
  await assert.rejects(stop(), /GUEST_WORKER_SHUTDOWN_UNCONFIRMED/);
  for (const event of ['maintenance-stop','import-stop','reconciliation-stop']) assert.ok(f.state.events.includes(event));
});
