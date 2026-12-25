import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

const SAMPLE_TOKEN = "T".repeat(43);

test("manages invite links (create, re-copy, revoke, history) and blacklist bans", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  let invites: Array<{
    id: string;
    team_id: string;
    role: "viewer" | "editor";
    label: string | null;
    token_hint: string;
    max_uses: number | null;
    use_count: number;
    status: "active" | "expired" | "exhausted" | "revoked";
    can_copy: boolean;
    expires_at: string | null;
    last_used_at: string | null;
    revoked_at: string | null;
    created_by_username: string | null;
    created_at: string;
  }> = [];

  let bans: Array<{
    team_id: string;
    user_id: string;
    username: string;
    display_name: string;
    avatar_url: string | null;
    reason: string | null;
    banned_by_username: string | null;
    created_at: string;
  }> = [];

  await page.route("**/api/teams/team-shared-lab/invites**", async (route) => {
    const req = route.request();
    const url = req.url();
    if (req.method() === "GET") {
      await route.fulfill({ json: invites });
      return;
    }
    if (req.method() === "POST" && url.endsWith("/link")) {
      await route.fulfill({
        json: {
          invite_id: "inv-1",
          token: SAMPLE_TOKEN,
          invite_path: `/invites#${SAMPLE_TOKEN}`,
          invite_url: null,
        },
      });
      return;
    }
    if (req.method() === "POST") {
      const payload = req.postDataJSON() as {
        role: "viewer" | "editor";
        max_uses: number | null;
        label?: string | null;
      };
      const created = {
        id: "inv-1",
        team_id: "team-shared-lab",
        role: payload.role,
        label: payload.label ?? null,
        token_hint: SAMPLE_TOKEN.slice(-4),
        max_uses: payload.max_uses,
        use_count: 0,
        status: "active" as const,
        can_copy: true,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
        created_by_username: "alice01",
        created_at: "2026-12-25T07:00:00Z",
      };
      invites = [created];
      await route.fulfill({
        status: 201,
        json: {
          invite: created,
          token: SAMPLE_TOKEN,
          invite_path: `/invites#${SAMPLE_TOKEN}`,
          invite_url: null,
        },
      });
      return;
    }
    if (req.method() === "DELETE") {
      invites = invites.map((inv) => ({
        ...inv,
        status: "revoked" as const,
        can_copy: false,
        revoked_at: "2026-12-25T07:05:00Z",
      }));
      await route.fulfill({
        json: { ok: true, invite: invites[0] },
      });
      return;
    }
    await route.continue();
  });

  await page.route("**/api/teams/team-shared-lab/bans**", async (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      await route.fulfill({ json: bans });
      return;
    }
    if (req.method() === "POST") {
      const payload = req.postDataJSON() as { username?: string; reason?: string | null };
      const created = {
        team_id: "team-shared-lab",
        user_id: "user-bob",
        username: payload.username ?? "bob01",
        display_name: "Bob",
        avatar_url: null,
        reason: payload.reason ?? null,
        banned_by_username: "alice01",
        created_at: "2026-12-25T07:10:00Z",
      };
      bans = [created];
      await route.fulfill({ status: 201, json: created });
      return;
    }
    if (req.method() === "DELETE") {
      bans = [];
      await route.fulfill({
        json: { ok: true, team_id: "team-shared-lab", user_id: "user-bob" },
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/teams/team-shared-lab");
  await expect(page.getByRole("heading", { name: "Robotics Lab" })).toBeVisible();

  // Create invite link
  await page.getByRole("button", { name: "招待リンクを作成" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("例: インターン招待用").fill("Intern Link");
  await dialog.getByRole("button", { name: "リンクを作成" }).click();
  await expect(dialog.getByLabel("Invite link URL")).toHaveValue(
    new RegExp(`/invites#${SAMPLE_TOKEN}$`),
  );
  await dialog.getByRole("button", { name: "閉じる" }).click();

  // Verify invite row appears and can be revoked + shown via inactive history toggle
  const inviteRow = page.locator("tbody tr", { hasText: "Intern Link" });
  await expect(inviteRow).toBeVisible();
  await inviteRow.getByRole("button", { name: "失効" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "失効" }).click();
  await expect(inviteRow).toHaveCount(0);

  await page.getByLabel("失効・期限切れ履歴を表示").check();
  await expect(page.locator("tbody tr", { hasText: "Intern Link" })).toBeVisible();
  await expect(page.getByText("失効済み")).toBeVisible();

  // Ban and unban user via Blacklist section
  await page.getByPlaceholder("Ban する Username...").fill("bob01");
  await page.getByPlaceholder("理由（任意）").fill("Spam");
  await page.getByRole("button", { name: "Ban", exact: true }).click();
  const banRow = page.locator("tbody tr", { hasText: "@bob01" });
  await expect(banRow).toBeVisible();
  await banRow.getByRole("button", { name: "解除" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "解除" }).click();
  await expect(banRow).toHaveCount(0);
});

test("previews invite unauthenticated, redirects to login without token in query, and joins on explicit POST", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: null });
  let authenticated = false;
  let acceptCalled = false;

  await page.route("**/api/invites/preview", async (route) => {
    const body = route.request().postDataJSON() as { token: string };
    expect(body.token).toBe(SAMPLE_TOKEN);
    await route.fulfill({
      json: {
        team_name: "Robotics Lab",
        role: "editor",
        expires_at: null,
        authenticated,
        already_member: false,
        is_dev_account: false,
      },
    });
  });

  await page.route("**/api/invites/accept", async (route) => {
    acceptCalled = true;
    const body = route.request().postDataJSON() as { token: string };
    expect(body.token).toBe(SAMPLE_TOKEN);
    await route.fulfill({
      json: {
        ok: true,
        team_id: "team-shared-lab",
        team_name: "Robotics Lab",
        role: "editor",
        already_member: false,
      },
    });
  });

  await page.goto(`/invites#${SAMPLE_TOKEN}`);
  await expect(page.getByRole("heading", { name: "Robotics Lab" })).toBeVisible();
  // Token must be stripped from URL hash immediately
  expect(page.url()).not.toContain(SAMPLE_TOKEN);

  await page.getByRole("button", { name: "ログインして参加" }).click();
  await expect(page).toHaveURL(/\/login\?next=%2Finvites$/);
  // Token must NEVER appear in the /login URL query
  expect(page.url()).not.toContain(SAMPLE_TOKEN);

  authenticated = true;
  await page.locator("#rovon-login-username").fill("alice01");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();

  await expect(page).toHaveURL(/\/invites$/);
  await expect(page.getByRole("button", { name: "チームに参加する" })).toBeVisible();
  expect(acceptCalled).toBe(false);

  await page.getByRole("button", { name: "チームに参加する" }).click();
  await expect(page).toHaveURL(/\/teams\/team-shared-lab$/);
  expect(acceptCalled).toBe(true);
});
