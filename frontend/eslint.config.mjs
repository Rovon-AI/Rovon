import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "dist/**",
    "dist-demo/**",
    "node_modules/**",
    "playwright-report/**",
    "test-results/**",
    "playwright/.cache/**",
  ]),
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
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
      // Why: shadcn/ui primitives and context providers export helper utilities alongside components.
      "react-refresh/only-export-components": "off",
    },
  },
]);
