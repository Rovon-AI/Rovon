import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("adds member, updates granular permission in drawer, and enforces read-only UI for Viewer", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/teams/team-shared-lab");
  await expect(page.getByRole("heading", { name: "Robotics Lab" })).toBeVisible();

  // Add bob01 as Viewer.
  await page.getByPlaceholder("既存ユーザー名を入力").fill("bob01");
  await page.getByLabel("Member role").selectOption("viewer");
  await page.getByRole("button", { name: "追加" }).click();

  const bobRow = page.locator("tbody tr", { hasText: "@bob01" });
  await expect(bobRow).toBeVisible();

  // Open the right-side permission drawer for bob01 and enable ZIP Export override.
  await bobRow.getByRole("button", { name: "権限詳細" }).click();
  const drawer = page.getByRole("dialog", { name: "メンバー権限詳細" });
  await expect(drawer).toBeVisible();

  const exportRow = drawer.locator("label", { hasText: "ZIP エクスポート" });
  await exportRow.getByRole("switch").click();
  await drawer.getByRole("button", { name: "保存" }).click();

  await expect(drawer).toBeHidden();
  await expect(bobRow.getByText("+1 上書き")).toBeVisible();

  // Log out as Owner and sign in as Viewer (bob01).
  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.locator("#rovon-login-username").fill("bob01");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();

  // After signing back in, WorkspaceShell's ?next= redirect returns directly to the shared team
  // (or navigate explicitly if landed on /home).
  await expect(page).toHaveURL(/\/(home|teams\/team-shared-lab)$/);
  if (!page.url().endsWith("/teams/team-shared-lab")) {
    await page.goto("/teams/team-shared-lab");
  }

  // Confirm read-only controls as Viewer.
  await expect(page.getByRole("heading", { name: "Robotics Lab" })).toBeVisible();
  await expect(page.getByText("閲覧専用").first()).toBeVisible();
  await expect(page.getByPlaceholder("既存ユーザー名を入力")).toHaveCount(0);

  const viewerBobRow = page.locator("tbody tr", { hasText: "@bob01" });
  await viewerBobRow.getByRole("button", { name: "権限詳細" }).click();
  const viewerDrawer = page.getByRole("dialog", { name: "メンバー権限詳細" });
  await expect(viewerDrawer).toBeVisible();
  await expect(viewerDrawer.getByRole("button", { name: "保存" })).toHaveCount(0);
  await viewerDrawer.getByRole("button", { name: "キャンセル" }).click();

  // Opening a dataset in the shared team shows Read-only mode and disables editing.
  await page.goto("/datasets/ds-shared");
  await expect(page.getByText("shared_lab_eval")).toBeVisible();
  await expect(page.getByText("閲覧専用").first()).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();
  await expect(
    page.getByText("Read-only permission: curation edits are disabled for your role."),
  ).toBeVisible();
  await expect(page.getByPlaceholder("Enter task instruction...")).toBeDisabled();
});
