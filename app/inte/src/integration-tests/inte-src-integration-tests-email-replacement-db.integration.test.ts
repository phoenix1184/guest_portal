import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import ts from 'typescript';
import { pool, sql, withTransaction } from '../../../prod/src/db/prod-src-db-index.js';
import { config } from '../../../prod/src/prod-src-config.js';
import { createVerificationToken, sha256 } from '../../../prod/src/lib/prod-src-lib-credential-crypto.js';
import { createEmailOtp, normalizeEmailOtp, hashEmailOtp, verifyEmailOtp } from '../../../prod/src/lib/prod-src-lib-email-otp-crypto.js';

before(async () => {
  assert.equal(process.env.APP_ENV, 'test');
  const identity = (await pool.query('SELECT current_database() AS db,current_user AS role')).rows[0];
  assert.equal(identity.db, 'guest_portal_test');
  assert.equal(identity.role, 'guest_portal_test_runner');
});
after(async () => { await pool.end(); });

type Input = { registrationId: number; deviceId: number; email: string; purpose: 'initial_registration' };
type Issued = { otpCode: string; verificationToken: string; expiresAt: Date };
function productionReplacement(transactionRunner: typeof withTransaction): (input: Input) => Promise<Issued> {
  const source = readFileSync(new URL('../../../../prod/src/routes/prod-src-routes-register.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('register.ts', source, ts.ScriptTarget.ES2022, true);
  const functions = ['generateOtp', 'createOtpForDevice'].map(name => {
    const found = tree.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.equal(found.length, 1, 'Production function missing or ambiguous: ' + name);
    return found[0]!.getText(tree);
  });
  const javascript = ts.transpileModule(functions.join('\n') + '\nexports.replace = createOtpForDevice;',
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: { replace?: (input: Input) => Promise<Issued> } = {};
  new Script(javascript, { filename: 'actual-production-email-replacement.js' }).runInNewContext({
    exports, withTransaction: transactionRunner, config, sql, createEmailOtp, createVerificationToken, sha256, hashEmailOtp, Date, Error
  }, { timeout: 1000 });
  assert.equal(typeof exports.replace, 'function');
  return exports.replace!;
}
async function fixture() {
  const email = 'replacement-' + randomUUID() + '@example.invalid';
  const mac = '02:' + randomBytes(5).toString('hex').match(/../g)!.join(':').toUpperCase();
  const registrationId = (await pool.query(
    "INSERT INTO public.registrations(email,registration_method,status) VALUES($1,'email','pending') RETURNING id", [email])).rows[0].id as number;
  const close = async () => {
    await pool.query('DELETE FROM public.email_otps WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registration_devices WHERE registration_id=$1', [registrationId]);
    await pool.query('DELETE FROM public.registrations WHERE id=$1', [registrationId]);
  };
  try {
    const deviceId = (await pool.query(
      "INSERT INTO public.registration_devices(registration_id,client_mac,status,request_type) VALUES($1,$2,'pending','initial') RETURNING id", [registrationId, mac])).rows[0].id as number;
    const originalToken = createVerificationToken();
    await pool.query(
      "INSERT INTO public.email_otps(registration_id,device_id,email,code,verify_token_hash,purpose,expires_at) VALUES($1,$2,$3,'123456',$4,'initial_registration',clock_timestamp()+interval '10 minutes')",
      [registrationId, deviceId, email, sha256(originalToken)]);
    return { input: { registrationId, deviceId, email, purpose: 'initial_registration' as const }, originalToken, close };
  } catch (error) { await close(); throw error; }
}

test('Email dispatch DB: omitted dispatch fields default to outcome_unknown and never imply verification', async () => {
  const f = await fixture();
  try {
    const row = (await pool.query('SELECT dispatch_status,accepted_at,consumed FROM public.email_otps WHERE registration_id=$1', [f.input.registrationId])).rows[0];
    assert.equal(row.dispatch_status, 'outcome_unknown');
    assert.equal(row.accepted_at, null);
    assert.equal(row.consumed, false);
  } finally { await f.close(); }
});

test('Email dispatch DB: every allowed state round-trips independently from verification', async () => {
  const f = await fixture();
  try {
    const acceptedAt = new Date('2026-01-01T12:00:00.000Z');
    for (const status of ['pending', 'accepted', 'rejected', 'outcome_unknown']) {
      const row = (await pool.query('UPDATE public.email_otps SET dispatch_status=$1,accepted_at=$2 WHERE registration_id=$3 RETURNING dispatch_status,accepted_at,consumed',
        [status, status === 'accepted' ? acceptedAt : null, f.input.registrationId])).rows[0];
      assert.equal(row.dispatch_status, status);
      assert.equal(row.accepted_at?.toISOString() ?? null, status === 'accepted' ? acceptedAt.toISOString() : null);
      assert.equal(row.consumed, false);
    }
    const registration = (await pool.query('SELECT status FROM public.registrations WHERE id=$1', [f.input.registrationId])).rows[0];
    assert.equal(registration.status, 'pending');
  } finally { await f.close(); }
});

test('Email dispatch DB: invalid and null states are rejected and leave the OTP unchanged', async () => {
  const f = await fixture();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const status of ['', 'sent', 'delivered', 'ACCEPTED', null]) {
      await client.query('SAVEPOINT invalid_dispatch');
      await assert.rejects(client.query('UPDATE public.email_otps SET dispatch_status=$1 WHERE registration_id=$2', [status, f.input.registrationId]),
        status === null ? { code: '23502', column: 'dispatch_status' } : { code: '23514', constraint: 'email_otp_dispatch_check' });
      await client.query('ROLLBACK TO SAVEPOINT invalid_dispatch');
      await client.query('RELEASE SAVEPOINT invalid_dispatch');
    }
    const row = (await client.query('SELECT dispatch_status,accepted_at FROM public.email_otps WHERE registration_id=$1', [f.input.registrationId])).rows[0];
    assert.equal(row.dispatch_status, 'outcome_unknown');
    assert.equal(row.accepted_at, null);
  } finally { await client.query('ROLLBACK'); client.release(); await f.close(); }
});

test('Email dispatch DB: accepted requires a timestamp and all other states forbid it', async () => {
  const f = await fixture();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const status of ['pending', 'accepted', 'rejected', 'outcome_unknown']) {
      await client.query('SAVEPOINT invalid_acceptance');
      await assert.rejects(client.query('UPDATE public.email_otps SET dispatch_status=$1,accepted_at=$2 WHERE registration_id=$3',
        [status, status === 'accepted' ? null : new Date(), f.input.registrationId]),
        { code: '23514', constraint: 'email_otp_accepted_check' });
      await client.query('ROLLBACK TO SAVEPOINT invalid_acceptance');
      await client.query('RELEASE SAVEPOINT invalid_acceptance');
    }
    const row = (await client.query('SELECT dispatch_status,accepted_at,consumed FROM public.email_otps WHERE registration_id=$1', [f.input.registrationId])).rows[0];
    assert.equal(row.dispatch_status, 'outcome_unknown');
    assert.equal(row.accepted_at, null);
    assert.equal(row.consumed, false);
  } finally { await client.query('ROLLBACK'); client.release(); await f.close(); }
});

test('Email replacement DB: eight concurrent replacements leave exactly one valid code and link', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const replace = productionReplacement(withTransaction);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => replace(f.input)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 8, 'All eight replacements must commit');
    const rows = (await pool.query(
      'SELECT id,code,consumed,verify_token_hash,expires_at,(expires_at>clock_timestamp()) AS unexpired FROM public.email_otps WHERE registration_id=$1 AND device_id=$2 ORDER BY id',
      [f.input.registrationId, f.input.deviceId])).rows;
    assert.equal(rows.length, 9);
    const live = rows.filter(row => !row.consumed && row.unexpired && row.verify_token_hash !== null);
    assert.equal(live.length, 1);
    assert.equal(rows[0].consumed, true);
    assert.equal(rows[0].verify_token_hash, null);
    for (const row of rows.filter(row => row.id !== live[0].id)) {
      assert.equal(row.consumed, true); assert.equal(row.verify_token_hash, null);
      assert.equal(new Date(row.expires_at).getTime(), 0);
    }
    const issued = results.filter((result): result is PromiseFulfilledResult<Issued> => result.status === 'fulfilled').map(result => result.value);
    for (const value of issued) {
      assert.equal(value.otpCode.length, config.otp.length);
      assert.match(value.otpCode, /[2-9]/);
      assert.equal(normalizeEmailOtp(value.otpCode.toLowerCase(), config.otp.length), value.otpCode);
    }
    assert.equal(issued.filter(value => sha256(value.verificationToken) === live[0].verify_token_hash).length, 1);
    assert.notEqual(live[0].verify_token_hash, sha256(f.originalToken));
    const winner = issued.find(value => sha256(value.verificationToken) === live[0].verify_token_hash)!;
    assert.match(live[0].code, /^email-hmac-v1\$[a-f0-9]{64}$/);
    assert.equal(issued.some(value => value.otpCode === live[0].code), false);
    assert.equal(verifyEmailOtp(winner.otpCode, live[0].code, {
      ...f.input, verifyTokenHash: live[0].verify_token_hash
    }, config.security.hotspotCredentialEncryptionKey), true);
    for (const value of issued.filter(value => value.verificationToken !== winner.verificationToken)) {
      assert.equal(verifyEmailOtp(value.otpCode, live[0].code, {
        ...f.input, verifyTokenHash: sha256(value.verificationToken)
      }, config.security.hotspotCredentialEncryptionKey), false);
    }
  } finally { await f.close(); }
});

test('Email replacement DB: failed INSERT rolls back prior invalidation and preserves the original code and link', { timeout: 20000 }, async () => {
  const f = await fixture();
  let insertAttempted = false;
  let invalidationObserved = false;
  try {
    const snapshot = async () => (await pool.query('SELECT * FROM public.email_otps WHERE registration_id=$1 ORDER BY id', [f.input.registrationId])).rows;
    const beforeRows = await snapshot();
    const faultTransaction = ((work: (tx: any) => Promise<unknown>) => withTransaction(async tx => {
      const wrapped = new Proxy(tx, { get(target, key) {
        if (key === 'query') return async (query: { text: string; values: unknown[] }) => {
          if (!query.text.trim().startsWith('INSERT INTO email_otps')) return target.query(query);
          insertAttempted = true;
          const invalidated = await target.query('SELECT consumed,verify_token_hash FROM public.email_otps WHERE registration_id=$1', [f.input.registrationId]);
          invalidationObserved = invalidated.rows.length === 1 && invalidated.rows[0]?.consumed === true && invalidated.rows[0]?.verify_token_hash === null;
          // device_id is the second value; an impossible id makes the INSERT fail with a foreign-key error.
          return target.query({ text: query.text, values: [query.values[0], -2147483648, ...query.values.slice(2)] });
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      return work(wrapped);
    })) as typeof withTransaction;
    await assert.rejects(productionReplacement(faultTransaction)(f.input), (error: unknown) => {
      let current: any = error;
      for (let depth = 0; depth < 5 && current; depth++, current = current.cause) {
        if (current.code === '23503') return true;
      }
      return false;
    });
    assert.equal(insertAttempted, true);
    assert.equal(invalidationObserved, true, 'Old token must have been invalidated inside the failing transaction');
    const afterRows = await snapshot();
    assert.deepEqual(afterRows, beforeRows);
    assert.equal(afterRows.length, 1);
    assert.equal(afterRows[0].consumed, false);
    assert.equal(afterRows[0].verify_token_hash, sha256(f.originalToken));
    assert.ok(new Date(afterRows[0].expires_at).getTime() > Date.now());
  } finally { await f.close(); }
});
