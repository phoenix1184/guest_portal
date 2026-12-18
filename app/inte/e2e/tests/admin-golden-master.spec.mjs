import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { test, expect } from "./fixtures.mjs";

// Golden master of the admin service: static output (HTML shell, browser scripts, stylesheet) must stay
// byte-identical during refactorings. Baseline: tests/golden-master.json.
// Update on purpose: GOLDEN_UPDATE=1 (the new file lands in results/golden-master.json).
const paths = ["/", "/?lang=en", "/admin.js", "/admin.css", "/admin-holiday.js", "/admin-runtime-config.js", "/healthz"];
const sha = (body) => createHash("sha256").update(body).digest("hex");
// The page footer shows the release number; it is neutralised so a release does not change the baseline.
const stable = (body) => Buffer.from(body.toString("utf8").replace(/(<p class="app-version">)[^<]*/, "$1VERSION"));

test("admin golden master: static output is byte-identical", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "output does not depend on the viewport");
  const current = {};
  for (const path of paths) {
    const first = await page.request.get(path);
    expect(first.status(), path).toBe(200);
    const body = stable(await first.body());
    const again = stable(await (await page.request.get(path)).body());
    expect(sha(again), `${path} must be deterministic`).toBe(sha(body));
    current[path] = { sha256: sha(body), bytes: body.length, etag: first.headers()["etag"] ?? null,
      contentType: first.headers()["content-type"] ?? null };
  }
  mkdirSync("results", { recursive: true });
  writeFileSync("results/golden-master.json", JSON.stringify(current, null, 2) + "\n");
  const baseline = new URL("./golden-master.json", import.meta.url);
  if (process.env.GOLDEN_UPDATE || !existsSync(baseline)) return;
  expect(current).toEqual(JSON.parse(readFileSync(baseline, "utf8")));
});
