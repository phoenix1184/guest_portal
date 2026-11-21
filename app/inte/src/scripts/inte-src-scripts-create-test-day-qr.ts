import { config } from "../../../prod/src/prod-src-config.js";
import { pool } from "../../../prod/src/db/prod-src-db-index.js";
import {
  createFreshQrForDisplay
} from "../../../prod/src/lib/prod-src-lib-qr-token-service.js";

function assertGeneratorEnvironment(): void {
  if (config.appEnv === "test") {
    throw new Error(
      "QR Tagesgast-Testzugang darf nicht mit APP_ENV=test erstellt werden."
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
      `Gültig bis: ${qr.expiresAt.toISOString()}`,
      "",
      "QR-Link ist sensitiv.",
      "Nicht in Chat, Git, Logs, Screenshots oder Dokumentation kopieren.",
      "Nur lokal auf einem vertrauenswürdigen Bildschirm anzeigen und mit dem Testgerät scannen.",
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
      `Fehler: QR Tagesgast-Testzugang konnte nicht erstellt werden: ${message}\n`
    );

    process.exitCode = 1;
  }
}

await run();
