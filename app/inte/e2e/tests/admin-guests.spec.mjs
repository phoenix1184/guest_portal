import { test, expect, openTab, desktopOnly } from "./fixtures.mjs";

test.describe("Admin QR codes", () => {
  for (const accessType of ["day", "holiday"]) {
    test(`issues a fresh QR code for ${accessType} guests`, async ({ page }, testInfo) => {
      desktopOnly(testInfo);
      await page.goto("/");
      await openTab(page, accessType);
      const panel = page.locator(`#panel-${accessType}`);
      await panel.locator("[data-host-guest-name]").fill(`E2E ${accessType}`);
      await panel.locator("[data-issue]").click();
      await expect(panel.locator("[data-qr-box] img, [data-qr-box] svg").first()).toBeVisible();
      await expect(panel.locator("[data-guest-countdown]")).not.toBeEmpty();
    });
  }
});

test.describe("Admin history", () => {
  test("lists the seeded guests and filters by search text", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "history");
    const list = page.locator("[data-history-list]");
    for (const name of ["Anna E2E", "Ben E2E", "Clara E2E", "Dora E2E"]) {
      await expect(list).toContainText(name);
    }
    await page.locator("[data-history-query]").fill("Ben");
    await expect(list).toContainText("Ben E2E");
    await expect(list).not.toContainText("Anna E2E");
  });

  test("a guest name that looks like a page marker is shown as text and does not break the list", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "history");
    const list = page.locator("[data-history-list]");
    await expect(list).toContainText("<!-- i18n:language-switch -->");
    await expect(list).toContainText("Anna E2E");
    const response = await page.request.get("/api/history");
    expect(response.status()).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("<!-- i18n:language-switch -->");
  });

  test("opens a guest detail view and returns to the list", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "history");
    await page.locator("[data-history-list]").getByText("Anna E2E").first().click();
    const detail = page.locator("[data-history-detail-view]");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("anna.e2e@example.test");
    await page.locator("[data-history-back]").click();
    await expect(page.locator("[data-history-list-view]")).toBeVisible();
  });

  test("SMS guest shows the phone number in the detail view", async ({ page }) => {
    await page.goto("/");
    await openTab(page, "history");
    await page.locator("[data-history-list]").getByText("Ben E2E").first().click();
    await expect(page.locator("[data-history-detail-view]")).toContainText("+41790000001");
  });
});

test.describe("Holiday approval page (Gotify link)", () => {
  test("shows the pending request without deciding on open", async ({ page }) => {
    await page.goto("/holiday/9005");
    const root = page.locator("[data-holiday-page]");
    await expect(root).toContainText("Emil E2E");
    await expect(root.locator("[data-holiday-page-approve]")).toBeEnabled();
    await expect(root.locator("[data-holiday-page-reject]")).toBeEnabled();
  });

  test("unknown registration shows the not-found page", async ({ page }) => {
    // via the API client: a 404 navigation would be logged by Chromium as a console error
    const response = await page.request.get("/holiday/999999");
    expect(response.status()).toBe(404);
  });

  test("approves the 30-day request after confirmation", async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto("/holiday/9003");
    const root = page.locator("[data-holiday-page]");
    await root.locator("[data-holiday-page-approve]").click();
    await expect(root.locator("[data-holiday-page-message]")).not.toContainText(/lädt|loading/i);
    await expect(root.locator("[data-holiday-page-approve]")).toBeDisabled();
    await page.reload();
    await expect(root.locator("[data-holiday-page-approve]")).toBeDisabled();
  });
});
