import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "node_modules/**",
    "playwright-report/**",
    "test-results/**",
    "playwright/.cache/**",
  ]),
  {
    rules: {
      // Allow raw <img> for local assets and backend-streamed camera/sprite previews without Next image loader overhead.
      "@next/next/no-img-element": "off",
      // Enforce removal of unused variables while honoring intentional `_` placeholders.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      // Why: Rovon intentionally uses latest-ref sync for 60fps Canvas/Video playback and does not run React Compiler.
      "react-hooks/refs": "off",
      // Why: Rovon uses standard async data-loading effects and modal/drawer draft-reset effects.
      "react-hooks/set-state-in-effect": "off",
    },
  },
]);
