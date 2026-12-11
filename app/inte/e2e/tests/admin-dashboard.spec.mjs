import { test, expect, openTab } from "./fixtures.mjs";

test.describe("Admin dashboard", () => {
  test("loads without inline scripts; CSP allows scripts only from self", async ({ page }) => {
    const response = await page.goto("/");
    expect(response.status()).toBe(200);
    const csp = response.headers()["content-security-policy"];
    expect(csp).toMatch(/(?:^|;)\s*script-src 'self'(?:;|$)/);
    expect(csp).not.toMatch(/nonce-|unsafe-eval/);
    const inline = await page.locator("script:not([src])").count();
    expect(inline, "inline <script> elements").toBe(0);
    await expect(page.locator('script[src="/admin.js"]')).toHaveCount(1);
    await expect(page.locator("#tab-day")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByText("e2e-admin")).toBeVisible();
  });

  test("main tabs switch the visible panel", async ({ page }) => {
    await page.goto("/");
    for (const name of ["holiday", "history", "day"]) await openTab(page, name);
  });

  test("/admin.js is revalidated with an ETag", async ({ page }) => {
    await page.goto("/");
    const first = await page.request.get("/admin.js");
    expect(first.status()).toBe(200);
    expect(first.headers()["cache-control"]).toBe("private, no-cache");
    const etag = first.headers().etag;
    expect(etag).toBeTruthy();
    const second = await page.request.get("/admin.js", { headers: { "if-none-match": etag } });
    expect(second.status()).toBe(304);
  });

  test("language switch shows English texts and back", async ({ page }) => {
    await page.goto("/?lang=en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#tab-history")).toContainText(/history/i);
    await page.goto("/?lang=de");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("#tab-history")).toContainText(/verlauf/i);
  });
});

test.describe("Admin access control", () => {
  test("request without identity header is refused by the admin", async ({ page }) => {
    const response = await page.request.get("/", { headers: { "x-e2e-anonymous": "1" } });
    expect(response.status()).toBe(401);
  });

  test("direct request that bypasses the proxy is refused", async ({ request }) => {
    const response = await request.get(`${process.env.E2E_ADMIN_DIRECT_URL ?? "http://admin:3000"}/`);
    expect(response.status()).toBe(403);
  });
});
