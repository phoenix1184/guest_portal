import { test, expect, openTab, desktopOnly, mock, allowConsole } from "./fixtures.mjs";

async function openGuest(page, name) {
  await page.goto("/");
  await openTab(page, "history");
  await page.locator("[data-history-query]").fill(name);
  await page.locator("[data-history-list]").getByText(name).first().click();
  const detail = page.locator("[data-history-detail-view]");
  await expect(detail).toBeVisible();
  return detail;
}

async function openTool(page, tool) {
  const tools = page.locator("[data-admin-tools]");
  if (!(await tools.evaluate((element) => element.open ?? true))) await tools.locator("summary").click();
  await page.locator(`[data-admin-tool="${tool}"]`).click();
}

test.describe("Admin guest tools", () => {
  test.beforeEach(async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    page.on("dialog", (dialog) => dialog.accept());   // every action asks for confirmation first
  });

  test("extends the access of an active guest", async ({ page }) => {
    await openGuest(page, "Anna E2E");
    await openTool(page, "access");
    const section = page.locator("[data-access-extension]");
    await expect(section).toBeVisible();
    await section.locator("[data-access-extension-hours]").selectOption({ index: 1 });
    await expect(section.locator("[data-access-extension-preview]")).not.toBeEmpty();
    await section.locator("[data-access-extension-button]").click();
    await expect(section.locator("[data-access-extension-message]")).not.toBeEmpty();
  });

  test("renames a guest; the new name is stored and shown in the list", async ({ page }) => {
    await openGuest(page, "Gina E2E");
    await openTool(page, "name");
    const section = page.locator("[data-host-guest-name-section]");
    await expect(section).toBeVisible();
    await section.locator("[data-host-guest-name-editor]").fill("Gina Umbenannt");
    await section.locator("[data-host-guest-name-save]").click();
    await expect(section.locator("[data-host-guest-name-message]")).not.toBeEmpty();
    await expect(page.locator("[data-history-detail-view]")).toContainText("Gina Umbenannt");
    await page.reload();
    await openTab(page, "history");
    await page.locator("[data-history-query]").fill("Gina");
    await expect(page.locator("[data-history-list]")).toContainText("Gina Umbenannt");
    await expect(page.locator("[data-history-list]")).not.toContainText("Gina E2E");
  });

  // The admin only requests the revocation; the portal worker removes the router entries
  // (covered once the portal runs in the test stack).
  test("requests the revocation of an active guest and blocks new activations", async ({ page }) => {
    await openGuest(page, "Ben E2E");
    await openTool(page, "revoke");
    const button = page.locator("[data-access-revocation-button]");
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.locator("[data-access-revocation-status]")).toContainText(/angefordert|requested/i);
    await expect(button).toBeDisabled();
  });

  test("rejects a 30-day request from the guest detail", async ({ page }) => {
    await openGuest(page, "Fritz E2E");
    await openTool(page, "access");
    const holiday = page.locator("[data-holiday-approval]");
    await expect(holiday).toBeVisible();
    await holiday.locator("[data-holiday-reject]").click();
    await expect(holiday.locator("[data-holiday-message]")).not.toBeEmpty();
    await expect(holiday.locator("[data-holiday-reject]")).toBeDisabled();
  });
});

test.describe("Admin router tab (superadmin)", () => {
  test("unlocks with the superadmin password, loads the status and locks again", async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto("/");
    await openTab(page, "router");
    const form = page.locator("[data-superadmin-form]");
    await expect(form).toBeVisible();
    await form.locator("[data-superadmin-password]").fill(process.env.E2E_GODMODE_PASSWORD ?? "");
    await form.locator("[data-superadmin-unlock]").click();
    await expect(page.locator("[data-router-workspace]")).toBeVisible();
    const load = page.locator("[data-router-status-load]");
    if (await load.isVisible()) await load.click();
    await expect(page.locator("[data-router-status]")).not.toHaveText(/noch nicht geladen|not loaded yet/i);
    await page.locator("[data-superadmin-lock]").click();
    await expect(page.locator("[data-router-workspace]")).toBeHidden();
  });

  test("guest limits reset: hidden while locked, needs a second click, reports the cleared counters", async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    await page.goto("/");
    await openTab(page, "router");
    await expect(page.locator("[data-budget-reset]")).toBeHidden();
    const form = page.locator("[data-superadmin-form]");
    await form.locator("[data-superadmin-password]").fill(process.env.E2E_GODMODE_PASSWORD ?? "");
    await form.locator("[data-superadmin-unlock]").click();
    const section = page.locator("[data-budget-reset]");
    await expect(section).toBeVisible();
    const button = section.locator("[data-budget-reset-button]");
    const label = await button.textContent();
    await button.click();
    await expect(button).not.toHaveText(label);        // armed: asks to confirm, nothing sent yet
    await expect(section.locator("[data-budget-reset-message]")).toBeEmpty();
    await button.click();
    await expect(section.locator("[data-budget-reset-message]")).toHaveText(/\d+ .*\d+/);
    await expect(button).toHaveText(label);
    await page.locator("[data-superadmin-lock]").click();
    await expect(section).toBeHidden();
  });

  test("wrong superadmin password keeps the router tab locked", async ({ page }, testInfo) => {
    desktopOnly(testInfo);
    allowConsole(page, /status of (401|403)/);
    await page.goto("/");
    await openTab(page, "router");
    const form = page.locator("[data-superadmin-form]");
    await form.locator("[data-superadmin-password]").fill("definitely-wrong-password");
    await form.locator("[data-superadmin-unlock]").click();
    await expect(page.locator("[data-superadmin-status]")).not.toHaveText(/prüfe|checking/i);
    await expect(page.locator("[data-router-workspace]")).toBeHidden();
  });
});
