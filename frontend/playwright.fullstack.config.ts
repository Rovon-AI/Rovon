import { defineConfig, devices } from "@playwright/test";

const FULLSTACK_PORT = Number(process.env.PLAYWRIGHT_FULLSTACK_PORT ?? 8101);
const BASE_URL = process.env.PLAYWRIGHT_FULLSTACK_BASE_URL ?? `http://127.0.0.1:${FULLSTACK_PORT}`;

export default defineConfig({
  testDir: "./e2e-fullstack",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  use: {
    baseURL: BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
