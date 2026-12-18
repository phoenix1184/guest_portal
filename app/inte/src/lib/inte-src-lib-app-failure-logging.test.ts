import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import { appDiagnosticCode, appFailureFields, attachPoolErrorLogger, logAppFailure }
  from '../../../prod/src/lib/prod-src-lib-app-failure-logging.js';

const secret = 'PRIVATE_LOGGING_FIXTURE';
const failure = (code = '57P01') => Object.assign(new Error(secret), {
  code, detail: secret, query: secret, client: { password: secret }
});

test('App failure logging: known nested codes survive without raw error metadata', () => {
  for (const [code, reason] of [['57P01', 'dependency_unavailable'], ['ENOTFOUND', 'dependency_unavailable'],
    ['EAI_AGAIN', 'dependency_unavailable'], ['40P01', 'database_contention'], ['23505', 'database_constraint']]) {
    const error = { cause: failure(code) };
    assert.equal(appDiagnosticCode(error), code);
    assert.deepEqual(appFailureFields('guest_database_pool_error', error, 'idle_connection'), {
      event: 'guest_database_pool_error', component: 'guest_database', phase: 'idle_connection',
      outcome: 'failed', reason, errorCode: code
    });
    assert.equal(JSON.stringify(appFailureFields('guest_database_pool_error', error, 'idle_connection')).includes(secret), false);
  }
});

test('App failure logging: cycles, getters, proxies and unknown codes remain safe', () => {
  const cycle: { code: string; cause?: unknown } = { code: secret }; cycle.cause = cycle;
  let reads = 0;
  const hostile = { get code() { reads++; throw new Error(secret); }, get cause() { reads++; throw new Error(secret); } };
  const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error(secret); } });
  for (const value of [cycle, hostile, proxy, null, secret, failure(secret)]) {
    assert.equal(appDiagnosticCode(value), 'unclassified');
    assert.equal(JSON.stringify(appFailureFields(secret, value, secret)).includes(secret), false);
  }
  assert.equal(reads, 0);
});

test('App failure logging: pool listener is registered once and never dumps the client', () => {
  const pool = new EventEmitter(), records: Record<string, unknown>[] = [];
  const logger = { error(fields: Record<string, unknown>) { records.push(fields); } };
  attachPoolErrorLogger(pool, logger); attachPoolErrorLogger(pool, logger);
  assert.equal(pool.listenerCount('error'), 1);
  assert.doesNotThrow(() => pool.emit('error', failure(), { password: secret }));
  assert.equal(records.length, 1);
  assert.equal(records[0].errorCode, '57P01');
  assert.equal(records[0].phase, 'idle_connection');
  assert.equal(JSON.stringify(records).includes(secret), false);
  const source = readFileSync('prod/src/db/prod-src-db-index.ts', 'utf8');
  assert.ok(source.indexOf('attachPoolErrorLogger(pool)') > source.indexOf('new Pool('));
});

test('App failure logging: failing error and debug sinks do not escape', () => {
  const logger = { error() { throw new Error(secret); }, debug() { throw new Error(secret); } };
  assert.doesNotThrow(() => logAppFailure(logger, 'guest_portal_startup_failed', failure(), 'http_listener'));
  const pool = new EventEmitter(); attachPoolErrorLogger(pool, logger);
  assert.doesNotThrow(() => pool.emit('error', failure()));
});

test('App pool logging: default process output has numeric metadata and sanitized fields', () => {
  const source = readFileSync('prod/src/lib/prod-src-lib-app-failure-logging.ts', 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
  } }).outputText;
  const lines: string[] = [];
  const exported: { attachPoolErrorLogger?: (pool: EventEmitter) => void } = {};
  new Script(code).runInNewContext({ exports: exported, console: { error: (line: string) => lines.push(line) } });
  assert.ok(exported.attachPoolErrorLogger);
  const pool = new EventEmitter(); exported.attachPoolErrorLogger(pool);
  pool.emit('error', failure());
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.equal(record.level, 50); assert.equal(typeof record.time, 'number');
  assert.equal(record.event, 'guest_database_pool_error');
  assert.equal(record.msg, 'Guest portal log event');
  assert.equal(lines[0].includes(secret), false);
});

const serverSource = readFileSync('prod/src/prod-src-server.ts', 'utf8');
const serverTree = ts.createSourceFile('server.ts', serverSource, ts.ScriptTarget.ES2022, true);
const startup = serverTree.statements.find((node): node is ts.TryStatement =>
  ts.isTryStatement(node) && Boolean(node.catchClause?.block.getText(serverTree).includes('guest_portal_startup_failed')));
assert.ok(startup);
const startupCode = ts.transpileModule('(async function(){let startupPhase="plugin_registration";' +
  startup.getText(serverTree) + '})', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function exerciseStartup(failedPhase?: string) {
  const records: { level: string; fields: Record<string, unknown> }[] = [], exits: number[] = [];
  const steps: string[] = [];
  const step = async (phase: string) => {
    steps.push(phase);
    if (phase === failedPhase) throw failure('ENOTFOUND');
    return async () => {};
  };
  const database = { async query(command: { text: string; query_timeout: number }) {
    assert.match(command.text, /FROM public\.router_reconciliation_jobs LIMIT 0$/);
    assert.equal(command.query_timeout, 12000);
    await step('reconciliation_schema');
    return { rows: [] };
  } };
  const reconciliation = Object.freeze({ fixture: true });
  // the shared worker pulse is handed to all three queue workers
  const pulse = Object.freeze({ stop: async () => {}, subscribe: () => () => {}, markBusy() {}, wake() {} });
  const logger = {
    info(fields: Record<string, unknown>) { records.push({ level: 'info', fields }); },
    error(fields: Record<string, unknown>) { records.push({ level: 'error', fields }); },
    debug(fields: Record<string, unknown>) { records.push({ level: 'debug', fields }); }
  };
  const plugins = Object.fromEntries(['fastifyHelmet', 'fastifyRateLimit', 'fastifyStatic',
    'healthRoutes', 'dbHealthRoutes', 'registerRoutes', 'verifyEmailOtpRoutes', 'emailVerifyRoutes',
    'portalStateRoutes', 'capportRoutes', 'qrScanRoutes', 'qrPairRoutes'].map(name => [name, () => {}]));
  const run = new Script(startupCode).runInNewContext({ ...plugins,
    app: { log: logger, register: () => step('plugin_registration'), get() {}, addHook() {},
      listen: () => step('http_listener') },
    config: { sms: { enabled: false }, mikrotik: {}, port: 3000, logLevel: 'debug' }, APP_VERSION: 'test', pool: database, __dirname: 'fixture',
    path: { join: (...parts: string[]) => parts.join('/') },
    process: { env: { APP_ENV: 'production' }, exit: (code: number) => exits.push(code) }, logAppFailure,
    assertGuestDatabaseBoundary: () => step('database_boundary'),
    createPortalRouterReconciliation: (options: { pool: unknown }) => {
      assert.equal(options.pool, database);
      steps.push('reconciliation_factory');
      return reconciliation;
    },
    connectionConfig: { host: 'fixture' },
    createPgWakeupListener: (connection: unknown) => ({ connection }),
    createWorkerPulse: () => pulse,
    startPortalHeartbeat: () => () => {},
    startAccessExtensionWorker: (_logger: unknown, options: { pulse?: unknown }) => {
      assert.equal(options.pulse, pulse);
      return step('extension_worker');
    },
    startGuestAccessWorker: (_logger: unknown, options: { reconciliation?: unknown; pulse?: unknown }) => {
      assert.equal(options.reconciliation, reconciliation);
      assert.equal(options.pulse, pulse);
      return step('revocation_worker');
    },
    startAccessReactivationWorker: (_logger: unknown, options: { pulse?: unknown }) => {
      assert.equal(options.pulse, pulse);
      return step('reactivation_worker');
    },
    startExpiryCleanupWorker: () => step('expiry_cleanup_worker')
  }, { timeout: 1000 });
  await run();
  return { records, exits, steps };
}

for (const phase of ['plugin_registration', 'database_boundary', 'extension_worker',
  'revocation_worker', 'reactivation_worker', 'expiry_cleanup_worker', 'http_listener']) {
  test('App startup logging: sanitized failure and exit 1 at ' + phase, async () => {
    const result = await exerciseStartup(phase);
    assert.deepEqual(result.exits, [1]);
    const errors = result.records.filter(record => record.level === 'error');
    assert.equal(errors.length, 1);
    assert.deepEqual(errors[0].fields, { event: 'guest_portal_startup_failed', component: 'guest_app',
      phase, outcome: 'failed', reason: 'dependency_unavailable', errorCode: 'ENOTFOUND' });
    assert.equal(result.records.some(record => record.fields.event === 'guest_portal_started'), false);
    assert.equal(JSON.stringify(result.records).includes(secret), false);
  });
}

test('App startup logging: successful startup preserves the existing start event', async () => {
  const result = await exerciseStartup();
  assert.deepEqual(result.exits, []);
  assert.deepEqual(result.steps.filter(phase => phase !== 'plugin_registration'), [
    'database_boundary', 'reconciliation_schema', 'reconciliation_factory',
    'extension_worker', 'revocation_worker', 'reactivation_worker', 'expiry_cleanup_worker', 'http_listener'
  ]);
  assert.equal(result.records.filter(record => record.fields.event === 'guest_portal_started').length, 1);
  assert.equal(result.records.find(record => record.fields.event === 'guest_portal_started')?.fields.version, 'test');
  assert.equal(result.records.some(record => record.level === 'error'), false);
});

test('App startup logging: missing reconciliation schema blocks factory, workers and listener without exposing errors', async () => {
  const result = await exerciseStartup('reconciliation_schema');
  assert.deepEqual(result.exits, [1]);
  assert.deepEqual(result.steps.filter(phase => phase !== 'plugin_registration'), [
    'database_boundary', 'reconciliation_schema'
  ]);
  const errors = result.records.filter(record => record.level === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].fields.errorCode, 'ENOTFOUND');
  assert.equal(result.records.some(record => record.fields.event === 'guest_portal_started'), false);
  assert.equal(JSON.stringify(result.records).includes(secret), false);
});

test('Expiry cleanup logging: each artifact type alone is reported and empty cleanup stays silent', () => {
  const source = readFileSync('prod/src/lib/prod-src-lib-expiry-cleanup-worker.ts', 'utf8');
  const tree = ts.createSourceFile('cleanup.ts', source, ts.ScriptTarget.ES2022, true);
  let condition: ts.IfStatement | undefined;
  function visit(node: ts.Node): void {
    if (ts.isIfStatement(node) && node.expression.getText(tree).includes('artifacts.qrTokens')) condition = node;
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(condition);
  const code = ts.transpileModule('(function(artifacts:Record<string,number>,logger:any){' +
    condition.getText(tree) + '})', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = new Script(code).runInNewContext({});
  const empty = { qrTokens: 0, pairingSessions: 0, otps: 0, smsChallenges: 0, smsBudgets: 0 };
  for (const key of [null, ...Object.keys(empty)]) {
    const artifacts = { ...empty, ...(key ? { [key]: 1 } : {}) };
    const records: Record<string, unknown>[] = [];
    run(artifacts, { info(fields: Record<string, unknown>) { records.push(fields); } });
    assert.equal(records.length, key ? 1 : 0);
    if (key) {
      assert.equal(records[0].event, 'guest_cleanup_artifacts_deleted');
      assert.equal(records[0][key], 1);
    }
  }
});
