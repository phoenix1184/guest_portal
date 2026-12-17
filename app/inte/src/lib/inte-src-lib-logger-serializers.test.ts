import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import ts from 'typescript';
import { errorCategory } from '../../../prod/src/lib/prod-src-lib-http-errors.js';

const source = readFileSync('prod/src/prod-src-server.ts', 'utf8');
const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.ES2022, true);
let initializer: ts.Expression | undefined;
let matches = 0;
function visit(node: ts.Node): void {
  if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'serializers') {
    initializer = node.initializer;
    matches++;
  }
  ts.forEachChild(node, visit);
}
visit(tree);
assert.equal(matches, 1, 'Exactly one production serializer configuration must exist');
assert.ok(initializer);
const javascript = ts.transpileModule('const serializers = ' + initializer.getText(tree) + '; serializers;',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const serializers = new Script(javascript).runInNewContext({ errorCategory }, { timeout: 1000 });
const secret = 'PRIVATE_LOGGER_PASSWORD_TOKEN_SQL_OTP';

for (const level of ['debug', 'info', 'warn', 'error'] as const) {
  test(`Production logger: error objects are sanitized at ${level} with request context retained`, async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
    const app = Fastify({ logger: { level, stream, serializers },
      logController: new LogController({ disableRequestLogging: true }) });
    app.get('/test', async request => {
      const error = Object.assign(new Error(secret), { stack: secret, password: secret,
        token: secret, query: secret, detail: secret, cause: { code: 'ECONNREFUSED', detail: secret } });
      request.log[level]({ event: 'guest_serializer_test', err: error, error }, 'Safe fixed message');
      request.log[level](error);
      return { status: 'ok' };
    });
    try {
      const response = await app.inject('/test');
      assert.equal(response.statusCode, 200);
      const output = lines.join('');
      assert.equal(output.includes(secret), false);
      const entries = output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.equal(entries.length, 2);
      for (const entry of entries) {
        assert.equal(typeof entry.reqId, 'string');
        assert.equal(entry.err.type, 'SanitizedError');
        assert.equal(entry.err.message, 'Guest portal operation failed');
        assert.equal(entry.err.stack, '');
        assert.equal(entry.err.reason, 'dependency_unavailable');
        assert.equal(entry.err.cause, undefined);
        assert.equal(entry.err.query, undefined);
      }
      assert.equal(entries[0].error.reason, 'dependency_unavailable');
      assert.equal(entries[0].level, { debug: 20, info: 30, warn: 40, error: 50 }[level]);
    } finally { await app.close(); }
  });
}
