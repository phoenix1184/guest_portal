import assert from 'node:assert/strict';
import test from 'node:test';
import { createRouterMaintenanceTransport } from '../../../prod/src/lib/prod-src-lib-router-maintenance-transport.js';

test('Router import reader: isolated transport regression tests', async t => {
  const env = { APP_ENV: 'test', MIKROTIK_SSL: 'false', MIKROTIK_ALLOW_SELF_SIGNED: 'false', MIKROTIK_TLS_INSECURE: 'false', MIKROTIK_CA_FILE: '', MIKROTIK_VERIFY_TLS: 'true' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const username = 'guest-7-8-abcdef12';
  const secret = 'IMPORT_FIXTURE_ONLY';
  const sealed = { ciphertext: 'fixture-ciphertext', iv: 'fixture-iv', tag: 'fixture-tag' };
  const account = () => ({ '.id': '*A', name: username, profile: 'day', password: secret, 'mac-address': 'aa:bb:cc:dd:ee:ff', disabled: 'false', 'limit-uptime': '1d', uptime: '0s' });
  function fixture(rows: unknown) {
    const requests: { path: string; method: string; body: unknown }[] = [];
    const transport = createRouterMaintenanceTransport({ baseUrl: 'http://127.0.0.1/rest', username: 'fixture-api', password: 'FIXTURE_API_ONLY', timeoutMs: 500 }, {
      allowTestTransport: true, fetcher: async (input, init) => {
        requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? 'GET', body: JSON.parse(String(init?.body)) });
        return Response.json(rows);
      }
    });
    return { transport, requests };
  }
  const signal = () => new AbortController().signal;
  const encrypt = (value: string) => { assert.equal(value, secret); return sealed; };
  try {
    function restorationFixture(mode = 'valid') {
      const expiresAt = new Date(Date.now() + 60000).toISOString();
      const comment = 'guest-maintenance:71:8 | gp-expiry-v1=' + expiresAt;
      const input = { username, password: 'RESTORATION_FIXTURE_ONLY', profile: 'day', limitUptime: '60s', comment };
      const state = { writes: 0, reads: 0, created: false, comment: undefined as string | undefined };
      const transport = createRouterMaintenanceTransport({ baseUrl: 'http://127.0.0.1/rest', username: 'fixture-api', password: 'FIXTURE_API_ONLY', timeoutMs: 500 }, {
        allowTestTransport: true, fetcher: async (request, init) => {
          const path = new URL(String(request)).pathname, body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (init?.method === 'PUT') {
            assert.equal(path, '/rest/ip/hotspot/user'); assert.equal(state.created, false); assert.equal(body.comment, comment);
            state.writes++; state.created = true;
            state.comment = mode === 'missing' ? undefined : mode === 'different' ? 'guest-maintenance:71:8 | gp-expiry-v1=' + new Date(Date.parse(expiresAt) + 1000).toISOString() : mode === 'invalid' ? 'guest-maintenance:71:8 | gp-expiry-v1=invalid' : comment;
            if (mode === 'lost') throw new Error('SIMULATED_RESPONSE_LOST');
            return Response.json({ '.id': '*B' });
          }
          assert.equal(init?.method, 'POST'); assert.equal(path, '/rest/ip/hotspot/user/print'); state.reads++;
          assert.deepEqual(body, { '.proplist': ['.id','name','profile','limit-uptime','comment'], '.query': ['name=' + username] });
          return Response.json(state.created ? [{ '.id': '*B', name: username, profile: 'day', 'limit-uptime': '60s', comment: state.comment, password: 'NEVER_PROJECT_THIS' }] : []);
        }
      });
      return { transport, input, state, expiresAt };
    }
    await t.test('restoration writes one exact expiry marker and verifies the projected readback', async () => {
      const f = restorationFixture(), result = await f.transport.create(f.input, signal());
      assert.equal(result.id, '*B'); assert.equal(result.expiresAt, f.expiresAt); assert.equal(result.limitUptimeSeconds, 60);
      assert.equal(f.state.writes, 1); assert.equal(f.state.reads, 2);
      assert.equal(Object.hasOwn(result, 'comment'), false); assert.equal(Object.hasOwn(result, 'password'), false);
      assert.equal(JSON.stringify(result).includes('NEVER_PROJECT_THIS'), false);
    });
    for (const mode of ['missing','different','invalid','lost']) await t.test('unconfirmed restoration never retries PUT / ' + mode, async () => {
      const f = restorationFixture(mode);
      await assert.rejects(f.transport.create(f.input, signal()), /MAINTENANCE_ROUTER_CREATE_UNCERTAIN/);
      assert.equal(f.state.writes, 1); assert.equal(f.state.created, true);
      await assert.rejects(f.transport.create(f.input, signal())); assert.equal(f.state.writes, 1);
    });
    await t.test('invalid restoration expiry, owner and deadline reject before IO', async () => {
      const f = restorationFixture();
      for (const comment of ['guest-maintenance:71:8', 'guest-maintenance:71:9 | gp-expiry-v1=' + f.expiresAt,
        'guest-maintenance:71:8 | gp-expiry-v1=2026-02-30T00:00:00.000Z', 'guest-maintenance:71:8 | gp-expiry-v1=2000-01-01T00:00:00.000Z',
        f.input.comment + ' | gp-expiry-v1=' + f.expiresAt]) {
        await assert.rejects(f.transport.create({ ...f.input, comment }, signal()), /MAINTENANCE_(ROUTER_REQUEST_INVALID|IMPORT_EXPIRY_INVALID)/);
      }
      assert.equal(f.state.reads, 0); assert.equal(f.state.writes, 0);
    });
    await t.test('exact-name read returns encrypted credentials, never plaintext', async () => {
      const f = fixture([account()]);
      assert.equal(f.requests.length, 0);
      const result = await f.transport.readImportAccount(username, signal(), encrypt);
      assert.ok(result);
      assert.equal(result.registrationId, 7); assert.equal(result.deviceId, 8);
      assert.equal(result.routerId, '*A'); assert.equal(result.profile, 'day');
      assert.equal(result.macAddress, 'AA:BB:CC:DD:EE:FF'); assert.equal(result.disabled, false);
      assert.equal(result.limitUptime, '1d'); assert.equal(result.uptime, '0s');
      assert.deepEqual(result.credential, sealed);
      assert.equal(JSON.stringify(result).includes(secret), false);
      assert.ok(Object.isFrozen(result)); assert.ok(Object.isFrozen(result.credential));
      assert.deepEqual(f.requests, [{ path: '/rest/ip/hotspot/user/print', method: 'POST', body: {
        '.proplist': ['.id','name','profile','password','mac-address','disabled','limit-uptime','uptime','comment'], '.query': ['name=' + username]
      } }]);
    });
    await t.test('expiry marker returns exact UTC deadline without exposing comment or password', async () => {
      const at='2026-01-03T04:05:06.007Z';
      for (const comment of ['gp-expiry-v1='+at,'guest-activation:test:7:8 | gp-expiry-v1='+at+' | private-note']) {
        const result=await fixture([{...account(),comment}]).transport.readImportAccount(username,signal(),encrypt);
        assert.ok(result);assert.equal(result.expiresAt,at);
        assert.equal(Object.hasOwn(result,'comment'),false);
        assert.equal(JSON.stringify(result).includes('private-note'),false);
      }
    });
    await t.test('missing expiry marker never invents a deadline', async () => {
      for (const comment of [undefined,'','legacy note']) {
        const result=await fixture([{...account(),comment}]).transport.readImportAccount(username,signal(),encrypt);
        assert.ok(result);assert.equal(Object.hasOwn(result,'expiresAt'),false);
      }
    });
    await t.test('invalid, duplicate and unsupported expiry markers reject before encryption', async () => {
      for (const comment of [null,42,'x'.repeat(4097),'gp-expiry-v1=invalid','gp-expiry-v2=2026-01-03T04:05:06.007Z','gp-expiry-v1=2026-02-30T04:05:06.007Z','gp-expiry-v1=2026-01-03T04:05:06Z','prefixgp-expiry-v1=2026-01-03T04:05:06.007Z','gp-expiry-v1=2026-01-03T04:05:06.007Z | gp-expiry-v1=2026-01-03T04:05:06.007Z']) {
        await assert.rejects(fixture([{...account(),comment}]).transport.readImportAccount(username,signal(),()=>{assert.fail('must not encrypt invalid expiry');}),/MAINTENANCE_IMPORT_EXPIRY_INVALID/);
      }
    });
    await t.test('absent account returns null without encrypting', async () => {
      const f = fixture([]);
      assert.equal(await f.transport.readImportAccount(username, signal(), () => { throw new Error('must not encrypt'); }), null);
      assert.equal(f.requests.length, 1);
    });
    await t.test('missing MAC and timers are not invented; empty password stays absent', async () => {
      const row: Record<string, unknown> = account();
      delete row['mac-address']; delete row['limit-uptime']; delete row.uptime; row.password = ''; row.disabled = true;
      const result = await fixture([row]).transport.readImportAccount(username, signal(), () => { throw new Error('must not encrypt'); });
      assert.ok(result);
      assert.equal(result.macAddress, null); assert.equal(result.limitUptime, null); assert.equal(result.uptime, null);
      assert.equal(result.credential, null); assert.equal(result.disabled, true);
    });
    await t.test('duplicate accounts reject rather than choosing one', async () => {
      await assert.rejects(fixture([account(), account()]).transport.readImportAccount(username, signal(), encrypt), /MAINTENANCE_ROUTER_IDENTITY_CONFLICT/);
    });
    await t.test('wrong identity, protected ID and malformed fields reject', async () => {
      for (const change of [{ name: 'guest-9-8-abcdef12' }, { '.id': '*0' }, { disabled: 'maybe' }, { 'mac-address': 'invalid' }, { uptime: '<invalid>' }, { password: 42 }]) {
        await assert.rejects(fixture([{ ...account(), ...change }]).transport.readImportAccount(username, signal(), encrypt), /MAINTENANCE_(IMPORT_ACCOUNT_INVALID|ROUTER_IDENTITY_CONFLICT)/);
      }
    });
    await t.test('invalid selection and pre-aborted requests perform no IO', async () => {
      const f = fixture([account()]);
      await assert.rejects(f.transport.readImportAccount('admin', signal(), encrypt), /MAINTENANCE_IMPORT_INPUT_INVALID/);
      const controller = new AbortController(); controller.abort();
      await assert.rejects(f.transport.readImportAccount(username, controller.signal, encrypt));
      assert.equal(f.requests.length, 0);
    });
    await t.test('encryption errors never disclose credential-bearing exceptions', async () => {
      await assert.rejects(fixture([account()]).transport.readImportAccount(username, signal(), () => { throw new Error(secret); }), error => error instanceof Error && error.message === 'MAINTENANCE_IMPORT_ENCRYPTION_FAILED');
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
