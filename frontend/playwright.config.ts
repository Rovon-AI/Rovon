import fs from "node:fs";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const E2E_PORT = Number(process.env.PLAYWRIGHT_PORT ?? 3100);
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${E2E_PORT}`;
const HAS_PROD_BUILD = fs.existsSync(path.join(process.cwd(), "dist", "index.html"));
// Why: Serve the built Vite SPA output via `vite preview` when present (and always in CI)
// for fast, deterministic startup, falling back to `vite dev` before a production build.
const DEFAULT_SERVER_CMD =
  process.env.CI || HAS_PROD_BUILD
    ? `npm run preview -- --host 127.0.0.1 --port ${E2E_PORT} --strictPort`
    : `npm run dev -- --host 127.0.0.1 --port ${E2E_PORT} --strictPort`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : undefined,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  timeout: 30_000,
  expect: {
    timeout: 10_000,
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
  webServer: {
    command: process.env.PLAYWRIGHT_WEB_SERVER_CMD ?? DEFAULT_SERVER_CMD,
    url: `${BASE_URL}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
