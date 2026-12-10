import os from "node:os";
import type { NextConfig } from "next";

const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";

const BACKEND_URL = (
  process.env.TICKLAB_BACKEND_URL ?? DEFAULT_BACKEND_URL
).replace(/\/+$/, "");

const PROXY_TIMEOUT_MS = 300_000;

const DEFAULT_ALLOWED_DEV_ORIGINS = ["127.0.0.1", "localhost"];

function getLocalDevOrigins(): string[] {
  // Why: Next.js 16 blocks `/_next/*` dev chunks (leaving the SSR auth-check spinner frozen)
  // when accessed over a LAN IP unless the host's own interface addresses are in allowedDevOrigins.
  const origins = new Set<string>();
  const hostname = os.hostname().trim();
  if (hostname) {
    origins.add(hostname);
  }
  for (const entries of Object.values(os.networkInterfaces())) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.family === "IPv4" && entry.address) {
        origins.add(entry.address);
      }
    }
  }
  return Array.from(origins);
}

const EXTRA_DEV_ORIGINS = (process.env.TICKLAB_ALLOWED_DEV_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: Array.from(
    new Set([
      ...DEFAULT_ALLOWED_DEV_ORIGINS,
      ...getLocalDevOrigins(),
      ...EXTRA_DEV_ORIGINS,
    ]),
  ),
  experimental: {
    // Why: `/api/datasets/import` uses a dedicated streaming Pages API handler
    // (`src/pages/api/datasets/import.ts`) with `req.pipe()` backpressure so large ZIPs
    // never enter Next.js external rewrite `cloneBodyStream()` RAM buffering.
    proxyTimeout: PROXY_TIMEOUT_MS,
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${BACKEND_URL}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
