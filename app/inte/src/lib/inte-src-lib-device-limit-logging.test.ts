import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { Writable } from 'node:stream';
import Fastify, { LogController } from 'fastify';
import ts from 'typescript';

const path = 'prod/src/lib/prod-src-lib-guest-access.ts';
const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true);
const functions = source.statements.filter(ts.isFunctionDeclaration)
  .filter(node => node.name?.text === 'logDeviceLimitReached');
assert.equal(functions.length, 1);
assert.ok(functions[0].body);
const javascript = ts.transpileModule('(async function(logger, input) ' + functions[0].body.getText(source) + ')',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const run = new Script(javascript).runInNewContext({
  config: { access: { maxDevicesPerAccess: 2 } }
}, { timeout: 1000 });

for (const level of ['debug', 'info', 'warn', 'error'] as const) {
  test(`Device limit logging: MAC only at debug and no email at ${level}`, async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); } });
    const app = Fastify({ logger: { level, stream },
      logController: new LogController({ disableRequestLogging: true }) });
    const input = { registrationId: 123, clientMac: '02:AA:BB:CC:DD:EE',
      email: 'private-device-limit@example.invalid', activeDeviceCount: 2 };
    try {
      await run(app.log.child({ reqId: 'device-limit-test' }), input);
      const output = lines.join('');
      const entries = output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.equal(output.includes(input.email), false);
      assert.equal(output.includes(input.clientMac), level === 'debug');
      assert.equal(entries.length, level === 'debug' ? 2 : level === 'error' ? 0 : 1);
      for (const entry of entries) {
        assert.equal(entry.reqId, 'device-limit-test');
        assert.equal(entry.registrationId, input.registrationId);
        assert.equal(Object.hasOwn(entry, 'email'), false);
        if (entry.level === 20) {
          assert.equal(entry.event, 'guest_additional_device_limit_details');
          assert.equal(entry.clientMac, input.clientMac);
        } else {
          assert.equal(entry.level, 40);
          assert.equal(entry.event, 'guest_additional_device_limit_reached');
          assert.equal(entry.activeDeviceCount, 2);
          assert.equal(entry.maxDevices, 2);
          assert.equal(Object.hasOwn(entry, 'clientMac'), false);
        }
      }
    } finally { await app.close(); }
  });
}
