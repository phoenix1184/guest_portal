import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import pg from "pg";

import {
  readPostgresPasswordFromFile
} from "../../../prod/src/lib/prod-src-lib-postgres-password.js";
import {
  assertTestDatabase
} from "../lib/inte-src-lib-test-db-guard.js";
import {
  readTestDatabaseContract
} from "../../../prod/src/lib/prod-src-lib-app-mode.js";
import {
  claimQrPairing
} from "../../../prod/src/lib/prod-src-lib-qr-pairing-claim.js";
import {
  QrPairingUnavailableError
} from "../../../prod/src/lib/prod-src-lib-qr-pairing-errors.js";
import {
  createPairingCode as generatePairingCode,
  hashPairingCode
} from "../../../prod/src/lib/prod-src-lib-qr-access.js";

const { Client } = pg;

type TestFixture = {
  client: pg.Client;
  email: string;
  registrationId: number;
  testId: string;
};

type Device = {
  id: number;
  registration_id: number;
  client_mac: string;
  status: string;
  request_type: string;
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

async function expectUniqueViolation(
  operation: () => Promise<unknown>
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505"
    );
  });
}

async function expectDatabaseError(
  operation: () => Promise<unknown>,
  expectedCode: string
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === expectedCode
    );
  });
}

function createQrTokenHash(testId: string, suffix: string): string {
  return `qr-token-${suffix}-${testId}`;
}

function createPairingCodeHash(
  testId: string,
  suffix: string
): string {
  return `qr-pairing-${suffix}-${testId}`;
}

function createPairingCode(): string {
  return generatePairingCode(4);
}

async function expectTransactionalDatabaseError(
  client: pg.Client,
  operation: () => Promise<unknown>,
  expectedCode: string
): Promise<void> {
  const savepointName =
    `qr_expected_error_${randomUUID().replace(/-/g, "")}`;

  await client.query(`SAVEPOINT ${savepointName}`);

  try {
    await expectDatabaseError(operation, expectedCode);
  } finally {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    await client.query(`RELEASE SAVEPOINT ${savepointName}`);
  }
}

async function expectTransactionalUniqueViolation(
  client: pg.Client,
  operation: () => Promise<unknown>
): Promise<void> {
  const savepointName =
    `qr_expected_unique_${randomUUID().replace(/-/g, "")}`;

  await client.query(`SAVEPOINT ${savepointName}`);

  try {
    await expectUniqueViolation(operation);
  } finally {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    await client.query(`RELEASE SAVEPOINT ${savepointName}`);
  }
}

async function createTestFixture(): Promise<TestFixture> {
  const client = createClient();
  const testId = randomUUID();
  const email = `itest_${testId}@guest-portal.invalid`;

  await client.connect();

  try {
    const result = await client.query<{
      id: number;
    }>(
      `
        INSERT INTO registrations (
          email,
          registration_method,
          locale,
          status,
          is_holiday_guest,
          access_duration_hours
        )
        VALUES ($1, 'email', 'de-CH', 'pending', false, 24)
        RETURNING id
      `,
      [email]
    );

    const registration = result.rows[0];

    assert.ok(registration);

    return {
      client,
      email,
      registrationId: registration.id,
      testId
    };
  } catch (error) {
    await client.end();
    throw error;
  }
}

async function cleanupTestFixture(
  fixture: TestFixture
): Promise<void> {
  try {
    await fixture.client.query(
      `
        DELETE FROM email_otps
        WHERE registration_id = $1
      `,
      [fixture.registrationId]
    );

    await fixture.client.query(
      `
        DELETE FROM hotspot_logins
        WHERE registration_id = $1
      `,
      [fixture.registrationId]
    );

    await fixture.client.query(
      `
        DELETE FROM registration_devices
        WHERE registration_id = $1
      `,
      [fixture.registrationId]
    );

    await fixture.client.query(
      `
        DELETE FROM registrations
        WHERE id = $1
          AND email = $2
      `,
      [fixture.registrationId, fixture.email]
    );
  } finally {
    await fixture.client.end();
  }
}

async function withTestFixture(
  operation: (fixture: TestFixture) => Promise<void>
): Promise<void> {
  const fixture = await createTestFixture();

  try {
    await operation(fixture);
  } finally {
    await cleanupTestFixture(fixture);
  }
}

async function createDevice(
  fixture: TestFixture,
  options: {
    clientMac: string;
    status: "pending" | "verified" | "active";
    requestType: "initial" | "additional";
    lastIp: string;
  }
): Promise<Device> {
  const result = await fixture.client.query<Device>(
    `
      INSERT INTO registration_devices (
        registration_id,
        client_mac,
        status,
        request_type,
        last_ip
      )
      VALUES ($1, $2, $3, $4, $5)
      RETURNING
        id,
        registration_id,
        client_mac,
        status,
        request_type
    `,
    [
      fixture.registrationId,
      options.clientMac,
      options.status,
      options.requestType,
      options.lastIp
    ]
  );

  const device = result.rows[0];

  assert.ok(device);

  return device;
}

async function createHotspotLogin(
  fixture: TestFixture,
  deviceId: number,
  suffix: string
): Promise<{
  id: number;
  registration_id: number;
  device_id: number | null;
  mikrotik_username: string;
  active: boolean;
}> {
  const startsAt = new Date();
  const endsAt = new Date(
    startsAt.getTime() + 24 * 60 * 60 * 1000
  );

  const result = await fixture.client.query<{
    id: number;
    registration_id: number;
    device_id: number | null;
    mikrotik_username: string;
    active: boolean;
  }>(
    `
      INSERT INTO hotspot_logins (
        registration_id,
        device_id,
        mikrotik_username,
        mikrotik_user_id,
        password_ciphertext,
        password_iv,
        password_tag,
        profile,
        login_method,
        active,
        starts_at,
        ends_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        'ciphertext',
        'iv',
        'tag',
        'hs-profile-gast',
        'email_otp',
        true,
        $5,
        $6
      )
      RETURNING
        id,
        registration_id,
        device_id,
        mikrotik_username,
        active
    `,
    [
      fixture.registrationId,
      deviceId,
      `itest-user-${suffix}-${fixture.testId}`,
      `*itest-${suffix}-${fixture.testId}`,
      startsAt,
      endsAt
    ]
  );

  const login = result.rows[0];

  assert.ok(login);

  return login;
}

async function cleanupQrClaimTestData(
  client: pg.Client,
  values: {
    pairingCodeHash: string;
    tokenHash: string;
    registrationId: number | null;
  }
): Promise<void> {
  await client.query(
    `
      DELETE FROM admin_audit_log
      WHERE target_type = 'qrpairingsession'
        AND target_id IN (
          SELECT id::text
          FROM qr_pairing_sessions
          WHERE pairing_code_hash = $1
        )
    `,
    [values.pairingCodeHash]
  );

  await client.query(
    `
      DELETE FROM qr_pairing_sessions
      WHERE pairing_code_hash = $1
    `,
    [values.pairingCodeHash]
  );

  if (values.registrationId !== null) {
    await client.query(
      `
        DELETE FROM email_otps
        WHERE registration_id = $1
      `,
      [values.registrationId]
    );

    await client.query(
      `
        DELETE FROM hotspot_logins
        WHERE registration_id = $1
      `,
      [values.registrationId]
    );

  }

  await client.query(
    `
      WITH removed_token_audits AS (
        DELETE FROM admin_audit_log WHERE target_type = 'qrtoken'
          AND target_id IN (
            SELECT id::text FROM qr_access_tokens WHERE token_hash = $1)
      )
      DELETE FROM qr_access_tokens
      WHERE token_hash = $1
    `,
    [values.tokenHash]
  );

  if (values.registrationId !== null) {
    await client.query(
      `
        DELETE FROM registration_devices
        WHERE registration_id = $1
      `,
      [values.registrationId]
    );

    await client.query(
      `
        DELETE FROM registrations
        WHERE id = $1
          AND registration_method = 'qr'
      `,
      [values.registrationId]
    );
  }
}

test(
  "verbindet sich ausschliesslich mit der konfigurierten Testdatenbank",
  async () => {
    const client = createClient();
    const expectedDatabase = readTestDatabaseContract().database;

    await client.connect();

    try {
      const result = await client.query<{
        current_database: string;
      }>("SELECT current_database()");

      assert.equal(
        result.rows[0]?.current_database,
        expectedDatabase
      );
    } finally {
      await client.end();
    }
  }
);

test(
  "erstellt, liest und entfernt eine isolierte Testregistrierung",
  async () => {
    await withTestFixture(async (fixture) => {
      const result = await fixture.client.query<{
        id: number;
        email: string;
        registration_method: string;
        locale: string;
        status: string;
        is_holiday_guest: boolean;
        access_duration_hours: number;
      }>(
        `
          SELECT
            id,
            email,
            registration_method,
            locale,
            status,
            is_holiday_guest,
            access_duration_hours
          FROM registrations
          WHERE id = $1
            AND email = $2
        `,
        [fixture.registrationId, fixture.email]
      );

      assert.deepEqual(result.rows, [
        {
          id: fixture.registrationId,
          email: fixture.email,
          registration_method: "email",
          locale: "de-CH",
          status: "pending",
          is_holiday_guest: false,
          access_duration_hours: 24
        }
      ]);
    });
  }
);

test(
  "erstellt Geräte und erzwingt Eindeutigkeit pro Registrierung und MAC",
  async () => {
    await withTestFixture(async (fixture) => {
      const firstDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:01",
        status: "pending",
        requestType: "initial",
        lastIp: "192.0.2.10"
      });

      assert.equal(
        firstDevice.registration_id,
        fixture.registrationId
      );
      assert.equal(firstDevice.client_mac, "02:00:00:00:00:01");
      assert.equal(firstDevice.status, "pending");
      assert.equal(firstDevice.request_type, "initial");

      await expectUniqueViolation(async () => {
        await createDevice(fixture, {
          clientMac: "02:00:00:00:00:01",
          status: "pending",
          requestType: "initial",
          lastIp: "192.0.2.11"
        });
      });

      const secondDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:02",
        status: "verified",
        requestType: "additional",
        lastIp: "192.0.2.12"
      });

      assert.equal(
        secondDevice.registration_id,
        fixture.registrationId
      );
      assert.equal(secondDevice.client_mac, "02:00:00:00:00:02");
      assert.equal(secondDevice.status, "verified");
      assert.equal(secondDevice.request_type, "additional");
    });
  }
);

test(
  "speichert OTPs für Erstregistrierung und Zusatzgerät",
  async () => {
    await withTestFixture(async (fixture) => {
      const firstDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:03",
        status: "pending",
        requestType: "initial",
        lastIp: "192.0.2.13"
      });

      const secondDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:04",
        status: "pending",
        requestType: "additional",
        lastIp: "192.0.2.14"
      });

      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

      const result = await fixture.client.query<{
        device_id: number | null;
        purpose: string;
        consumed: boolean;
      }>(
        `
          INSERT INTO email_otps (
            registration_id,
            device_id,
            email,
            code,
            verify_token_hash,
            purpose,
            consumed,
            expires_at
          )
          VALUES
            (
              $1,
              $2,
              $3,
              '111111',
              $4,
              'initial_registration',
              false,
              $5
            ),
            (
              $1,
              $6,
              $3,
              '222222',
              $7,
              'additional_device',
              false,
              $5
            )
          RETURNING device_id, purpose, consumed
        `,
        [
          fixture.registrationId,
          firstDevice.id,
          fixture.email,
          `token-initial-${fixture.testId}`,
          expiresAt,
          secondDevice.id,
          `token-additional-${fixture.testId}`
        ]
      );

      assert.deepEqual(result.rows, [
        {
          device_id: firstDevice.id,
          purpose: "initial_registration",
          consumed: false
        },
        {
          device_id: secondDevice.id,
          purpose: "additional_device",
          consumed: false
        }
      ]);
    });
  }
);

test(
  "markiert OTPs als verbraucht und speichert abgelaufene OTPs",
  async () => {
    await withTestFixture(async (fixture) => {
      const device = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:05",
        status: "pending",
        requestType: "initial",
        lastIp: "192.0.2.15"
      });

      const validExpiresAt = new Date(
        Date.now() + 60 * 60 * 1000
      );
      const expiredExpiresAt = new Date(Date.now() - 60 * 1000);

      const validOtpInsert = await fixture.client.query<{
        id: number;
      }>(
        `
          INSERT INTO email_otps (
            registration_id,
            device_id,
            email,
            code,
            verify_token_hash,
            purpose,
            consumed,
            expires_at
          )
          VALUES (
            $1,
            $2,
            $3,
            '333333',
            $4,
            'initial_registration',
            false,
            $5
          )
          RETURNING id
        `,
        [
          fixture.registrationId,
          device.id,
          fixture.email,
          `token-consumed-${fixture.testId}`,
          validExpiresAt
        ]
      );

      const validOtp = validOtpInsert.rows[0];

      assert.ok(validOtp);

      const consumedResult = await fixture.client.query<{
        consumed: boolean;
        consumed_at: Date | null;
      }>(
        `
          UPDATE email_otps
          SET
            consumed = true,
            consumed_at = NOW()
          WHERE id = $1
          RETURNING consumed, consumed_at
        `,
        [validOtp.id]
      );

      const consumedOtp = consumedResult.rows[0];

      assert.ok(consumedOtp);
      assert.equal(consumedOtp.consumed, true);
      assert.ok(consumedOtp.consumed_at instanceof Date);

      const expiredResult = await fixture.client.query<{
        expires_at: Date;
        consumed: boolean;
      }>(
        `
          INSERT INTO email_otps (
            registration_id,
            device_id,
            email,
            code,
            verify_token_hash,
            purpose,
            consumed,
            expires_at
          )
          VALUES (
            $1,
            $2,
            $3,
            '444444',
            $4,
            'initial_registration',
            false,
            $5
          )
          RETURNING expires_at, consumed
        `,
        [
          fixture.registrationId,
          device.id,
          fixture.email,
          `token-expired-${fixture.testId}`,
          expiredExpiresAt
        ]
      );

      const expiredOtp = expiredResult.rows[0];

      assert.ok(expiredOtp);
      assert.equal(expiredOtp.consumed, false);
      assert.ok(expiredOtp.expires_at.getTime() < Date.now());
    });
  }
);

test(
  "erlaubt einen Hotspot-Login pro Gerät und mehrere Geräte pro Registrierung",
  async () => {
    await withTestFixture(async (fixture) => {
      const firstDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:06",
        status: "active",
        requestType: "initial",
        lastIp: "192.0.2.16"
      });

      const secondDevice = await createDevice(fixture, {
        clientMac: "02:00:00:00:00:07",
        status: "active",
        requestType: "additional",
        lastIp: "192.0.2.17"
      });

      const firstLogin = await createHotspotLogin(
        fixture,
        firstDevice.id,
        "one"
      );

      assert.equal(
        firstLogin.registration_id,
        fixture.registrationId
      );
      assert.equal(firstLogin.device_id, firstDevice.id);
      assert.equal(firstLogin.active, true);

      await expectUniqueViolation(async () => {
        await createHotspotLogin(
          fixture,
          firstDevice.id,
          "one-duplicate"
        );
      });

      const secondLogin = await createHotspotLogin(
        fixture,
        secondDevice.id,
        "two"
      );

      assert.equal(
        secondLogin.registration_id,
        fixture.registrationId
      );
      assert.equal(secondLogin.device_id, secondDevice.id);
      assert.equal(secondLogin.active, true);

      const result = await fixture.client.query<{
        device_count: string;
        login_count: string;
      }>(
        `
          SELECT
            (
              SELECT COUNT(*)::text
              FROM registration_devices
              WHERE registration_id = $1
            ) AS device_count,
            (
              SELECT COUNT(*)::text
              FROM hotspot_logins
              WHERE registration_id = $1
            ) AS login_count
        `,
        [fixture.registrationId]
      );

      assert.deepEqual(result.rows, [
        {
          device_count: "2",
          login_count: "2"
        }
      ]);
    });
  }
);

test(
  "claimt ein QR-Pairing atomar, erlaubt berechtigte Wiederaufnahme und weist fremde Geräte ab",
  async () => {
    const client = createClient();
    const testId = randomUUID();
    const pairingCode = createPairingCode();
    const pairingCodeHash = hashPairingCode(pairingCode);
    const tokenHash = createQrTokenHash(testId, "claim");
    const clientMac = "AABBCCDDEEFF";
    const clientIp = "192.168.10.150";
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);

    let registrationId: number | null = null;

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
          `QR Claim Test ${testId}`,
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

      const claim = await claimQrPairing({
        pairingCode,
        clientMac,
        clientIp,
        requestId: `qr-claim-${testId}`,
        now
      });

      registrationId = claim.registrationId;
      assert.equal(claim.claimDisposition, "created");

      assert.deepEqual(
        {
          qrAccessTokenId: claim.qrAccessTokenId,
          pairingSessionId: claim.pairingSessionId,
          accessType: claim.accessType,
          accessDurationHours: claim.accessDurationHours
        },
        {
          qrAccessTokenId: token.id,
          pairingSessionId: session.id,
          accessType: "day",
          accessDurationHours: 24
        }
      );

      const persistedClaim = await client.query<{
        session_status: string;
        claimed_registration_id: number | null;
        claimed_device_id: number | null;
        claimed_client_mac: string | null;
        claimed_client_ip: string | null;
        registration_method: string;
        registration_status: string;
        registration_email: string | null;
        registration_phone: string | null;
        registration_full_name: string | null;
        device_status: string;
        device_request_type: string;
        device_client_mac: string;
        device_last_ip: string | null;
      }>(
        `
          SELECT
            session.status AS session_status,
            session.claimed_registration_id,
            session.claimed_device_id,
            session.claimed_client_mac,
            session.claimed_client_ip,
            registration.registration_method,
            registration.status AS registration_status,
            registration.email AS registration_email,
            registration.phone AS registration_phone,
            registration.full_name AS registration_full_name,
            device.status AS device_status,
            device.request_type AS device_request_type,
            device.client_mac AS device_client_mac,
            device.last_ip AS device_last_ip
          FROM qr_pairing_sessions AS session
          INNER JOIN registrations AS registration
            ON registration.id = session.claimed_registration_id
          INNER JOIN registration_devices AS device
            ON device.id = session.claimed_device_id
          WHERE session.id = $1
        `,
        [session.id]
      );

      assert.deepEqual(persistedClaim.rows, [
        {
          session_status: "claimed",
          claimed_registration_id: claim.registrationId,
          claimed_device_id: claim.deviceId,
          claimed_client_mac: clientMac,
          claimed_client_ip: clientIp,
          registration_method: "qr",
          registration_status: "verified",
          registration_email: null,
          registration_phone: null,
          registration_full_name: null,
          device_status: "verified",
          device_request_type: "initial",
          device_client_mac: clientMac,
          device_last_ip: clientIp
        }
      ]);

      const auditResult = await client.query<{
        action: string;
        target_type: string;
        target_id: string | null;
        result: string;
        request_id: string | null;
        metadata_json: {
          qrAccessTokenId: number;
          qrPairingSessionId: number;
          registrationId: number;
          deviceId: number;
          accessType: string;
          accessDurationHours: number;
        };
      }>(
        `
          SELECT
            action,
            target_type,
            target_id,
            result,
            request_id,
            metadata_json
          FROM admin_audit_log
          WHERE action = 'qrpairingsessionclaimed'
            AND target_id = $1
          ORDER BY id DESC
          LIMIT 1
        `,
        [String(session.id)]
      );

      assert.deepEqual(auditResult.rows, [
        {
          action: "qrpairingsessionclaimed",
          target_type: "qrpairingsession",
          target_id: String(session.id),
          result: "success",
          request_id: `qr-claim-${testId}`,
          metadata_json: {
            qrAccessTokenId: token.id,
            qrPairingSessionId: session.id,
            registrationId: claim.registrationId,
            deviceId: claim.deviceId,
            accessType: "day",
            accessDurationHours: 24
          }
        }
      ]);

      const resumed = await claimQrPairing({
        pairingCode,
        clientMac,
        clientIp,
        requestId: `qr-claim-repeat-${testId}`,
        now
      });
      assert.deepEqual(resumed, { ...claim, claimDisposition: "reused" });

      await assert.rejects(
        claimQrPairing({
          pairingCode,
          clientMac: "AABBCCDDEE00",
          clientIp,
          now
        }),
        QrPairingUnavailableError
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);

      try {
        await cleanupQrClaimTestData(client, {
          pairingCodeHash,
          tokenHash,
          registrationId
        });
      } finally {
        await client.end();
      }
    }
  }
);

test(
  "prüft QR-Token-, Pairing- und Audit-Constraints isoliert",
  async () => {
    const client = createClient();
    const testId = randomUUID();

    await client.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        ["guest-portal-qr-db-contract"]
      );

      const qrRegistrationResult = await client.query<{
        id: number;
        email: string | null;
        registration_method: string;
        full_name: string | null;
        phone: string | null;
      }>(
        `
          INSERT INTO registrations (
            email,
            phone,
            full_name,
            registration_method,
            locale,
            status,
            is_holiday_guest,
            access_duration_hours,
            verified_at
          )
          VALUES (
            NULL,
            NULL,
            NULL,
            'qr',
            'de-CH',
            'verified',
            false,
            24,
            NOW()
          )
          RETURNING id, email, registration_method, full_name, phone
        `
      );

      const qrRegistration = qrRegistrationResult.rows[0];

      assert.deepEqual(qrRegistration, {
        id: qrRegistration?.id,
        email: null,
        registration_method: "qr",
        full_name: null,
        phone: null
      });

      assert.ok(qrRegistration);

      const qrDeviceResult = await client.query<{
        id: number;
      }>(
        `
          INSERT INTO registration_devices (
            registration_id,
            client_mac,
            status,
            request_type,
            verified_at,
            last_ip
          )
          VALUES (
            $1,
            '02:00:00:00:00:99',
            'verified',
            'initial',
            NOW(),
            '192.0.2.99'
          )
          RETURNING id
        `,
        [qrRegistration.id]
      );

      const qrDevice = qrDeviceResult.rows[0];

      assert.ok(qrDevice);

      const now = new Date();
      const tokenExpiresAt = new Date(
        now.getTime() + 15 * 60 * 1000
      );
      const reservationExpiresAt = new Date(
        now.getTime() + 2 * 60 * 1000
      );

      const dayTokenResult = await client.query<{
        id: number;
      }>(
        `
          INSERT INTO qr_access_tokens (
            token_hash,
            access_type,
            access_duration_hours,
            status,
            display_label,
            expires_at
          )
          VALUES ($1, 'day', 24, 'expired', $2, $3)
          RETURNING id
        `,
        [
          createQrTokenHash(testId, "day"),
          `QR Tagesgast Test ${testId}`,
          tokenExpiresAt
        ]
      );

      const holidayTokenResult = await client.query<{
        id: number;
      }>(
        `
          INSERT INTO qr_access_tokens (
            token_hash,
            access_type,
            access_duration_hours,
            status,
            display_label,
            expires_at
          )
          VALUES ($1, 'holiday', 720, 'expired', $2, $3)
          RETURNING id
        `,
        [
          createQrTokenHash(testId, "holiday"),
          `QR Feriengast Test ${testId}`,
          tokenExpiresAt
        ]
      );

      const dayToken = dayTokenResult.rows[0];
      const holidayToken = holidayTokenResult.rows[0];

      assert.ok(dayToken);
      assert.ok(holidayToken);

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              INSERT INTO qr_access_tokens (
                token_hash,
                access_type,
                access_duration_hours,
                status,
                display_label,
                expires_at
              )
              VALUES ($1, 'day', 720, 'expired', $2, $3)
            `,
            [
              createQrTokenHash(testId, "wrong-duration"),
              `QR Falsche Laufzeit ${testId}`,
              tokenExpiresAt
            ]
          );
        },
        "23514"
      );

      await client.query(
        `
          UPDATE qr_access_tokens
          SET status = 'available'
          WHERE id = $1
        `,
        [dayToken.id]
      );

      await expectTransactionalUniqueViolation(
        client,
        async () => {
          await client.query(
            `
              INSERT INTO qr_access_tokens (
                token_hash,
                access_type,
                access_duration_hours,
                status,
                display_label,
                expires_at
              )
              VALUES ($1, 'day', 24, 'available', $2, $3)
            `,
            [
              createQrTokenHash(testId, "second-available-day"),
              `QR Doppelter Tagesgast ${testId}`,
              tokenExpiresAt
            ]
          );
        }
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              INSERT INTO qr_access_tokens (
                token_hash,
                access_type,
                access_duration_hours,
                status,
                display_label,
                expires_at
              )
              VALUES ($1, 'holiday', 720, 'reserved', $2, $3)
            `,
            [
              createQrTokenHash(
                testId,
                "reserved-without-window"
              ),
              `QR Reservierung ohne Zeit ${testId}`,
              tokenExpiresAt
            ]
          );
        },
        "23514"
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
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
              VALUES ($1, 'holiday', 720, 'reserved', $2, $3, $4, $5)
            `,
            [
              createQrTokenHash(
                testId,
                "invalid-reservation-window"
              ),
              `QR Ungültiges Reservierungsfenster ${testId}`,
              tokenExpiresAt,
              reservationExpiresAt,
              now
            ]
          );
        },
        "23514"
      );

      await client.query(
        `
          UPDATE qr_access_tokens
          SET
            status = 'reserved',
            reserved_at = $2,
            reservation_expires_at = $3
          WHERE id = $1
        `,
        [
          holidayToken.id,
          now,
          reservationExpiresAt
        ]
      );

      const pairingSessionResult = await client.query<{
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
          holidayToken.id,
          createPairingCodeHash(testId, "first"),
          reservationExpiresAt
        ]
      );

      const pairingSession = pairingSessionResult.rows[0];

      assert.ok(pairingSession);

      await expectTransactionalUniqueViolation(
        client,
        async () => {
          await client.query(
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
            `,
            [
              holidayToken.id,
              createPairingCodeHash(testId, "second"),
              reservationExpiresAt
            ]
          );
        }
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              UPDATE qr_pairing_sessions
              SET attempt_count = max_attempts + 1
              WHERE id = $1
            `,
            [pairingSession.id]
          );
        },
        "23514"
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              UPDATE qr_pairing_sessions
              SET
                status = 'claimed',
                claimed_at = NOW()
              WHERE id = $1
            `,
            [pairingSession.id]
          );
        },
        "23514"
      );

      await client.query(
        `
          UPDATE qr_pairing_sessions
          SET
            status = 'claimed',
            claimed_at = NOW(),
            claimed_registration_id = $2,
            claimed_device_id = $3,
            claimed_client_mac = '02:00:00:00:00:99',
            claimed_client_ip = '192.0.2.99'
          WHERE id = $1
        `,
        [
          pairingSession.id,
          qrRegistration.id,
          qrDevice.id
        ]
      );

      await client.query(
        `
          UPDATE qr_access_tokens
          SET
            status = 'consumed',
            consumed_at = NOW(),
            consumed_registration_id = $2,
            consumed_device_id = $3
          WHERE id = $1
        `,
        [
          holidayToken.id,
          qrRegistration.id,
          qrDevice.id
        ]
      );

      const consumedTokenResult = await client.query<{
        status: string;
        consumed_registration_id: number | null;
        consumed_device_id: number | null;
      }>(
        `
          SELECT
            status,
            consumed_registration_id,
            consumed_device_id
          FROM qr_access_tokens
          WHERE id = $1
        `,
        [holidayToken.id]
      );

      assert.deepEqual(consumedTokenResult.rows, [
        {
          status: "consumed",
          consumed_registration_id: qrRegistration.id,
          consumed_device_id: qrDevice.id
        }
      ]);

      await client.query(
        `
          INSERT INTO admin_audit_log (
            actor_type,
            action,
            target_type,
            target_id,
            result,
            request_id,
            metadata_json
          )
          VALUES (
            'system',
            'qr_pairing_session_claimed',
            'qr_pairing_session',
            $1,
            'success',
            $2,
            '{}'::jsonb
          )
        `,
        [
          String(pairingSession.id),
          testId
        ]
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              INSERT INTO admin_audit_log (
                actor_type,
                action,
                target_type,
                result
              )
              VALUES (
                'invalid_actor',
                'qr_test',
                'qr_access_token',
                'success'
              )
            `
          );
        },
        "23514"
      );

      await expectTransactionalDatabaseError(
        client,
        async () => {
          await client.query(
            `
              INSERT INTO admin_audit_log (
                actor_type,
                action,
                target_type,
                result
              )
              VALUES (
                'system',
                'qr_test',
                'qr_access_token',
                'invalid_result'
              )
            `
          );
        },
        "23514"
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  }
);
