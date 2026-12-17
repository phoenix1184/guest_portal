import assert from 'node:assert/strict';
import test from 'node:test';
import { createMikrotikFetch, type MikroTikFetch } from '../../../prod/src/lib/prod-src-lib-mikrotik-tls-transport.js';
import { readMikrotikTlsConfig } from '../../../prod/src/lib/prod-src-lib-mikrotik-tls-config.js';

const base = 'http://router.example.test/rest';
const settings = readMikrotikTlsConfig(base, { MIKROTIK_SSL: 'false' });
const transport = (fallback: MikroTikFetch) => createMikrotikFetch(base, settings, fallback);

test('APP-02: HTTP waits for the entire body and preserves response metadata', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  let completed = false;
  const pending = transport(async () => new Response(body, { status: 503, headers: { 'Content-Type': 'application/json', 'X-Test': 'preserved' } }))(base + '/test')
    .then(response => { completed = true; return response; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  stream.enqueue(new TextEncoder().encode('{"ok":'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  stream.enqueue(new TextEncoder().encode('false}'));
  stream.close();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('X-Test'), 'preserved');
  assert.deepEqual(await response.json(), { ok: false });
});

for (const partial of [false, true]) {
  test(`APP-02: abort cancels a stalled HTTP body (partial=${partial})`, { timeout: 2000 }, async () => {
    const abort = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { if (partial) controller.enqueue(new Uint8Array([65])); },
      cancel() { cancelled = true; }
    });
    const pending = transport(async (_url, init) => {
      assert.equal(init?.signal, abort.signal);
      return new Response(body);
    })(base + '/test', { signal: abort.signal });
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await new Promise<void>(resolve => setImmediate(resolve));
    abort.abort();
    await rejected;
    assert.equal(cancelled, true);
  });
}

test('APP-02: HTTP accepts exactly 1 MiB', async () => {
  const response = await transport(async () => new Response(new Uint8Array(1048576)))(base + '/test');
  assert.equal((await response.arrayBuffer()).byteLength, 1048576);
});

test('APP-02: HTTP cancels oversized chunked bodies, including error responses', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1048576));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() { cancelled = true; }
  });
  await assert.rejects(transport(async () => new Response(body, { status: 500 }))(base + '/test'), /exceeds size limit/);
  assert.equal(cancelled, true);
});

test('APP-02: HTTP preserves empty 204 responses', async () => {
  const response = await transport(async () => new Response(null, { status: 204 }))(base + '/test');
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
});
