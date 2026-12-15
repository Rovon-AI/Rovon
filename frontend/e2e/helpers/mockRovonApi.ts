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
    if (await handleTeamAndStorageRoutes(ctx, user)) return;
    if (await handleDatasetAndCurationRoutes(ctx, user)) return;
    if (await handlePresenceAndEventRoutes(ctx, user)) return;

    // Media / sprite / telemetry binary warm endpoints are non-critical for smoke tests.
    await route.fulfill({ status: 404, body: "" });
  });

  return state;
}
