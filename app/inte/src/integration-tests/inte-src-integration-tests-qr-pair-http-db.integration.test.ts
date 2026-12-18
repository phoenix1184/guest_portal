import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after } from "node:test";

import Fastify from "fastify";
import pg from "pg";
import { pool } from "../../../prod/src/db/prod-src-db-index.js";
import { config } from "../../../prod/src/prod-src-config.js";

import {
  readPostgresPasswordFromFile
} from "../../../prod/src/lib/prod-src-lib-postgres-password.js";
import {
  hashPairingCode
} from "../../../prod/src/lib/prod-src-lib-qr-access.js";
import {
  assertTestDatabase
} from "../lib/inte-src-lib-test-db-guard.js";
import {
  readTestDatabaseContract
} from "../../../prod/src/lib/prod-src-lib-app-mode.js";
import {
  qrPairRoutes
} from "../../../prod/src/routes/prod-src-routes-qr-pair.js";

import { completeQrPairingActivation } from "../../../prod/src/lib/prod-src-lib-qr-pairing-completion.js";
import { MikroTikClient } from "../../../prod/src/lib/prod-src-lib-mikrotik-client.js";
import { portalStateRoutes } from "../../../prod/src/routes/prod-src-routes-portal-state.js";
const { Client } = pg;
after(async () => { await pool.end(); });

const requestClientMac = "AA:BB:CC:DD:EE:FF";
const clientMac = "AA:BB:CC:DD:EE:FF";
const clientIp = "192.168.10.150";
const pairingCode = "A".repeat(config.qr.pairingCodeLength - 1) + "2";

async function logQrTestState(fixture: QrFixture, stage: string,
  details: Record<string, number | string | boolean | null> = {}): Promise<void> {
  const state = await fixture.client.query(
    `SELECT t.id AS token_id, t.status AS token_status,
       t.consumed_registration_id, t.consumed_device_id, t.replacement_token_id,
       s.id AS session_id, s.status AS session_status,
       s.claimed_registration_id, s.claimed_device_id,
       (SELECT count(*)::int FROM registration_devices d
        WHERE d.registration_id = s.claimed_registration_id) AS device_count
     FROM qr_access_tokens t LEFT JOIN qr_pairing_sessions s
       ON s.qr_access_token_id = t.id WHERE t.id = $1`, [fixture.tokenId]);
  const audits = await fixture.client.query(
    `SELECT action, target_type, target_id, result FROM admin_audit_log
     WHERE (target_type = 'qrtoken' AND target_id = $1)
        OR (target_type = 'qrpairingsession' AND target_id = $2)
     ORDER BY id`, [String(fixture.tokenId), String(fixture.sessionId)]);
  console.info(JSON.stringify({ event: 'qr_http_db_diagnostic',
    at: new Date().toISOString(), stage, ...details, state: state.rows, audits: audits.rows }));
}

function logQrTestError(error: unknown): void {
  const e = error as { name?: string; code?: string; constraint?: string;
    stack?: string; expected?: unknown; actual?: unknown };
  console.error(JSON.stringify({ event: 'qr_http_db_test_error', at: new Date().toISOString(),
    name: e?.name, code: e?.code, constraint: e?.constraint,
    expected: typeof e?.expected === 'number' ? e.expected : undefined,
    actual: typeof e?.actual === 'number' ? e.actual : undefined,
    stack: typeof e?.stack === 'string' ? e.stack.split('\n')
      .filter(line => /^\s+at /.test(line)).slice(0, 12) : [] }));
}

type QrFixture = {
  client: pg.Client;
  tokenId: number;
  sessionId: number;
  tokenHash: string;
  pairingCodeHash: string;
};

type TokenState = {
  status: string;
  consumedRegistrationId: number | null;
  consumedDeviceId: number | null;
  replacementTokenId: number | null;
};

type SessionState = {
  status: string;
  claimedRegistrationId: number | null;
  claimedDeviceId: number | null;
  claimedClientMac: string | null;
  claimedClientIp: string | null;
};

function createClient(): pg.Client {
  const testDatabaseContract = readTestDatabaseContract();
  const database = assertTestDatabase(
    process.env.POSTGRES_DB
  );

  return new Client({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database,
    user: process.env.POSTGRES_USER,
    password: readPostgresPasswordFromFile(
      testDatabaseContract.passwordFile
    )
  });
}

async function createQrFixture(): Promise<QrFixture> {
  const client = createClient();
  const testId = randomUUID();
  const tokenHash = `qr-http-db-token-${testId}`;
  const pairingCodeHash = hashPairingCode(pairingCode);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);

  await client.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      ["guest-portal-qr-pairing-claim"]
    );

    const tokenResult = await client.query<{
      id: number;
    }>(
      `
        INSERT INTO qr_access_tokens (
          token_hash,
          access_type,
          access_duration_hours,
          status,
          display_label,
          expires_at,
          reserved_at,
          reservation_expires_at
        )
        VALUES (
          $1,
          'day',
          24,
          'reserved',
          $2,
          $3,
          $4,
          $3
        )
        RETURNING id
      `,
      [
        tokenHash,
        `QR HTTP DB Test ${testId}`,
        expiresAt,
        now
      ]
    );

    const token = tokenResult.rows[0];
    assert.ok(token);

    const sessionResult = await client.query<{
      id: number;
    }>(
      `
        INSERT INTO qr_pairing_sessions (
          qr_access_token_id,
          pairing_code_hash,
          status,
          expires_at,
          attempt_count,
          max_attempts
        )
        VALUES ($1, $2, 'pending', $3, 0, 5)
        RETURNING id
      `,
      [
        token.id,
        pairingCodeHash,
        expiresAt
      ]
    );

    const session = sessionResult.rows[0];
    assert.ok(session);

    await client.query("COMMIT");

    return {
      client,
      tokenId: token.id,
      sessionId: session.id,
      tokenHash,
      pairingCodeHash
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end();
    throw error;
  }
}

async function cleanupQrFixture(
  fixture: QrFixture,
  registrationId: number | null
): Promise<void> {
  try {
    await fixture.client.query(
      `
        DELETE FROM admin_audit_log
        WHERE target_type = 'qrpairingsession'
          AND target_id IN (
            SELECT id::text
            FROM qr_pairing_sessions
            WHERE pairing_code_hash = $1
          )
      `,
      [fixture.pairingCodeHash]
    );

    await fixture.client.query(
      `
        DELETE FROM admin_audit_log
        WHERE target_type = 'qrtoken'
          AND target_id IN (
            SELECT id::text
            FROM qr_access_tokens
            WHERE token_hash = $1
              OR id = (
                SELECT replacement_token_id
                FROM qr_access_tokens
                WHERE token_hash = $1
              )
          )
      `,
      [fixture.tokenHash]
    );

    await fixture.client.query(
      `
        DELETE FROM qr_pairing_sessions
        WHERE pairing_code_hash = $1
      `,
      [fixture.pairingCodeHash]
    );

    const replacementResult = await fixture.client.query<{
      replacementTokenId: number | null;
    }>(
      `
        SELECT
          replacement_token_id AS "replacementTokenId"
        FROM qr_access_tokens
        WHERE token_hash = $1
      `,
      [fixture.tokenHash]
    );

    const replacementTokenId =
      replacementResult.rows[0]?.replacementTokenId ?? null;

    await fixture.client.query(
      `
        UPDATE qr_access_tokens
        SET replacement_token_id = NULL
        WHERE token_hash = $1
      `,
      [fixture.tokenHash]
    );

    if (replacementTokenId !== null) {
      await fixture.client.query(
        `
          DELETE FROM qr_access_tokens
          WHERE id = $1
        `,
        [replacementTokenId]
      );
    }

    await fixture.client.query(
      `
        DELETE FROM qr_access_tokens
        WHERE token_hash = $1
      `,
      [fixture.tokenHash]
    );

    if (registrationId !== null) {
      await fixture.client.query(
        "DELETE FROM public.guest_activation_operations WHERE registration_id=$1",
        [registrationId]
      );
      await fixture.client.query(
        `
          DELETE FROM email_otps
          WHERE registration_id = $1
        `,
        [registrationId]
      );

      await fixture.client.query(
        `
          DELETE FROM hotspot_logins
          WHERE registration_id = $1
        `,
        [registrationId]
      );

      await fixture.client.query(
        `
          DELETE FROM registration_devices
          WHERE registration_id = $1
        `,
        [registrationId]
      );

      await fixture.client.query(
        `
          DELETE FROM registrations
          WHERE id = $1
            AND registration_method = 'qr'
        `,
        [registrationId]
      );
    }
  } catch (error) {
    logQrTestError(error);
    throw error;
  } finally {
    await fixture.client.end();
  }
}

test("QR resume DB: failed login recovers through portal-resume and audits success exactly once", async (t) => {
  const fixture = await createQrFixture();
  const app = Fastify();
  let registrationId: number | null = null;
  let routerCreates = 0;
  let routerLogins = 0;
  let routerAccount: { id: string; username: string; profile: string } | null = null;
  t.mock.method(MikroTikClient.prototype, "guestActivationTransport", function (this: MikroTikClient): ReturnType<MikroTikClient["guestActivationTransport"]> {
    return {
      lookup: async (username) => routerAccount?.username === username ? [{ ...routerAccount }] : [],
      create: async (input) => {
        const account = await this.createHotspotUser(input);
        routerAccount = { ...account, profile: input.profile };
        return routerAccount;
      },
      login: async (input) => {
        await this.loginHotspotClient(input);
      }
    };
  });

  t.mock.method(MikroTikClient.prototype, "findHotspotHost", async (mac: string) => ({
    address: clientIp, "mac-address": mac
  }));
  t.mock.method(MikroTikClient.prototype, "createHotspotUser", async (input: { username: string }) => {
    routerCreates += 1;
    return { id: "*A5", username: input.username };
  });
  t.mock.method(MikroTikClient.prototype, "loginHotspotClient", async () => {
    routerLogins += 1;
    if (routerLogins === 1) throw new Error("Simulated login failure after persisted router user");
    return clientIp;
  });
  const successAudits = async () => (await fixture.client.query(
    `SELECT action,result FROM public.admin_audit_log
     WHERE target_type='qrpairingsession' AND target_id=$1 AND action='qractivationsucceeded'
     ORDER BY id`, [String(fixture.sessionId)]
  )).rows;
  try {
    await qrPairRoutes(app);
    await portalStateRoutes(app);
    const first = await app.inject({
      method: "POST", url: "/qr/pair", remoteAddress: clientIp,
      payload: { pairingCode, clientMac: requestClientMac }
    });
    const claimed = await fixture.client.query<{ registration_id: number; device_id: number }>(
      `SELECT claimed_registration_id AS registration_id, claimed_device_id AS device_id
       FROM public.qr_pairing_sessions WHERE id=$1`, [fixture.sessionId]);
    registrationId = claimed.rows[0]?.registration_id ?? null;
    const deviceId = claimed.rows[0]?.device_id;
    await logQrTestState(fixture, "resume_initial_login_failed", {
      httpStatus: first.statusCode, routerCreates, routerLogins
    });
    assert.equal(first.statusCode, 502);
    assert.equal(first.json().status, "activation_pending");
    assert.ok(registrationId);
    assert.ok(deviceId);
    assert.equal(routerCreates, 1);
    assert.equal(routerLogins, 1);
    assert.deepEqual(await successAudits(), []);
    const persisted = await fixture.client.query(
      `SELECT h.id,d.status FROM public.hotspot_logins h
       JOIN public.registration_devices d ON d.id=h.device_id AND d.registration_id=h.registration_id
       WHERE h.registration_id=$1 AND h.device_id=$2 AND h.active=true`, [registrationId, deviceId]);
    assert.equal(persisted.rows.length, 1);
    assert.equal(persisted.rows[0].status, "active");
    const loginId = persisted.rows[0].id;
    const retry = await fixture.client.query(
      `UPDATE public.guest_activation_operations
       SET next_attempt_at=clock_timestamp()-interval '1 second'
       WHERE registration_id=$1 AND device_id=$2 AND status='retry_pending'
         AND router_create_state='confirmed' RETURNING id`,
      [registrationId, deviceId]);
    assert.equal(retry.rows.length, 1);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resumed = await app.inject({
        method: "POST", url: "/portal-resume", remoteAddress: clientIp,
        headers: { origin: new URL(process.env.PUBLIC_BASE_URL!).origin,
          "content-type": "application/json", "sec-fetch-site": "same-origin" },
        payload: { clientMac: requestClientMac }
      });
      await logQrTestState(fixture, "resume_after_login_failure", {
        attempt: attempt + 1, httpStatus: resumed.statusCode, routerCreates, routerLogins
      });
      assert.equal(resumed.statusCode, 200);
      assert.equal(resumed.json().status, "verified");
      assert.equal(resumed.json().registrationId, registrationId);
      assert.equal(resumed.json().deviceId, deviceId);
      assert.deepEqual(await successAudits(), [{ action: "qractivationsucceeded", result: "success" }]);
      assert.equal(routerCreates, 1);
      assert.equal(routerLogins, attempt + 2);
      const logins: pg.QueryResult<{ id: number }> = await fixture.client.query<{ id: number }>(
        "SELECT id FROM public.hotspot_logins WHERE registration_id=$1 AND device_id=$2", [registrationId, deviceId]);
      assert.deepEqual(logins.rows, [{ id: loginId }]);
    }
    const audits = await fixture.client.query(
      `SELECT action,result FROM public.admin_audit_log WHERE
       (target_type='qrpairingsession' AND target_id=$1) OR (target_type='qrtoken' AND target_id=$2)
       ORDER BY action`, [String(fixture.sessionId), String(fixture.tokenId)]);
    assert.deepEqual(audits.rows, [
      { action: "qractivationsucceeded", result: "success" },
      { action: "qrpairingsessionclaimed", result: "success" },
      { action: "qrtokenconsumed", result: "success" }
    ]);
  } catch (error) {
    logQrTestError(error);
    await logQrTestState(fixture, "resume_regression_failure").catch(() => undefined);
    throw error;
  } finally {
    try { await app.close(); }
    finally {
      t.mock.restoreAll();
      try {
        if (registrationId === null) {
          const current = await fixture.client.query(
            "SELECT claimed_registration_id FROM public.qr_pairing_sessions WHERE id=$1", [fixture.sessionId]);
          registrationId = current.rows[0]?.claimed_registration_id ?? null;
        }
      } finally { await cleanupQrFixture(fixture, registrationId); }
    }
  }
});

test(
  "activates a QR guest access and logs eight parallel and repeated completions exactly once",
  async () => {
    const fixture = await createQrFixture();
    const app = Fastify();
    let registrationId: number | null = null;
    let activatedDeviceId: number | null = null;
    let hostLookupCount = 0;
    let activationCount = 0;

    try {
      await qrPairRoutes(app, {
        mikrotikClient: {
          async findHotspotHost(macAddress: string) {
            hostLookupCount += 1;

            return {
              address: clientIp,
              "mac-address": macAddress
            };
          }
        },
        completeActivation: async (input) => {
          await Promise.all(Array.from({ length: 8 }, () =>
            completeQrPairingActivation(input)
          ));
          await completeQrPairingActivation(input);
          await logQrTestState(fixture, "completion_repeated", {
            parallelCalls: 8, sequentialCalls: 1
          });
        },
        async activateAccess(
          claimedRegistrationId,
          _logger,
          claimedDeviceId
        ) {
          activationCount += 1;
          registrationId = claimedRegistrationId;
          activatedDeviceId = claimedDeviceId ?? null;

          assert.ok(activatedDeviceId);

          return {
            status: "ok",
            message: "Fake-WLAN-Zugang aktiviert",
            registrationId: claimedRegistrationId,
            deviceId: activatedDeviceId,
            profile: "hs-profile-gast",
            startsAt: "2026-01-01T00:00:00.000Z",
            endsAt: "2026-01-02T00:00:00.000Z"
          };
        }
      });

      const response = await app.inject({
        method: "POST",
        url: "/qr/pair",
        remoteAddress: clientIp,
        payload: {
          pairingCode,
          clientMac: requestClientMac
        }
      });

      await logQrTestState(fixture, "success_http_response", {
        httpStatus: response.statusCode, hostLookupCount, activationCount
      });
      assert.equal(
        response.statusCode,
        200,
        `QR-Pairing antwortete mit: ${response.body}; ` +
          `Host check calls: ${hostLookupCount}; ` +
          `Aktivierungs-Aufrufe: ${activationCount}`
      );
      assert.equal(hostLookupCount, 1);
      assert.equal(activationCount, 1);
      assert.ok(registrationId);
      assert.ok(activatedDeviceId);

      assert.deepEqual(response.json(), {
        status: "ok",
        message: "Fake-WLAN-Zugang aktiviert",
        registrationId,
        deviceId: activatedDeviceId,
        profile: "hs-profile-gast",
        startsAt: "2026-01-01T00:00:00.000Z",
        endsAt: "2026-01-02T00:00:00.000Z"
      });

      const sessionResult = await fixture.client.query<SessionState>(
        `
          SELECT
            status,
            claimed_registration_id AS "claimedRegistrationId",
            claimed_device_id AS "claimedDeviceId",
            claimed_client_mac AS "claimedClientMac",
            claimed_client_ip AS "claimedClientIp"
          FROM qr_pairing_sessions
          WHERE id = $1
        `,
        [fixture.sessionId]
      );

      assert.deepEqual(sessionResult.rows, [
        {
          status: "claimed",
          claimedRegistrationId: registrationId,
          claimedDeviceId: activatedDeviceId,
          claimedClientMac: clientMac,
          claimedClientIp: clientIp
        }
      ]);

      const tokenResult = await fixture.client.query<TokenState>(
        `
          SELECT
            status,
            consumed_registration_id AS "consumedRegistrationId",
            consumed_device_id AS "consumedDeviceId",
            replacement_token_id AS "replacementTokenId"
          FROM qr_access_tokens
          WHERE id = $1
        `,
        [fixture.tokenId]
      );

      const token = tokenResult.rows[0];

      assert.ok(token);
      assert.equal(token.status, "consumed");
      assert.equal(token.consumedRegistrationId, registrationId);
      assert.equal(token.consumedDeviceId, activatedDeviceId);
      assert.equal(token.replacementTokenId, null);

      const replacementResult = await fixture.client.query<{
        id: number;
        accessType: string;
        accessDurationHours: number;
        status: string;
      }>(
        `
          SELECT
            id,
            access_type AS "accessType",
            access_duration_hours AS "accessDurationHours",
            status
          FROM qr_access_tokens
          WHERE id = $1
        `,
        [token.replacementTokenId]
      );

      assert.deepEqual(replacementResult.rows, []);

      const auditResult = await fixture.client.query<{
        action: string;
        targetType: string;
        targetId: string | null;
        result: string;
      }>(
        `
          SELECT
            action,
            target_type AS "targetType",
            target_id AS "targetId",
            result
          FROM admin_audit_log
          WHERE
            (
              target_type = 'qrpairingsession'
              AND target_id = $1
            )
            OR (
              target_type = 'qrtoken'
              AND target_id = $2
            )
          ORDER BY action
        `,
        [
          String(fixture.sessionId),
          String(fixture.tokenId)
        ]
      );

      assert.deepEqual(auditResult.rows, [
        {
          action: "qractivationsucceeded",
          targetType: "qrpairingsession",
          targetId: String(fixture.sessionId),
          result: "success"
        },
        {
          action: "qrpairingsessionclaimed",
          targetType: "qrpairingsession",
          targetId: String(fixture.sessionId),
          result: "success"
        },
        {
          action: "qrtokenconsumed",
          targetType: "qrtoken",
          targetId: String(fixture.tokenId),
          result: "success"
        }
      ]);
    } catch (error) {
      logQrTestError(error);
      await logQrTestState(fixture, "assertion_or_route_failure").catch(() => {
        console.error(JSON.stringify({ event: 'qr_http_db_diagnostic_failed' }));
      });
      throw error;
    } finally {
      try {
        await logQrTestState(fixture, "before_cleanup");
      } finally {
        try { await app.close(); }
        finally { await cleanupQrFixture(fixture, registrationId); }
      }
    }
  }
);

test(
  "keeps the consumed token and the device-bound claim for resumption after a QR activation error",
  async () => {
    const fixture = await createQrFixture();
    const app = Fastify();
    let registrationId: number | null = null;
    let claimedDeviceId: number | null = null;
    let hostLookupCount = 0;
    let activationCount = 0;

    try {
      await qrPairRoutes(app, {
        mikrotikClient: {
          async findHotspotHost(macAddress: string) {
            hostLookupCount += 1;

            return {
              address: clientIp,
              "mac-address": macAddress
            };
          }
        },
        async activateAccess(
          claimedRegistrationId,
          _logger,
          deviceId
        ) {
          activationCount += 1;
          registrationId = claimedRegistrationId;
          claimedDeviceId = deviceId ?? null;

          throw new Error("Simulierter WLAN-Aktivierungsfehler");
        }
      });

      const response = await app.inject({
        method: "POST",
        url: "/qr/pair",
        remoteAddress: clientIp,
        payload: {
          pairingCode,
          clientMac: requestClientMac
        }
      });

      await logQrTestState(fixture, "pending_http_response", {
        httpStatus: response.statusCode, hostLookupCount, activationCount
      });
      assert.equal(
        response.statusCode,
        502,
        `QR-Pairing antwortete mit: ${response.body}; ` +
          `Host check calls: ${hostLookupCount}; ` +
          `Aktivierungs-Aufrufe: ${activationCount}`
      );
      assert.equal(hostLookupCount, 1);
      assert.equal(activationCount, 1);
      assert.ok(registrationId);
      assert.ok(claimedDeviceId);

      assert.deepEqual(response.json(), {
        status: "activation_pending", reason: "qr_activation_pending", retryable: true,
        message: "Die WLAN-Aktivierung ist noch nicht bestätigt. Bleibe mit dem Gäste-WLAN verbunden und versuche es erneut."
      });

      const sessionResult = await fixture.client.query<SessionState>(
        `
          SELECT
            status,
            claimed_registration_id AS "claimedRegistrationId",
            claimed_device_id AS "claimedDeviceId",
            claimed_client_mac AS "claimedClientMac",
            claimed_client_ip AS "claimedClientIp"
          FROM qr_pairing_sessions
          WHERE id = $1
        `,
        [fixture.sessionId]
      );

      assert.deepEqual(sessionResult.rows, [
        {
          status: "claimed",
          claimedRegistrationId: registrationId,
          claimedDeviceId,
          claimedClientMac: clientMac,
          claimedClientIp: clientIp
        }
      ]);

      const tokenResult = await fixture.client.query<TokenState>(
        `
          SELECT
            status,
            consumed_registration_id AS "consumedRegistrationId",
            consumed_device_id AS "consumedDeviceId",
            replacement_token_id AS "replacementTokenId"
          FROM qr_access_tokens
          WHERE id = $1
        `,
        [fixture.tokenId]
      );

      const token = tokenResult.rows[0];

      assert.ok(token);
      assert.equal(token.status, "consumed");
      assert.equal(token.consumedRegistrationId, registrationId);
      assert.equal(token.consumedDeviceId, claimedDeviceId);
      assert.equal(token.replacementTokenId, null);

      const replacementResult = await fixture.client.query<{
        id: number;
        accessType: string;
        accessDurationHours: number;
        status: string;
      }>(
        `
          SELECT
            id,
            access_type AS "accessType",
            access_duration_hours AS "accessDurationHours",
            status
          FROM qr_access_tokens
          WHERE id = $1
        `,
        [token.replacementTokenId]
      );

      assert.deepEqual(replacementResult.rows, []);

      const auditResult = await fixture.client.query<{
        action: string;
        targetType: string;
        targetId: string | null;
        result: string;
      }>(
        `
          SELECT
            action,
            target_type AS "targetType",
            target_id AS "targetId",
            result
          FROM admin_audit_log
          WHERE
            (
              target_type = 'qrpairingsession'
              AND target_id = $1
            )
            OR (
              target_type = 'qrtoken'
              AND target_id = $2
            )
          ORDER BY action
        `,
        [
          String(fixture.sessionId),
          String(fixture.tokenId)
        ]
      );

      assert.deepEqual(auditResult.rows, [
        {
          action: "qrpairingsessionclaimed",
          targetType: "qrpairingsession",
          targetId: String(fixture.sessionId),
          result: "success"
        },
        {
          action: "qrtokenconsumed",
          targetType: "qrtoken",
          targetId: String(fixture.tokenId),
          result: "success"
        }
      ]);
    } catch (error) {
      logQrTestError(error);
      await logQrTestState(fixture, "assertion_or_route_failure").catch(() => {
        console.error(JSON.stringify({ event: 'qr_http_db_diagnostic_failed' }));
      });
      throw error;
    } finally {
      try {
        await logQrTestState(fixture, "before_cleanup");
      } finally {
        try { await app.close(); }
        finally { await cleanupQrFixture(fixture, registrationId); }
      }
    }
  }
);

test(
  "QR activation error with an operation parked for manual review answers without a retry",
  async () => {
    const fixture = await createQrFixture();
    const app = Fastify();
    let registrationId: number | null = null;

    try {
      await qrPairRoutes(app, {
        mikrotikClient: {
          async findHotspotHost(macAddress: string) {
            return { address: clientIp, "mac-address": macAddress };
          }
        },
        async activateAccess(claimedRegistrationId, _logger, deviceId) {
          registrationId = claimedRegistrationId;
          // The activation worker parks an uncertain operation for manual review before it fails.
          const operationId = "abcdef12-0000-4000-8000-" + String(Date.now()).padStart(12, "0").slice(-12);
          await fixture.client.query(
            `INSERT INTO public.guest_activation_operations(id,registration_id,device_id,mikrotik_username,
               password_ciphertext,password_iv,password_tag,profile,starts_at,ends_at,status)
             VALUES($1,$2,$3,$4,'AAAA','AAAAAAAAAAAAAAAA','AAAAAAAAAAAAAAAAAAAAAA==','default',
               clock_timestamp(),clock_timestamp()+interval '1 hour','needs_review')`,
            [operationId, claimedRegistrationId, deviceId, `guest-${claimedRegistrationId}-${deviceId}-abcdef12`]
          );
          throw new Error("Simulated activation failure");
        }
      });

      const response = await app.inject({
        method: "POST",
        url: "/qr/pair",
        remoteAddress: clientIp,
        payload: { pairingCode, clientMac: requestClientMac }
      });

      assert.equal(response.statusCode, 502, response.body);
      const body = response.json();
      assert.equal(body.status, "activation_pending");
      assert.equal(body.reason, "qr_activation_review");
      assert.equal(body.retryable, false);
      assert.match(body.message, /Gastgeber|host/);
    } finally {
      try { await app.close(); }
      finally { await cleanupQrFixture(fixture, registrationId); }
    }
  }
);
