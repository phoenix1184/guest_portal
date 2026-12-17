import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadPortalStylesheet } from "../../../prod/src/prod-src-stylesheet.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "portal-css-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privateFile = path.join(root, "private-brand.css");
  const neutralFile = path.join(root, "portal.css");
  await writeFile(neutralFile, "body { color: black; }");
  return { root, privateFile, neutralFile };
}

test("Portal CSS: missing private file uses neutral CSS; existing private CSS takes precedence", async (t) => {
  const { privateFile, neutralFile } = await fixture(t);
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css: "body { color: black; }", source: "neutral" });
  await writeFile(privateFile, "body { color: navy; }");
  await rm(neutralFile);
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css: "body { color: navy; }", source: "private" });
});

test("Portal CSS: empty private and neutral stylesheets remain valid", async (t) => {
  const { privateFile, neutralFile } = await fixture(t);
  await writeFile(privateFile, "");
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css: "", source: "private" });
  await rm(privateFile);
  await writeFile(neutralFile, "");
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css: "", source: "neutral" });
});

test("Portal CSS: file URLs and UTF-8 contents are preserved", async (t) => {
  const { privateFile, neutralFile } = await fixture(t);
  const css = '/* Gäste */ body::before { content: "Grüezi"; }';
  await writeFile(neutralFile, css);
  assert.deepEqual(await loadPortalStylesheet(pathToFileURL(privateFile), pathToFileURL(neutralFile)), { css, source: "neutral" });
  await writeFile(privateFile, css);
  assert.deepEqual(await loadPortalStylesheet(pathToFileURL(privateFile), pathToFileURL(neutralFile)), { css, source: "private" });
});

test("Portal CSS: exact 1 MiB is accepted; oversized private and neutral files reject", async (t) => {
  const { privateFile, neutralFile } = await fixture(t);
  const limit = 1024 * 1024;
  const css = "x".repeat(limit);
  await writeFile(privateFile, css);
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css, source: "private" });
  await writeFile(privateFile, "x".repeat(limit + 1));
  await assert.rejects(loadPortalStylesheet(privateFile, neutralFile), /1 MiB/);
  await rm(privateFile);
  await writeFile(neutralFile, css);
  assert.deepEqual(await loadPortalStylesheet(privateFile, neutralFile), { css, source: "neutral" });
  await writeFile(neutralFile, "x".repeat(limit + 1));
  await assert.rejects(loadPortalStylesheet(privateFile, neutralFile), /1 MiB/);
});

test("Portal CSS: directory inputs reject instead of silently using fallback", async (t) => {
  const { privateFile, neutralFile } = await fixture(t);
  const directoryError = (error: unknown) => error instanceof Error && (/regular file/.test(error.message) || ("code" in error && error.code === "EISDIR"));
  await mkdir(privateFile);
  await assert.rejects(loadPortalStylesheet(privateFile, neutralFile), directoryError);
  await rm(privateFile, { recursive: true });
  await rm(neutralFile);
  await mkdir(neutralFile);
  await assert.rejects(loadPortalStylesheet(privateFile, neutralFile), directoryError);
});

test("Portal CSS: missing fallback and invalid private paths propagate errors", async (t) => {
  const { root, privateFile, neutralFile } = await fixture(t);
  const parentFile = path.join(root, "not-a-directory");
  await writeFile(parentFile, "fixture");
  await assert.rejects(loadPortalStylesheet(path.join(parentFile, "private-brand.css"), neutralFile), { code: "ENOTDIR" });
  await rm(neutralFile);
  await assert.rejects(loadPortalStylesheet(privateFile, neutralFile), { code: "ENOENT" });
});
