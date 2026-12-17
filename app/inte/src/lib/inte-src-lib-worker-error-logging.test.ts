import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';

const source = readFileSync('prod/src/lib/prod-src-lib-guest-access-worker.ts', 'utf8');
const tree = ts.createSourceFile('worker.ts', source, ts.ScriptTarget.ES2022, true);
const catches: ts.CatchClause[] = [];
function visit(node: ts.Node): void {
  if (ts.isCatchClause(node)) catches.push(node);
  ts.forEachChild(node, visit);
}
visit(tree);
function block(marker: string): string {
  const matches = catches.filter(node => node.block.getText(tree).includes(marker));
  assert.equal(matches.length, 1, 'Expected one catch block for ' + marker);
  assert.equal(matches[0].variableDeclaration?.getText(tree), 'error');
  return matches[0].block.getText(tree);
}
function compile(body: string, context: Record<string, unknown> = {}): (error: unknown) => Promise<unknown> {
  const javascript = ts.transpileModule('(async function(error: unknown) {' + body + '})',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Script(javascript).runInNewContext({ Error, ...context }, { timeout: 1000 });
}

test('Worker router errors: only known categories survive, including uppercase secret rejection', async () => {
  const run = compile('let errorCode: string | null = null; ' + block('errorCode =') + '; return errorCode;');
  for (const code of ['INVALID_REFERENCE', 'INVALID_ROUTER_STATE', 'UNKNOWN_ROUTER_REFERENCE',
    'ROUTER_IDENTITY_MISMATCH', 'ROUTER_REMOVAL_INCOMPLETE', 'ROUTER_STATE_REMAINS']) {
    assert.equal(await run(new Error(code)), code);
  }
  for (const error of [new Error('PRIVATE_TOKEN_ABC123'), new Error('password=private'),
    new Error(''), null, 'INVALID_REFERENCE', { message: 'INVALID_REFERENCE' }]) {
    assert.equal(await run(error), 'ROUTER_UNAVAILABLE');
  }
});

for (const approval of [undefined, { id: 'test-approval' }]) test(
  'Worker database errors: structured logs exclude original metadata and retain safe context' + (approval ? ' (authoritative)' : ' (ordinary)'), async () => {
  const entries: unknown[] = [];
  const queries: string[] = [];
  const run = compile(block('guest_deletion_needs_review'), {
    approval,
    candidate: { id: 'test-operation' },
    client: { query: async (sql: string) => { queries.push(sql); return {}; } },
    logger: { error: (fields: unknown, message: string) => entries.push({ fields, message }) }
  });
  const errors = [Object.assign(new Error('PRIVATE_MESSAGE'), {
    code: 'ABCDE', constraint: 'PRIVATE_CONSTRAINT', detail: 'PRIVATE_DETAIL', stack: 'PRIVATE_STACK'
  }), ...['ACTIVATION_CLEANUP_UNVERIFIED', 'CROSS_REGISTRATION_REFERENCE',
    'REGISTRATION_NOT_REMOVED', 'AUTHORITATIVE_DEVICES_CHANGED', 'AUTHORITATIVE_APPROVAL_INVALID',
    'AUTHORITATIVE_DELETION_NOT_AUTHORIZED', 'AUTHORITATIVE_DELETION_WORKER_NOT_QUIESCENT',
    'AUTHORITATIVE_DELETION_PROOF_INVALID'].map(reason => new Error(reason))];
  for (const error of errors) await run(error);
  assert.equal(entries.length, errors.length);
  assert.equal(queries.length, errors.length * (approval ? 3 : 2));
  assert.equal(queries.filter(sql => sql.includes('UPDATE public.admin_audit_log')).length, approval ? errors.length : 0);
  for (let index = 0; index < entries.length; index++) {
    assert.deepEqual(JSON.parse(JSON.stringify(entries[index])), { fields: { event: 'guest_deletion_needs_review',
      operationId: 'test-operation', phase: 'database_cleanup', errorCode: 'DB_CLEANUP_FAILED',
      reason: index === 0 ? 'UNCLASSIFIED' : errors[index].message
    }, message: 'Guest data retained after failed deletion' });
  }
  assert.equal(JSON.stringify(entries).includes('PRIVATE_'), false);
  assert.equal(JSON.stringify(entries).includes('ABCDE'), false);
});
