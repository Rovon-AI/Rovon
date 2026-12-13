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

export default defineConfig({
  plugins: [react(), rovonThemeInitPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 3000,
    proxy: {
      "/api": {
        target: BACKEND_URL,
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
