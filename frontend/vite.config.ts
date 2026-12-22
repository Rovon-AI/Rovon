import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { THEME_INIT_SCRIPT } from "./src/lib/themeInitScript.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";
const BACKEND_URL = (process.env.ROVON_BACKEND_URL ?? DEFAULT_BACKEND_URL).replace(/\/+$/, "");

function rovonThemeInitPlugin(): Plugin {
  return {
    name: "rovon-theme-init-script",
    transformIndexHtml(html) {
      return html.replace(
        "<!--ROVON_THEME_INIT_SCRIPT-->",
        `<script>${THEME_INIT_SCRIPT}</script>`,
      );
    },
  };
}

function copyBasePublicInDemoPlugin(): Plugin {
  const basePublic = path.resolve(__dirname, "public");
  const outDir = path.resolve(__dirname, "dist-demo");
  return {
    name: "rovon-copy-base-public-demo",
    apply: "build",
    closeBundle() {
      if (fs.existsSync(basePublic)) {
        fs.cpSync(basePublic, outDir, { recursive: true, force: false });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const isDemo = mode === "demo" || process.env.VITE_DEMO_MODE === "true";

  return {
    plugins: isDemo
      ? [react(), rovonThemeInitPlugin(), copyBasePublicInDemoPlugin()]
      : [react(), rovonThemeInitPlugin()],
    publicDir: isDemo ? path.resolve(__dirname, "demo-assets") : path.resolve(__dirname, "public"),
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "src"),
      },
    },
    server: {
      host: "0.0.0.0",
      port: 3000,
      proxy: isDemo
        ? undefined
        : {
            "/api": {
              target: BACKEND_URL,
              changeOrigin: false,
              timeout: 0,
              proxyTimeout: 0,
            },
          },
    },
    build: {
      outDir: isDemo ? "dist-demo" : "dist",
      emptyOutDir: true,
    },
  };
});
