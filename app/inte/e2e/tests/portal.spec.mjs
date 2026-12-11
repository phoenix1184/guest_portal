import { test, expect, mock, allowConsole, openTab } from "./fixtures.mjs";
import jsQR from "jsqr";
import { PNG } from "pngjs";

const PORTAL = "https://gast.e2e.test";
const SUBNET = (process.env.E2E_RUNNER_IP ?? "172.29.231.40").split(".").slice(0, 3).join(".");
let counter = 0;

/**
 * A fresh guest device: unique MAC, guest-network address, e-mail and phone per test and project.
 * The router double reports the MAC at that address, like a device in the guest WLAN; the test
 * proxy forwards the address as client IP (see mocks/server.mjs).
 */
async function guestDevice(testInfo) {
  counter += 1;
  const project = testInfo.project.name === "desktop" ? 1 : 2;
  const ip = `${SUBNET}.${100 + (project - 1) * 60 + (counter % 60)}`;
  const index = counter.toString(16).padStart(2, "0").toUpperCase();
  const mac = `02:E2:E1:0${project}:${index}:${(testInfo.workerIndex % 256).toString(16).padStart(2, "0").toUpperCase()}`;
  await mock("/__mock/seed", { host: [{ address: ip, "mac-address": mac }] });
  const id = `${project}${index}${Date.now() % 100000}`;
  return { mac, ip, email: `guest-${id}@example.test`, phone: `+41791${id.padStart(6, "0").slice(-6)}`, name: `Portal Gast ${id}` };
}

async function openPortal(page, device) {
  await page.setExtraHTTPHeaders({ "x-e2e-client-ip": device.ip });
  await page.goto(`${PORTAL}/?mac=${encodeURIComponent(device.mac)}&ip=${device.ip}`);
  await expect(page.locator("#step-1")).toBeVisible();
}

async function waitFor(selector, description) {
  let found;
  await expect.poll(async () => { found = selector(await mock("/__mock/state")); return Boolean(found); },
    { message: description, timeout: 15_000 }).toBe(true);
  return found;
}

async function expectRouterActivation(device) {
  const state = await waitFor((s) => s.active.find((entry) => entry["mac-address"] === device.mac),
    "router double has an active hotspot login for the device");
  expect(state.address).toBe(device.ip);
  const current = await mock("/__mock/state");
  expect(current.user.some((user) => user.name === state.user), "hotspot user exists for the login").toBe(true);
}

test.describe("Guest portal", () => {
  test("loads without inline scripts; CSP allows scripts only from self", async ({ page }, testInfo) => {
    const device = await guestDevice(testInfo);
    await page.setExtraHTTPHeaders({ "x-e2e-client-ip": device.ip });
    const response = await page.goto(`${PORTAL}/?mac=${encodeURIComponent(device.mac)}`);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-security-policy"]).toMatch(/script-src 'self'/);
    expect(await page.locator("script:not([src])").count(), "inline <script> elements").toBe(0);
    for (const name of ["email", "qr", "sms"]) {
      await page.locator(`#tab-${name}`).click();
      await expect(page.locator(`#panel-${name}`)).toBeVisible();
    }
  });

  test("e-mail registration: code from the mail activates the WLAN access", async ({ page }, testInfo) => {
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#email").fill(device.email);
    await page.locator("#fullName").fill(device.name);
    await page.locator("#registration-form [type=submit]").click();
    await expect(page.locator("#step-2")).toBeVisible();

    const mail = await waitFor((s) => s.mails.find((m) => m.to.includes(device.email)), "confirmation mail arrived");
    const code = /(?:Bestätigungscode lautet|confirmation code is):\s*([A-Z0-9]{4,6})/.exec(mail.text)?.[1];
    expect(code, `code in the mail:
${mail.text.slice(0, 400)}`).toBeTruthy();
    expect(mail.text).toContain("https://verify.e2e.test/");

    await page.locator("#otpCode").fill(code);
    await page.locator("#otp-form [type=submit]").click();
    await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });
    await expectRouterActivation(device);

    // Operator notification (Gotify) in the default language, labels from the catalog.
    const note = await waitFor((s) => s.gotify.find((m) => String(m.message).includes(device.mac.replace(/:/g, "\:"))
      || String(m.message).includes(device.mac)), "Gotify notification for the new guest");
    expect(note.message).toContain("**MAC-Adresse:**");
    expect(note.message).toContain("### Referenz");
    expect(note.message).toContain("Neue Gastregistrierung erfolgreich aktiviert.");
  });

  test("e-mail registration: a wrong code is refused and nothing is activated", async ({ page }, testInfo) => {
    allowConsole(page, /status of (400|401|403|409|410|422)/);
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#email").fill(device.email);
    await page.locator("#registration-form [type=submit]").click();
    await expect(page.locator("#step-2")).toBeVisible();
    await waitFor((s) => s.mails.find((m) => m.to.includes(device.email)), "confirmation mail arrived");
    await page.locator("#otpCode").fill("ZZZZZZ");
    await page.locator("#otp-form [type=submit]").click();
    await expect(page.locator("#status-pill")).toHaveAttribute("data-status", "error");
    await expect(page.locator("#step-3")).toBeHidden();
    const state = await mock("/__mock/state");
    expect(state.active.some((entry) => entry["mac-address"] === device.mac)).toBe(false);
  });

  test("SMS registration: 6-digit code from the SMS activates the WLAN access", async ({ page }, testInfo) => {
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#tab-sms").click();
    await page.locator("#smsPhone").fill(device.phone);
    await page.locator("#smsFullName").fill(device.name);
    await page.locator("#sms-registration-form [type=submit]").click();
    await expect(page.locator("#sms-verification-panel")).toBeVisible();

    const sms = await waitFor((s) => s.sms.find((m) => m.to === device.phone), "SMS reached the webhook");
    expect(sms.sender).toBe("E2ETest");
    const lines = sms.text.split("\n");
    const code = lines.find((line) => /^\d{6}$/.test(line));
    expect(code, "code stands alone on its own line").toBeTruthy();
    expect(lines.at(-1)).toBe(`@gast.e2e.test #${code}`);

    await expect(page.locator("#smsOtpCode")).toHaveAttribute("inputmode", "numeric");
    await page.locator("#smsOtpCode").fill(code);
    await page.locator("#sms-otp-form [type=submit]").click();
    await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });
    await expectRouterActivation(device);
  });

  test("SMS registration: reopening the portal goes straight to code entry", async ({ page }, testInfo) => {
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#tab-sms").click();
    await page.locator("#smsPhone").fill(device.phone);
    await page.locator("#sms-registration-form [type=submit]").click();
    await expect(page.locator("#sms-verification-panel")).toBeVisible();
    const sms = await waitFor((s) => s.sms.find((m) => m.to === device.phone), "SMS reached the webhook");
    const sent = (await mock("/__mock/state")).sms.length;

    await page.goto("about:blank");
    await openPortal(page, device).catch(() => {});        // step 1 may already be replaced by the code entry
    await expect(page.locator("#sms-verification-panel")).toBeVisible();
    await expect(page.locator("#sms-destination-message")).toContainText("•••");
    expect((await mock("/__mock/state")).sms.length, "no new SMS on reopen").toBe(sent);

    const code = sms.text.split("\n").find((line) => /^\d{6}$/.test(line));
    await page.locator("#smsOtpCode").fill(code);
    await page.locator("#sms-otp-form [type=submit]").click();
    await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });
  });

  test("SMS registration: a provider rejection is shown and no code is asked for", async ({ page }, testInfo) => {
    allowConsole(page, /status of (4\d\d|502|503)/);
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#tab-sms").click();
    await page.locator("#smsPhone").fill("+41790009999");   // rejected on purpose by the webhook double
    await page.locator("#sms-registration-form [type=submit]").click();
    await expect(page.locator("#status-pill")).toHaveAttribute("data-status", "error");
    await expect(page.locator("#sms-verification-panel")).toBeHidden();
  });
});

test.describe("Portal and admin together", () => {
  test("a guest registered in the portal appears in the admin history", async ({ page }, testInfo) => {
    const device = await guestDevice(testInfo);
    await openPortal(page, device);
    await page.locator("#tab-sms").click();
    await page.locator("#smsPhone").fill(device.phone);
    await page.locator("#smsFullName").fill(device.name);
    await page.locator("#sms-registration-form [type=submit]").click();
    const sms = await waitFor((s) => s.sms.find((m) => m.to === device.phone), "SMS reached the webhook");
    await page.locator("#smsOtpCode").fill(sms.text.split("\n").find((line) => /^\d{6}$/.test(line)));
    await page.locator("#sms-otp-form [type=submit]").click();
    await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });

    await page.goto("https://admin.e2e.test/");
    await openTab(page, "history");
    await page.locator("[data-history-query]").fill(device.name);
    await page.locator("[data-history-list]").getByText(device.name).first().click();
    await expect(page.locator("[data-history-detail-view]")).toContainText(device.phone);
  });
});

/** Registers a device by SMS and returns once the WLAN access is active. */
async function registerViaSms(page, device) {
  await openPortal(page, device);
  await page.locator("#tab-sms").click();
  await page.locator("#smsPhone").fill(device.phone);
  await page.locator("#smsFullName").fill(device.name);
  await page.locator("#sms-registration-form [type=submit]").click();
  const sms = await waitFor((s) => s.sms.find((m) => m.to === device.phone), "SMS reached the webhook");
  await page.locator("#smsOtpCode").fill(sms.text.split("\n").find((line) => /^\d{6}$/.test(line)));
  await page.locator("#sms-otp-form [type=submit]").click();
  await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });
}

/** Reads the QR code shown in the admin like a camera would: screenshot + decoder. */
async function scanQr(locator) {
  const png = PNG.sync.read(await locator.screenshot());
  const result = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  expect(result?.data, "QR code readable").toBeTruthy();
  return result.data;
}

test.describe("QR pairing (host issues a code, guest scans it with a second device)", () => {
  test("pairing code from the scanned QR activates the device in the guest WLAN", async ({ page, browser }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "issues a QR code in the admin, runs on desktop only");
    const device = await guestDevice(testInfo);

    await page.goto("https://admin.e2e.test/");
    await page.locator("#panel-day [data-host-guest-name]").fill("QR Gast E2E");
    await page.locator("#panel-day [data-issue]").click();
    const qr = page.locator("#panel-day [data-qr-box] svg").first();
    await expect(qr).toBeVisible();
    const url = await scanQr(qr);
    expect(url).toMatch(/^https:\/\/verify\.e2e\.test\/qr\/[A-Za-z0-9_-]+$/);

    // Second device (phone on mobile data): opening the link reserves nothing, the button does.
    const phone = await browser.newContext({ ignoreHTTPSErrors: true, locale: "de-CH" });
    const scanPage = await phone.newPage();
    await scanPage.goto(url);
    await scanPage.locator("form button[type=submit]").click();
    const pairingCode = (await scanPage.locator(".pairing-code").textContent())?.trim();
    expect(pairingCode).toMatch(/^[A-Z0-9]{4,6}$/);
    await phone.close();

    // Device in the guest WLAN enters the code.
    await openPortal(page, device);
    await page.locator("#tab-qr").click();
    await page.locator("#qrPairingCode").fill(pairingCode);
    await page.locator("#qr-pairing-form [type=submit]").click();
    await expect(page.locator("#step-3")).toBeVisible({ timeout: 20_000 });
    await expectRouterActivation(device);

    // The admin now shows the QR guest as connected.
    await page.goto("https://admin.e2e.test/");
    await openTab(page, "history");
    await page.locator("[data-history-query]").fill("QR Gast E2E");
    await expect(page.locator("[data-history-list]")).toContainText("QR Gast E2E");
  });
});

test.describe("Revocation end to end", () => {
  test("admin revokes a portal guest; the portal worker removes the router entries", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "changes shared state, runs on desktop only");
    const device = await guestDevice(testInfo);
    await registerViaSms(page, device);
    const login = (await mock("/__mock/state")).active.find((entry) => entry["mac-address"] === device.mac);
    expect(login).toBeTruthy();

    page.on("dialog", (dialog) => dialog.accept());
    await page.goto("https://admin.e2e.test/");
    await openTab(page, "history");
    await page.locator("[data-history-query]").fill(device.name);
    await page.locator("[data-history-list]").getByText(device.name).first().click();
    const tools = page.locator("[data-admin-tools]");
    if (!(await tools.evaluate((element) => element.open ?? true))) await tools.locator("summary").click();
    await page.locator('[data-admin-tool="revoke"]').click();
    await page.locator("[data-access-revocation-button]").click();
    await expect(page.locator("[data-access-revocation-status]")).toContainText(/angefordert|requested|gesperrt|revoked/i);

    await expect.poll(async () => {
      const state = await mock("/__mock/state");
      return { session: state.active.some((entry) => entry["mac-address"] === device.mac),
        user: state.user.some((user) => user.name === login.user) };
    }, { message: "router session and hotspot user removed by the portal worker", timeout: 30_000 })
      .toEqual({ session: false, user: false });
    await page.reload();
    await openTab(page, "history");
    await page.locator("[data-history-query]").fill(device.name);
    await page.locator("[data-history-list]").getByText(device.name).first().click();
    await expect(page.locator("[data-history-detail-view] h2").first()).toContainText(/Widerrufen|Revoked/);
  });
});
