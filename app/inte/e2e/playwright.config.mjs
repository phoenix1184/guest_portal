import { defineConfig, devices } from "@playwright/test";

// One worker: all tests share one seeded database and one router double.
export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  reporter: [
    ["list"],
    ["html", { outputFolder: "results/html", open: "never" }],
    ["json", { outputFile: "results/results.json" }]
  ],
  outputDir: "results/artifacts",
  use: {
    baseURL: "https://admin.e2e.test",
    ignoreHTTPSErrors: true,          // throw-away certificate of the test proxy
    locale: "de-CH",
    timezoneId: "Europe/Zurich",
    screenshot: "only-on-failure",
    trace: "retain-on-failure"
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } }
  ]
});
