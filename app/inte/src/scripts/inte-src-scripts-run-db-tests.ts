import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import pg from 'pg';
import { assertTestModeContract, readAppEnv } from '../../../prod/src/lib/prod-src-lib-app-mode.js';
import { readPostgresPasswordFromFile } from '../../../prod/src/lib/prod-src-lib-postgres-password.js';

const contract = assertTestModeContract();
if (readAppEnv() !== 'test' || contract.database !== 'guest_portal_test' || contract.user !== 'guest_portal_test_runner' || !contract.host) throw new Error('Unsafe DB-test target.');
const client = new pg.Client({ host: contract.host, port: Number(process.env.POSTGRES_PORT ?? 5432), database: contract.database, user: contract.user, password: readPostgresPasswordFromFile(contract.passwordFile), connectionTimeoutMillis: 10000 });
const quote = (value: string): string => '"' + value.replaceAll('"', '""') + '"';
let interrupted = false;
let child: ReturnType<typeof spawn> | undefined;
const terminate = (): void => { interrupted = true; process.exitCode = 1; child?.kill('SIGTERM'); };
process.on('SIGTERM', terminate);
process.on('SIGINT', terminate);

async function cleanup(): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const identity = await client.query('SELECT current_database() AS db, current_user AS role');
    if (identity.rows[0]?.db !== 'guest_portal_test' || identity.rows[0]?.role !== 'guest_portal_test_runner') throw new Error('Unsafe cleanup connection.');
    const tables = await client.query<{ name: string; allowed: boolean }>("SELECT c.relname AS name, has_table_privilege(c.oid, 'TRUNCATE') AS allowed FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> '__drizzle_migrations' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') ORDER BY c.relname");
    if (!tables.rows.length) throw new Error('No application tables found.');
    if (tables.rows.some(table => !table.allowed)) throw new Error('Test role lacks TRUNCATE privileges; refusing cleanup.');
    const names = tables.rows.map(table => 'public.' + quote(table.name));
    await client.query('TRUNCATE TABLE ' + names.join(', ') + ' CONTINUE IDENTITY RESTRICT');
    for (const name of names) {
      const result = await client.query('SELECT EXISTS (SELECT 1 FROM ' + name + ') AS remaining');
      if (result.rows[0]?.remaining) throw new Error('Cleanup verification failed: ' + name);
    }
    await client.query('COMMIT');
    console.log('DB cleanup verified: ' + names.length + ' application tables empty.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

let locked = false;
try {
  await client.connect();
  const lock = await client.query("SELECT pg_try_advisory_lock(hashtext('guest-portal-db-test-suite')) AS acquired");
  if (!lock.rows[0]?.acquired) throw new Error('Another DB test suite is running.');
  locked = true;
  await cleanup();
  try {
    if (interrupted) throw new Error('DB test suite interrupted.');
    const directory = new URL('../integration-tests/', import.meta.url);
    const files = (await readdir(directory)).filter(name => name.endsWith('-db.integration.test.js') || name.endsWith('-database-guard.integration.test.js')).sort();
    if (!files.length) throw new Error('No compiled DB tests found.');
    child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', ...files.map(name => new URL(name, directory).pathname)], { stdio: 'inherit' });
    const timeout = setTimeout(terminate, 180000);
    const hardTimeout = setTimeout(() => { process.exitCode = 1; child?.kill('SIGKILL'); }, 190000);
    try {
      const code = await new Promise<number>((resolve, reject) => { child!.once('error', reject); child!.once('close', code => resolve(code ?? 1)); });
      if (code !== 0) process.exitCode = 1;
    } finally {
      clearTimeout(timeout);
      clearTimeout(hardTimeout);
      child = undefined;
    }
  } finally {
    await cleanup();
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (locked) await client.query("SELECT pg_advisory_unlock(hashtext('guest-portal-db-test-suite'))").catch(() => undefined);
  await client.end().catch(() => undefined);
  process.off('SIGTERM', terminate);
  process.off('SIGINT', terminate);
}
