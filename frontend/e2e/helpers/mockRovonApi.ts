import type { Page } from "@playwright/test";
import { handleProfileRoutes, handlePublicAuthRoutes } from "./mock/authHandlers";
import { handleDatasetAndCurationRoutes } from "./mock/curationHandlers";
import { createInitialMockState, MOCK_USERS } from "./mock/fixtures";
import { handlePresenceAndEventRoutes } from "./mock/presenceHandlers";
import { handleTeamAndStorageRoutes } from "./mock/teamStorageHandlers";
import { fulfillJson, type MockApiOptions, type RouteContext } from "./mock/types";

export { MOCK_USERS, type MockApiOptions };

/**
 * Install a stateful in-memory Rovon API router on a Playwright `Page`.
 *
 * Why: Smoke E2E specs verify end-to-end routing, auth redirects, localStorage
 * preferences, RBAC UI gating, and Studio curation flows deterministically without mutating
 * a shared PostgreSQL database or encoding MP4 fixtures on every run.
 */
export async function installMockRovonApi(page: Page, options: MockApiOptions = {}) {
  const state = createInitialMockState(options);
  const initialLocale = options.initialLocale === undefined ? "ja" : options.initialLocale;
  if (initialLocale !== null) {
    await page.addInitScript((locale) => {
      try {
        if (window.localStorage.getItem("rovon.locale.v1") === null) {
          window.localStorage.setItem("rovon.locale.v1", locale);
        }
      } catch {
        // Ignore storage restrictions in synthetic frames.
      }
    }, initialLocale);
  }

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const ctx: RouteContext = {
      route,
      request,
      url,
      pathname: url.pathname,
      method: request.method().toUpperCase(),
      state,
    };

    if (await handlePublicAuthRoutes(ctx)) return;

    const user = state.currentUser();
    if (!user) {
      await fulfillJson(route, { detail: "Authentication required." }, 401);
      return;
    }

    if (await handleProfileRoutes(ctx, user)) return;
    if (ctx.pathname === "/api/users/me/integrations/huggingface" && ctx.method === "GET") {
      await fulfillJson(route, {
        configured: false,
        token_hint: null,
        hf_username: null,
        updated_at: null,
        env_fallback_available: false,
        needs_reconfiguration: false,
      });
      return;
    }
    if (await handleTeamAndStorageRoutes(ctx, user)) return;
    if (await handleDatasetAndCurationRoutes(ctx, user)) return;
    if (await handlePresenceAndEventRoutes(ctx, user)) return;

    // Media / sprite / telemetry binary warm endpoints are non-critical for smoke tests.
    await route.fulfill({ status: 404, body: "" });
  });

  return state;
}
