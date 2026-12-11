import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_BRANDING_ASSET_BYTES,
  applyBrandingMarkers,
  brandingAssetHeaders,
  hasBrandingAsset,
  isBrandingAssetName,
  loadBrandingAsset
} from "../../../prod/src/lib/prod-src-lib-branding-assets.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "portal-branding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("only the fixed names logo and favicon are allowed", () => {
  assert.equal(isBrandingAssetName("logo"), true);
  assert.equal(isBrandingAssetName("favicon"), true);
  for (const name of ["custom.css", "../logo", "logo.png", "LOGO", "", undefined]) {
    assert.equal(isBrandingAssetName(name), false);
  }
});

test("loads logo and favicon with the matching content type, SVG before PNG", async t => {
  const root = await fixture(t);
  assert.equal(await loadBrandingAsset(root, "logo"), null);
  assert.equal(await hasBrandingAsset(root, "logo"), false);

  await writeFile(path.join(root, "logo.png"), "PNG");
  await writeFile(path.join(root, "favicon.ico"), "ICO");
  assert.equal((await loadBrandingAsset(root, "logo"))?.contentType, "image/png");
  assert.equal((await loadBrandingAsset(root, "favicon"))?.contentType, "image/x-icon");
  assert.equal(await hasBrandingAsset(root, "logo"), true);

  await writeFile(path.join(root, "logo.svg"), "<svg/>");
  const svg = await loadBrandingAsset(root, "logo");
  assert.equal(svg?.contentType, "image/svg+xml");
  assert.match(brandingAssetHeaders(svg!)["Content-Security-Policy"], /default-src 'none'/);
  assert.equal(brandingAssetHeaders({ body: Buffer.from("x"), contentType: "image/png" })["Content-Security-Policy"], undefined);
});

test("ignores empty, oversized, directory and symlink entries", async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, "logo.svg"), "");
  await mkdir(path.join(root, "logo.png"));
  await writeFile(path.join(root, "target.webp"), "WEBP");
  await symlink(path.join(root, "target.webp"), path.join(root, "logo.webp"));
  await writeFile(path.join(root, "favicon.png"), Buffer.alloc(MAX_BRANDING_ASSET_BYTES + 1));
  assert.equal(await loadBrandingAsset(root, "logo"), null);
  assert.equal(await loadBrandingAsset(root, "favicon"), null);
  assert.equal(await hasBrandingAsset(root, "logo"), false);
  assert.equal(await loadBrandingAsset(path.join(root, "fehlt"), "logo"), null);
});

test("placeholders are replaced or removed when there are no images", () => {
  const html = "<head><!-- branding:favicon --></head><header><!-- branding:logo --></header>";
  assert.equal(applyBrandingMarkers(html, { logo: false, favicon: false }), "<head></head><header></header>");
  const branded = applyBrandingMarkers(html, { logo: true, favicon: true });
  assert.match(branded, /<link rel="icon" href="\/branding\/favicon">/);
  assert.match(branded, /<img class="brand-logo" src="\/branding\/logo" alt="">/);
  assert.doesNotMatch(branded, /branding:/);
});
