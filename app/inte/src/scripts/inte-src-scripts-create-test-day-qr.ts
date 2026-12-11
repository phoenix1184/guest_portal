import { config } from "../../../prod/src/prod-src-config.js";
import { pool } from "../../../prod/src/db/prod-src-db-index.js";
import {
  createFreshQrForDisplay
} from "../../../prod/src/lib/prod-src-lib-qr-token-service.js";

function assertGeneratorEnvironment(): void {
  if (config.appEnv === "test") {
    throw new Error(
      "QR day-guest test access must not be created with APP_ENV=test."
    );
  }
}

async function main(): Promise<void> {
  assertGeneratorEnvironment();

  const qr = await createFreshQrForDisplay("day");
  const qrUrl = new URL(
    `/qr/${qr.rawToken}`,
    config.publicBaseUrl
  ).toString();

  process.stdout.write(
    [
      "QR Tagesgast-Testzugang erstellt.",
      `Token-ID: ${qr.qrAccessTokenId}`,
      `Valid until: ${qr.expiresAt.toISOString()}`,
      "",
      "QR-Link ist sensitiv.",
      "Nicht in Chat, Git, Logs, Screenshots oder Dokumentation kopieren.",
      "Show only locally on a trusted screen and scan with the test device.",
      "",
      qrUrl
    ].join("\n") + "\n"
  );
}

async function run(): Promise<void> {
  let failure: unknown;

  try {
    await main();
  } catch (error: unknown) {
    failure = error;
  }

  try {
    await pool.end();
  } catch (poolError: unknown) {
    if (!failure) {
      failure = poolError;
    }
  }

  if (failure) {
    const message =
      failure instanceof Error
        ? failure.message
        : "Unbekannter Fehler beim Erstellen des QR-Testzugangs.";

    process.stderr.write(
      `Error: QR day-guest test access could not be created: ${message}\n`
    );

    process.exitCode = 1;
  }
}

await run();
