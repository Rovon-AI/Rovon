import type { NextConfig } from "next";

const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";

const BACKEND_URL = (
  process.env.TICKLAB_BACKEND_URL ?? DEFAULT_BACKEND_URL
).replace(/\/+$/, "");

const nextConfig: NextConfig = {
  reactStrictMode: true,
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
