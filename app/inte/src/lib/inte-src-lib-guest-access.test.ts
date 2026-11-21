import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const unitTestEnvironment: NodeJS.ProcessEnv = {
  APP_ENV: "test",
  APP_TRUST_PROXY: "false",
  APP_TRUSTED_PROXY_CIDRS: "",
  VERIFIED_ACTIVATION_TTL_MINUTES: "60",
  SMS_ENABLED: "false",
  POSTGRES_HOST: process.env.POSTGRES_HOST ?? "postgres",
  POSTGRES_PORT: "5432",
  POSTGRES_DB: "guest_portal_test",
  POSTGRES_USER: "guest_portal_test_runner",

  PUBLIC_BASE_URL: "https://gast.example.test",
  VERIFY_PUBLIC_BASE_URL: "https://verify.example.test",
  GUEST_WIFI_SSID: process.env.GUEST_WIFI_SSID,

  SMTP_HOST: "smtp.example.test",
  SMTP_USER: "smtp-user",
  SMTP_PASS: "not-used-by-unit-tests",
  SMTP_FROM: "guest@example.test",

  MIKROTIK_BASE_URL: "http://mikrotik.example.test/rest",
  MIKROTIK_USERNAME: "guestportal-api",
  MIKROTIK_PASSWORD: "not-used-by-unit-tests",

  HOTSPOT_CREDENTIAL_ENCRYPTION_KEY:
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",

  PORT: "3000",
  DEFAULT_LOCALE: "de-CH",
  LOG_LEVEL: "error",
  MAX_DEVICES_PER_ACCESS: "0",
  QR_TOKEN_TTL_MINUTES: "15",
  QR_PAIRING_TTL_MINUTES: "2",
  QR_PAIRING_MAX_ATTEMPTS: "5",
  QR_OTP_LENGTH: "6",
  GUEST_NETWORK_CIDR: "192.168.10.0/24",
  MIKROTIK_HOTSPOT_PROFILE: "default",
  MIKROTIK_VERIFY_TLS: "false",
  GOTIFY_URL: "",
  GOTIFY_TOKEN: "",
  EMAIL_OTP_LENGTH: "6",
  OTP_TTL_MINUTES: "10"
};

if (
  !unitTestEnvironment.GUEST_WIFI_SSID ||
  !unitTestEnvironment.GUEST_WIFI_SSID.trim()
) {
  throw new Error(
    "GUEST_WIFI_SSID must be provided by the test launcher."
  );
}

Object.assign(process.env, unitTestEnvironment);

const guestAccess = await import("../../../prod/src/lib/prod-src-lib-guest-access.js");
const configModule = await import("../../../prod/src/prod-src-config.js");

function importConfigWithEnvironment(
  overrides: NodeJS.ProcessEnv,
  appEnv = "debug"
): {
  stdout: string;
  stderr: string;
} {
  const stdout = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "import('./dist/prod/src/prod-src-config.js').then(({ config }) => console.log(JSON.stringify({ access: config.access, qr: config.qr, otp: config.otp, trustedProxyCidrs: config.trustedProxyCidrs })));"
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...unitTestEnvironment,
        APP_ENV: appEnv,
        POSTGRES_PASSWORD: "not-used-by-config-parser-tests",
        ...overrides
      },
      encoding: "utf8",
      stdio: "pipe"
    }
  );

  return {
    stdout: stdout.trim(),
    stderr: ""
  };
}

function importConfigExpectingFailure(
  overrides: NodeJS.ProcessEnv,
  appEnv = "debug"
): {
  stdout: string;
  stderr: string;
} {
  try {
    importConfigWithEnvironment(overrides, appEnv);
  } catch (error) {
    const childError = error as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };

    return {
      stdout: String(childError.stdout ?? ""),
      stderr: String(childError.stderr ?? "")
    };
  }

  throw new Error("Der Konfigurationsimport hätte fehlschlagen müssen.");
}

test("normalisiert gültige MAC-Adressen in Grossbuchstaben", () => {
  assert.equal(
    guestAccess.normalizeMac("aa:bb:cc:dd:ee:ff"),
    "AA:BB:CC:DD:EE:FF"
  );

  assert.equal(
    guestAccess.normalizeMac(" AA:BB:CC:DD:EE:FF "),
    "AA:BB:CC:DD:EE:FF"
  );

  assert.equal(
    guestAccess.normalizeMac("0a:1b:2c:3d:4e:5f"),
    "0A:1B:2C:3D:4E:5F"
  );
});

test("lehnt MAC-Adressen mit falschem Trennzeichen ab", () => {
  assert.equal(
    guestAccess.normalizeMac("aa-bb-cc-dd-ee-ff"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("aabb.ccdd.eeff"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("aabbccddeeff"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("aa bb cc dd ee ff"),
    null
  );
});

test("lehnt MAC-Adressen mit falscher Länge ab", () => {
  assert.equal(
    guestAccess.normalizeMac("AA:BB:CC:DD:EE"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("AA:BB:CC:DD:EE:FF:00"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("A:BB:CC:DD:EE:FF"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("AAA:BB:CC:DD:EE:FF"),
    null
  );
});

test("lehnt MAC-Adressen mit ungültigen Zeichen oder leeren Werten ab", () => {
  assert.equal(
    guestAccess.normalizeMac("AA:BB:CC:DD:EE:GG"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("AA:BB:CC:DD:EE:*1"),
    null
  );

  assert.equal(
    guestAccess.normalizeMac(""),
    null
  );

  assert.equal(
    guestAccess.normalizeMac("   "),
    null
  );

  assert.equal(
    guestAccess.normalizeMac(undefined),
    null
  );
});

test("normalisiert E-Mail-Adressen durch Trim und Kleinschreibung", () => {
  assert.equal(
    guestAccess.normalizeEmail(" Gast@Beispiel.CH "),
    "gast@beispiel.ch"
  );

  assert.equal(
    guestAccess.normalizeEmail("GAST@BEISPIEL.CH"),
    "gast@beispiel.ch"
  );

  assert.equal(
    guestAccess.normalizeEmail("gast+geraet@beispiel.ch"),
    "gast+geraet@beispiel.ch"
  );
});

test("lehnt leere oder fehlende E-Mail-Adressen ab", () => {
  assert.equal(
    guestAccess.normalizeEmail(""),
    null
  );

  assert.equal(
    guestAccess.normalizeEmail("   "),
    null
  );

  assert.equal(
    guestAccess.normalizeEmail(undefined),
    null
  );
});

test("liefert die bereinigte Fastify-Client-IP", () => {
  assert.equal(
    guestAccess.getClientIp({
      ip: "198.51.100.123"
    }),
    "198.51.100.123"
  );

  assert.equal(
    guestAccess.getClientIp({
      ip: " 198.51.100.123 "
    }),
    "198.51.100.123"
  );

  assert.equal(
    guestAccess.getClientIp({
      ip: "2001:db8::1234"
    }),
    "2001:db8::1234"
  );
});

test("liefert null für leere oder fehlende Client-IP", () => {
  assert.equal(
    guestAccess.getClientIp({
      ip: ""
    }),
    null
  );

  assert.equal(
    guestAccess.getClientIp({
      ip: "   "
    }),
    null
  );

  assert.equal(
    guestAccess.getClientIp({}),
    null
  );
});

test("Proxy security: false or unset does not require or use CIDRs", () => {
  for (const flag of ["false", undefined]) {
    for (const cidrs of [undefined, "", "not-a-cidr"]) {
      const result = importConfigWithEnvironment({ APP_TRUST_PROXY: flag, APP_TRUSTED_PROXY_CIDRS: cidrs });
      assert.equal(JSON.parse(result.stdout).trustedProxyCidrs, false);
    }
  }
});

test("Proxy security: true rejects missing, malformed and oversized CIDR lists", () => {
  for (const cidrs of [undefined, "", "   ", "10.0.0.0/33", "fc00::/129", "10.0.0.0/8,,fc00::/7", "localhost", "10.0.0.0/8,", Array(33).fill("10.0.0.0/8").join(",")]) {
    const result = importConfigExpectingFailure({ APP_TRUST_PROXY: "true", APP_TRUSTED_PROXY_CIDRS: cidrs });
    assert.match(result.stderr, /APP_TRUSTED_PROXY_CIDRS/);
  }
});

test("Proxy security: true accepts and trims explicit IPv4 and IPv6 CIDRs", () => {
  const result = importConfigWithEnvironment({ APP_TRUST_PROXY: "true", APP_TRUSTED_PROXY_CIDRS: " 10.0.0.0/8, 172.16.0.0/12,192.168.0.0/16, fc00::/7 " });
  assert.deepEqual(JSON.parse(result.stdout).trustedProxyCidrs, ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]);
});

test("Proxy security: invalid enable flags fail closed", () => {
  for (const flag of ["enabled", "all", "typo"]) {
    const result = importConfigExpectingFailure({ APP_TRUST_PROXY: flag, APP_TRUSTED_PROXY_CIDRS: "10.0.0.0/8" });
    assert.match(result.stderr, /APP_TRUST_PROXY/);
  }
});

test("Activation security: accepts configured boundaries and retains the 60 minute default", () => {
  for (const value of ["1", "60", "1440", undefined]) {
    const result = importConfigWithEnvironment({ VERIFIED_ACTIVATION_TTL_MINUTES: value });
    assert.equal(JSON.parse(result.stdout).access.verifiedActivationTtlMinutes, value === undefined ? 60 : Number(value));
  }
});

test("Activation security: rejects invalid or excessive activation windows", () => {
  for (const value of ["0", "-1", "1441", "1.5", "NaN", "1e2", "9007199254740992"]) {
    const result = importConfigExpectingFailure({ VERIFIED_ACTIVATION_TTL_MINUTES: value });
    assert.match(result.stderr, /VERIFIED_ACTIVATION_TTL_MINUTES/);
  }
});

function parsePrintedConfig(stdout: string): {
  access: {
    maxDevicesPerAccess: number;
  };
  qr: {
    tokenTtlMinutes: number;
    pairingTtlMinutes: number;
    pairingMaxAttempts: number;
    pairingCodeLength: number;
    guestNetworkCidr: string;
  };
} {
  return JSON.parse(stdout) as {
    access: {
      maxDevicesPerAccess: number;
    };
    qr: {
      tokenTtlMinutes: number;
      pairingTtlMinutes: number;
      pairingMaxAttempts: number;
      pairingCodeLength: number;
      guestNetworkCidr: string;
    };
  };
}

test("OTP configuration: EMAIL_OTP_LENGTH and QR_OTP_LENGTH accept 4–6 and default to 6", () => {
  for (const name of ["EMAIL_OTP_LENGTH", "QR_OTP_LENGTH"]) {
    for (const value of ["4", "5", "6", "", undefined]) {
      const result = importConfigWithEnvironment({ [name]: value });
      const printed = JSON.parse(result.stdout);
      assert.equal(name === "EMAIL_OTP_LENGTH" ? printed.otp.length : printed.qr.pairingCodeLength, value ? Number(value) : 6);
    }
  }
});

test("OTP configuration: EMAIL_OTP_LENGTH and QR_OTP_LENGTH reject invalid and out-of-range values", () => {
  for (const name of ["EMAIL_OTP_LENGTH", "QR_OTP_LENGTH"]) {
    for (const value of ["0", "3", "7", "-1", "4.5", "abc", "+6", "6e0", "9007199254740992"]) {
      const result = importConfigExpectingFailure({ [name]: value });
      assert.match(result.stderr, new RegExp(name));
    }
  }
});

test("Email OTP TTL: accepts 1–15 minutes and retains the 10 minute default", () => {
  for (const value of [undefined, "", "   ", "1", "10", "15"]) {
    const result = importConfigWithEnvironment({ OTP_TTL_MINUTES: value });
    assert.equal(JSON.parse(result.stdout).otp.ttlMinutes, value?.trim() ? Number(value) : 10);
  }
});

test("Email OTP TTL: rejects invalid and excessive values in debug and production", () => {
  for (const appEnv of ["debug", "production"]) {
    for (const value of ["0", "-1", "16", "1.5", "1e1", "+10", "NaN", "Infinity", "9007199254740992"]) {
      const result = importConfigExpectingFailure({ OTP_TTL_MINUTES: value }, appEnv);
      assert.match(result.stderr, /OTP_TTL_MINUTES/);
    }
  }
});

test("interpretiert Geräte-Limit 0 als unbegrenzt", () => {
  assert.equal(
    configModule.config.access.maxDevicesPerAccess,
    0
  );
});

test("liest positive Geräte-Limits", () => {
  const limitOne = importConfigWithEnvironment({
    MAX_DEVICES_PER_ACCESS: "1"
  });

  const limitTwo = importConfigWithEnvironment({
    MAX_DEVICES_PER_ACCESS: "2"
  });

  assert.equal(
    parsePrintedConfig(limitOne.stdout).access.maxDevicesPerAccess,
    1
  );
  assert.equal(
    parsePrintedConfig(limitTwo.stdout).access.maxDevicesPerAccess,
    2
  );
});

test("verwendet bei fehlendem Geräte-Limit den Default 0", () => {
  const defaultLimit = importConfigWithEnvironment({
    MAX_DEVICES_PER_ACCESS: ""
  });

  assert.equal(
    parsePrintedConfig(defaultLimit.stdout).access.maxDevicesPerAccess,
    0
  );
});

test("lehnt negative, dezimale und nichtnumerische Geräte-Limits ab", () => {
  for (const invalidValue of [
    "-1",
    "1.5",
    "abc",
    "+1",
    "1e2"
  ]) {
    const result = importConfigExpectingFailure({
      MAX_DEVICES_PER_ACCESS: invalidValue
    });

    assert.match(
      result.stderr,
      /MAX_DEVICES_PER_ACCESS must be a non-negative integer/
    );
  }
});

test("lehnt unsichere Integer als Geräte-Limit ab", () => {
  const result = importConfigExpectingFailure({
    MAX_DEVICES_PER_ACCESS: "9007199254740992"
  });

  assert.match(
    result.stderr,
    /MAX_DEVICES_PER_ACCESS must be a safe integer/
  );
});

test("verwendet sichere QR-Defaults", () => {
  assert.deepEqual(
    configModule.config.qr,
    {
      tokenTtlMinutes: 15,
      pairingTtlMinutes: 2,
      pairingMaxAttempts: 5,
      pairingCodeLength: 6,
      guestNetworkCidr: "192.168.10.0/24"
    }
  );
});

test("liest gültige QR-Konfigurationswerte", () => {
  const result = importConfigWithEnvironment({
    QR_TOKEN_TTL_MINUTES: "30",
    QR_PAIRING_TTL_MINUTES: "3",
    QR_PAIRING_MAX_ATTEMPTS: "7",
    QR_OTP_LENGTH: "6",
    GUEST_NETWORK_CIDR: "10.42.0.0/16"
  });

  assert.deepEqual(
    parsePrintedConfig(result.stdout).qr,
    {
      tokenTtlMinutes: 30,
      pairingTtlMinutes: 3,
      pairingMaxAttempts: 7,
      pairingCodeLength: 6,
      guestNetworkCidr: "10.42.0.0/16"
    }
  );
});

test("akzeptiert unbegrenzte QR-Pairing-Versuche in debug", () => {
  const result = importConfigWithEnvironment({
    QR_PAIRING_MAX_ATTEMPTS: "0"
  });

  assert.equal(
    parsePrintedConfig(result.stdout).qr.pairingMaxAttempts,
    0
  );
});

test("lehnt unbegrenzte QR-Pairing-Versuche in production ab", () => {
  const result = importConfigExpectingFailure(
    {
      QR_PAIRING_MAX_ATTEMPTS: "0"
    },
    "production"
  );

  assert.match(
    result.stderr,
    /Environment variable QR_PAIRING_MAX_ATTEMPTS must be greater than 0 in production/
  );
});

test("verwendet QR-Defaults für leere Konfigurationswerte", () => {
  const result = importConfigWithEnvironment({
    QR_TOKEN_TTL_MINUTES: "",
    QR_PAIRING_TTL_MINUTES: "",
    QR_PAIRING_MAX_ATTEMPTS: "",
    QR_OTP_LENGTH: "",
    GUEST_NETWORK_CIDR: ""
  });

  assert.deepEqual(
    parsePrintedConfig(result.stdout).qr,
    {
      tokenTtlMinutes: 15,
      pairingTtlMinutes: 2,
      pairingMaxAttempts: 5,
      pairingCodeLength: 6,
      guestNetworkCidr: "192.168.10.0/24"
    }
  );
});

test("lehnt ungültige positive QR-Ganzzahlen ab", () => {
  for (const [name, invalidValue] of [
    ["QR_TOKEN_TTL_MINUTES", "0"],
    ["QR_PAIRING_TTL_MINUTES", "-1"],
    ["QR_OTP_LENGTH", "abc"],
    ["QR_TOKEN_TTL_MINUTES", "9007199254740992"]
  ]) {
    const result = importConfigExpectingFailure({
      [name]: invalidValue
    });

    assert.match(
      result.stderr,
      new RegExp(`${name} must be a positive safe integer`)
    );
  }
});

test("lehnt ungültige QR-Pairing-Versuchslimits ab", () => {
  for (const invalidValue of [
    "-1",
    "1.5",
    "abc",
    "+1",
    "1e2",
    "9007199254740992"
  ]) {
    const result = importConfigExpectingFailure({
      QR_PAIRING_MAX_ATTEMPTS: invalidValue
    });

    assert.match(
      result.stderr,
      /Environment variable QR_PAIRING_MAX_ATTEMPTS must be a non-negative integer|Environment variable QR_PAIRING_MAX_ATTEMPTS must be a safe integer/
    );
  }
});

test("lehnt ungültige Gastnetz-CIDRs ab", () => {
  for (const invalidValue of [
    "192.168.10.0",
    "192.168.10.0/33",
    "192.168.999.0/24",
    "not-a-cidr"
  ]) {
    const result = importConfigExpectingFailure({
      GUEST_NETWORK_CIDR: invalidValue
    });

    assert.match(
      result.stderr,
      /GUEST_NETWORK_CIDR must be a valid IPv4 CIDR/
    );
  }
});

test("lehnt Pairing-TTL über Token-TTL ab", () => {
  const result = importConfigExpectingFailure({
    QR_TOKEN_TTL_MINUTES: "2",
    QR_PAIRING_TTL_MINUTES: "3"
  });

  assert.match(
    result.stderr,
    /QR_PAIRING_TTL_MINUTES must not exceed QR_TOKEN_TTL_MINUTES/
  );
});

test("berechnet unbegrenzte Geräte-Slots", () => {
  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(0, 0),
    null
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(0, 1),
    null
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(0, 999),
    null
  );
});

test("berechnet verbleibende Geräte-Slots bei begrenztem Zugang", () => {
  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(1, 0),
    1
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(1, 1),
    0
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(2, 0),
    2
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(2, 1),
    1
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(2, 2),
    0
  );

  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(2, 5),
    0
  );
});

test("behandelt negative aktive Geräte defensiv", () => {
  assert.equal(
    guestAccess.calculateRemainingDeviceSlots(2, -1),
    2
  );

  assert.deepEqual(
    guestAccess.assertDeviceLimit(2, -1),
    {
      activeDeviceCount: 0,
      remainingDeviceSlots: 2
    }
  );
});

test("erlaubt unbegrenzt viele Geräte", () => {
  assert.deepEqual(
    guestAccess.assertDeviceLimit(0, 0),
    {
      activeDeviceCount: 0,
      remainingDeviceSlots: null
    }
  );

  assert.deepEqual(
    guestAccess.assertDeviceLimit(0, 999),
    {
      activeDeviceCount: 999,
      remainingDeviceSlots: null
    }
  );
});

test("erlaubt Geräte innerhalb des konfigurierten Limits", () => {
  assert.deepEqual(
    guestAccess.assertDeviceLimit(1, 0),
    {
      activeDeviceCount: 0,
      remainingDeviceSlots: 1
    }
  );

  assert.deepEqual(
    guestAccess.assertDeviceLimit(2, 1),
    {
      activeDeviceCount: 1,
      remainingDeviceSlots: 1
    }
  );
});

test("lehnt Geräte beim erreichten oder überschrittenen Limit ab", () => {
  const expectedMessage =
    "Die maximale Anzahl zusätzlicher Geräte für diesen Gäste-WLAN-Zugang wurde erreicht.";

  assert.throws(
    () => guestAccess.assertDeviceLimit(1, 1),
    new Error(expectedMessage)
  );

  assert.throws(
    () => guestAccess.assertDeviceLimit(2, 2),
    new Error(expectedMessage)
  );

  assert.throws(
    () => guestAccess.assertDeviceLimit(2, 5),
    new Error(expectedMessage)
  );
});