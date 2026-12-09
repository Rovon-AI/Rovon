import type { NextConfig } from "next";

const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";

const BACKEND_URL = (
  process.env.TICKLAB_BACKEND_URL ?? DEFAULT_BACKEND_URL
).replace(/\/+$/, "");

const PROXY_TIMEOUT_MS = 300_000;

const DEFAULT_ALLOWED_DEV_ORIGINS = ["127.0.0.1", "localhost"];

const EXTRA_DEV_ORIGINS = (process.env.TICKLAB_ALLOWED_DEV_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: Array.from(
    new Set([...DEFAULT_ALLOWED_DEV_ORIGINS, ...EXTRA_DEV_ORIGINS]),
  ),
  experimental: {
    proxyClientMaxBodySize: "2gb",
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
