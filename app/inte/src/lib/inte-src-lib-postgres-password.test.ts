import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  readPostgresPasswordFromFile
} from "../../../prod/src/lib/prod-src-lib-postgres-password.js";

async function createTempDirectory(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "guest-portal-postgres-password-"));
}

test(
  "liest ein PostgreSQL-Passwort aus einer Secret-Datei ohne Rand-Whitespace",
  async () => {
    const directory = await createTempDirectory();
    const secretPath = path.join(directory, "postgres-password");

    try {
      await writeFile(
        secretPath,
        "  test-postgres-password  \n",
        "utf8"
      );

      assert.equal(
        await readPostgresPasswordFromFile(secretPath)(),
        "test-postgres-password"
      );
    } finally {
      await rm(directory, {
        recursive: true,
        force: true
      });
    }
  }
);

test(
  "lehnt eine leere oder nur aus Whitespace bestehende Secret-Datei ab",
  async () => {
    const directory = await createTempDirectory();
    const secretPath = path.join(directory, "postgres-password");

    try {
      await writeFile(secretPath, " \n\t ", "utf8");

      await assert.rejects(
        readPostgresPasswordFromFile(secretPath)(),
        new Error(
          `PostgreSQL password file is empty: ${secretPath}`
        )
      );
    } finally {
      await rm(directory, {
        recursive: true,
        force: true
      });
    }
  }
);

test(
  "reicht den Fehler für eine fehlende PostgreSQL-Secret-Datei weiter",
  async () => {
    const directory = await createTempDirectory();
    const secretPath = path.join(directory, "missing-postgres-password");

    try {
      await assert.rejects(
        readPostgresPasswordFromFile(secretPath)(),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes("ENOENT") &&
          error.message.includes(secretPath)
      );
    } finally {
      await rm(directory, {
        recursive: true,
        force: true
      });
    }
  }
);
