import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import ts from 'typescript';
import { errorCategory } from '../../../prod/src/lib/prod-src-lib-http-errors.js';

const levels = ['debug', 'info', 'warn', 'error'] as const;
type Level = typeof levels[number];
function tree(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true);
}
function collect<T extends ts.Node>(root: ts.Node, match: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  function visit(node: ts.Node): void {
    if (match(node)) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}
function evaluate(expression: string, context: Record<string, unknown>): any {
  const javascript = ts.transpileModule('(' + expression + ')',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Script(javascript).runInNewContext(context, { timeout: 1000 });
}
const server = tree('prod/src/prod-src-server.ts');
const configurations = collect(server, ts.isPropertyAssignment)
  .filter(node => node.name.getText(server) === 'serializers');
assert.equal(configurations.length, 1);
const serializers = evaluate(configurations[0].initializer.getText(server), { errorCategory });
const clientIp = '192.0.2.123';
const clientMac = '02:AA:BB:CC:DD:EE';
const fullName = 'PRIVATE_TEST_GUEST_NAME';
const secret = 'PRIVATE_TEST_OTP_TOKEN_PASSWORD';

for (const route of ['activate-hotspot-access', 'portal-state']) {
  const source = tree('prod/src/routes/prod-src-routes-' + route + '.ts');
  const calls = collect(source, ts.isCallExpression).filter(node => {
    if (!ts.isPropertyAccessExpression(node.expression)) return false;
    return ['logger', 'request.log'].includes(node.expression.expression.getText(source)) &&
      (levels as readonly string[]).includes(node.expression.name.text);
  });
  assert.ok(calls.length > 0);
  for (const level of levels) {
    test(`Route logging ${route}: diagnostic privacy at ${level}`, async () => {
      const lines: string[] = [];
      const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
      const app = Fastify({ logger: { level, stream, serializers },
        logController: new LogController({ disableRequestLogging: true }) });
      const logger = app.log.child({ reqId: 'privacy-test-request' });
      const endsAt = new Date('2030-01-01T00:00:00Z');
      const context = { clientIp, clientMac, registrationId: 123,
        device: { id: 456, clientMac },
        allowed: new Set(['IMPORTED_ACCESS_BUSY']), databaseCode: '42501',
        registration: { id: 123, fullName, registrationMethod: 'sms' },
        hotspot: { deviceId: 456, clientMac, requestType: 'initial', createdNow: true,
          profile: 'day', endsAt: endsAt.toISOString(), activeDeviceCount: 1 },
        activeDevice: { registrationId: 123, deviceId: 456, endsAt },
        verifiedDevice: { registrationId: 123, deviceId: 456 },
        config: { access: { maxDevicesPerAccess: 2 } },
        request: { ip: clientIp }, event: 'guest_access_activated',
        reason: route === 'activate-hotspot-access' ? secret : 'device_not_authorized',
        error: Object.assign(new Error(secret), { stack: secret, cause: { detail: secret } }) };
      try {
        for (const call of calls) {
          assert.ok(ts.isPropertyAccessExpression(call.expression));
          const method = call.expression.name.text as Level;
          const args = evaluate('[' + call.arguments.map(arg => arg.getText(source)).join(',') + ']', context);
          logger[method](args[0] as Record<string, unknown>, String(args[1]));
        }
        const output = lines.join('');
        const entries = output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        // The activation module logs nothing at error level (its HTTP route was removed).
        if (!(route === "activate-hotspot-access" && level === "error")) assert.ok(entries.length > 0);
        assert.equal(output.includes(secret), false);
        if (route === 'activate-hotspot-access' && level !== 'error') {
          const failure = entries.find(entry => entry.event === 'guest_activation_or_resume_failed');
          assert.ok(failure);
          assert.equal(failure.level, 40);
          assert.equal(failure.registrationId, 123); assert.equal(failure.deviceId, 456);
          assert.equal(failure.phase, 'activation_or_resume'); assert.equal(failure.outcome, 'unconfirmed');
          assert.equal(failure.reason, 'ACTIVATION_UNCONFIRMED');
          assert.equal(failure.databaseCode, '42501');
        }
        for (const entry of entries) {
          assert.equal(entry.reqId, 'privacy-test-request');
          assert.equal(typeof entry.event, 'string');
          if (entry.level !== 20) {
            for (const value of [clientIp, clientMac, fullName]) {
              assert.equal(JSON.stringify(entry).includes(value), false);
            }
          }
        }
        if (level === 'debug') {
          const diagnostic = entries.find(entry => entry.event === (route === 'portal-state'
            ? 'guest_access_resume_details' : 'guest_hotspot_login_details'));
          assert.ok(diagnostic);
          assert.equal(diagnostic.level, 20);
          assert.equal(diagnostic.clientIp, clientIp);
          assert.equal(diagnostic.clientMac, clientMac);
          if (route === 'activate-hotspot-access') assert.equal(diagnostic.fullName, fullName);
        } else {
          for (const value of [clientIp, clientMac, fullName]) assert.equal(output.includes(value), false);
        }
      } finally { await app.close(); }
    });
  }
}
