import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { createSecureContext, TLSSocket } from 'node:tls';
import nodemailer from 'nodemailer';

function applicationOptions(flag?: string) {
  const env = { ...process.env, APP_ENV: 'debug', APP_TRUST_PROXY: 'false', SMS_ENABLED: 'false',
    POSTGRES_USER: 'smtp_test_only', POSTGRES_PASSWORD: 'unused-test-password',
    POSTGRES_HOST: process.env.POSTGRES_HOST ?? 'postgres', POSTGRES_DB: 'guest_portal_test',
    GUEST_WIFI_SSID: 'SMTP Test', PUBLIC_BASE_URL: 'https://portal.example.test',
    VERIFY_PUBLIC_BASE_URL: 'https://verify.example.test',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '587', SMTP_SECURE: 'false',
    SMTP_USER: 'fixture-user', SMTP_PASS: 'fixture-password', SMTP_FROM: 'guest@example.test',
    MIKROTIK_BASE_URL: 'http://127.0.0.1/rest', MIKROTIK_USERNAME: 'unused', MIKROTIK_PASSWORD: 'unused',
    HOTSPOT_CREDENTIAL_ENCRYPTION_KEY: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    QR_PAIRING_MAX_ATTEMPTS: '5', QR_TOKEN_TTL_MINUTES: '15', QR_PAIRING_TTL_MINUTES: '2'
  } as NodeJS.ProcessEnv;
  delete env.SMTP_STARTTLS;
  if (flag !== undefined) env.SMTP_STARTTLS = flag;
  const script = `import nodemailer from 'nodemailer';
    let captured;
    nodemailer.createTransport = options => { captured = options; return {}; };
    await import('./dist/prod/src/lib/prod-src-lib-mail.js');
    console.log(JSON.stringify({ secure: captured.secure, requireTLS: captured.requireTLS }));`;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env, encoding: 'utf8', timeout: 10000, maxBuffer: 65536
  });
}

function enforcedOptions() {
  const result = applicationOptions();
  assert.equal(result.status, 0, 'Application configuration must load');
  const options = JSON.parse(result.stdout.trim()) as { secure: boolean; requireTLS: boolean };
  assert.deepEqual(options, { secure: false, requireTLS: true });
  return options;
}

test('SMTP STARTTLS: application transport defaults to required TLS and honors ENV', () => {
  enforcedOptions();
  for (const [value, expected] of [['true', true], ['false', false], ['', true]] as const) {
    const result = applicationOptions(value);
    assert.equal(result.status, 0);
    assert.equal(JSON.parse(result.stdout.trim()).requireTLS, expected);
  }
});

test('SMTP STARTTLS: invalid ENV values reject configuration without exposing credentials', () => {
  for (const value of ['invalid', 'enabled', '2']) {
    const result = applicationOptions(value);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SMTP_STARTTLS must be a boolean/);
    assert.equal((result.stdout + result.stderr).includes('fixture-password'), false);
  }
});

const fixture = readFileSync('inte/src/lib/inte-src-lib-mikrotik-tls.test.ts', 'utf8');
const key = fixture.match(/const key = `([\s\S]*?)`;/)?.[1];
const cert = fixture.match(/const cert = `([\s\S]*?)`;/)?.[1];
assert.ok(key && cert, 'Public local TLS fixtures must exist');
const secureContext = createSecureContext({ key, cert });

type Mode = 'valid' | 'missing' | 'broken' | 'untrusted' | 'hostname';
async function verifyLocal(mode: Mode) {
  const options = enforcedOptions();
  const sockets = new Set<Socket>();
  const counts = { connections: 0, starttls: 0, secureAuth: 0, clearAuth: 0, mail: 0, data: 0 };
  const server = createServer(socket => {
    counts.connections++;
    track(socket);
    attach(socket, false);
    socket.write('220 localhost isolated SMTP fixture\r\n');
  });
  function track(socket: Socket) {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
  }
  function attach(socket: Socket, encrypted: boolean) {
    let pending = '';
    const onData = (chunk: Buffer) => {
      pending += chunk.toString('utf8');
      if (pending.length > 16384) { socket.destroy(); return; }
      let end: number;
      while ((end = pending.indexOf('\r\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const command = line.split(' ', 1)[0].toUpperCase();
        if (command === 'EHLO' || command === 'HELO') {
          socket.write('250-localhost\r\n' + (!encrypted && mode !== 'missing' ? '250-STARTTLS\r\n' : '') + '250 AUTH PLAIN\r\n');
        } else if (command === 'STARTTLS') {
          counts.starttls++;
          if (mode === 'missing') { socket.write('502 STARTTLS unavailable\r\n'); continue; }
          socket.removeListener('data', onData);
          pending = '';
          socket.write('220 Begin TLS\r\n', () => {
            if (mode === 'broken') { socket.destroy(); return; }
            const tlsSocket = new TLSSocket(socket, { isServer: true, secureContext });
            track(tlsSocket);
            attach(tlsSocket, true);
          });
          return;
        } else if (command === 'AUTH') {
          if (encrypted) counts.secureAuth++; else counts.clearAuth++;
          socket.write(encrypted ? '235 Authentication successful\r\n' : '535 TLS required\r\n');
        } else if (command === 'QUIT') {
          socket.end('221 Bye\r\n');
        } else {
          if (command === 'MAIL') counts.mail++;
          if (command === 'DATA') counts.data++;
          socket.write('502 Unsupported\r\n');
        }
      }
    };
    socket.on('data', onData);
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const transport = nodemailer.createTransport({
    ...options, host: '127.0.0.1', port: address.port,
    auth: { user: 'fixture-user', pass: 'fixture-password' },
    tls: { rejectUnauthorized: true, servername: mode === 'hostname' ? 'wrong.example.test' : 'localhost',
      ...(mode === 'untrusted' ? {} : { ca: cert }) },
    connectionTimeout: 3000, greetingTimeout: 3000, socketTimeout: 3000,
    logger: false, debug: false
  });
  try {
    if (mode === 'valid') {
      assert.equal(await transport.verify(), true);
      assert.equal(counts.secureAuth, 1);
    } else {
      await assert.rejects(transport.verify(), (error: unknown) => {
        assert.ok(error instanceof Error);
        const details = error as Error & { code?: string };
        if (mode === 'missing') assert.equal(details.code, 'ETLS');
        if (mode === 'untrusted') assert.match(error.message, /self.signed|certificate/i);
        if (mode === 'hostname') assert.match(error.message, /hostname|altname|altnames|IP does not match/i);
        return true;
      });
      assert.equal(counts.secureAuth, 0);
    }
    assert.equal(counts.clearAuth, 0, 'Never authenticate without TLS');
    assert.equal(counts.mail, 0, 'Never start message delivery');
    assert.equal(counts.data, 0, 'Never transmit message content');
    assert.equal(counts.connections, 1, 'No reconnect or plaintext fallback');
    assert.equal(counts.starttls, 1);
  } finally {
    transport.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

for (const mode of ['valid', 'missing', 'broken', 'untrusted', 'hostname'] as const) {
  test(`SMTP STARTTLS isolated transport: ${mode}`, { timeout: 15000 }, async () => {
    const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    await verifyLocal(mode);
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, original);
  });
}
