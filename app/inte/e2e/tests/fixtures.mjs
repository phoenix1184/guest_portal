import { test as base, expect } from "@playwright/test";

export const MOCKS = process.env.E2E_MOCKS_URL ?? "http://mocks:8080";

/**
 * Every page records console errors, uncaught exceptions and CSP violations; any of them fails the
 * test. CSP violations are captured in the page itself (securitypolicyviolation event), because a
 * blocked script would otherwise only show up as a missing feature.
 */
export const test = base.extend({
  page: async ({ page }, use, testInfo) => {
    const problems = [];
    page.__e2eAllowedConsole = [];
    await page.addInitScript(() => {
      window.__e2eCsp = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__e2eCsp.push(`${event.violatedDirective} ${event.blockedURI || "inline"}`);
      });
    });
    page.on("console", (message) => {
      const text = message.text();
      if (message.type() === "error" && !page.__e2eAllowedConsole.some((pattern) => pattern.test(text))) {
        problems.push(`console: ${text}`);
      }
    });
    page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    await use(page);
    const csp = await page.evaluate(() => window.__e2eCsp ?? []).catch(() => []);
    problems.push(...csp.map((entry) => `csp: ${entry}`));
    if (problems.length) {
      await testInfo.attach("browser-problems", { body: problems.join("\n"), contentType: "text/plain" });
    }
    expect(problems, "browser console errors, page errors or CSP violations").toEqual([]);
  }
});
export { expect };

/** Allows console errors the test provokes on purpose (e.g. the 401 of a wrong password). */
export function allowConsole(page, pattern) {
  page.__e2eAllowedConsole.push(pattern);
}

/** State-changing tests run once (desktop); read-only tests run on desktop and mobile. */
export function desktopOnly(testInfo) {
  test.skip(testInfo.project.name !== "desktop", "changes shared state, runs on desktop only");
}

export async function mock(path, body) {
  const response = await fetch(MOCKS + path, body === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`mock ${path}: HTTP ${response.status}`);
  return response.json();
}

/** Opens a main tab of the dashboard and waits until its panel is shown. */
export async function openTab(page, name) {
  const tab = page.locator(`#tab-${name}`);
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(`#panel-${name}`)).toBeVisible();
}
