import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("displays team-scoped storage metrics, clears selective cache, and clears per-team cache", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/settings?section=storage");
  await expect(page.getByRole("heading", { name: "ストレージとキャッシュ" })).toBeVisible();

  // Volume summary and managed/linked counts
  await expect(page.getByText("350.00 GB")).toBeVisible();
  await expect(page.getByText("184.0 MB")).toBeVisible();
  await expect(page.getByText("実体 3 件")).toBeVisible();
  await expect(page.getByText("リンク 1 件（容量集計外）")).toBeVisible();

  // Team breakdown rows for Alice Personal and Robotics Lab
  const personalRow = page.locator("tbody tr", { hasText: "Alice Personal" });
  const sharedRow = page.locator("tbody tr", { hasText: "Robotics Lab" });
  await expect(personalRow).toContainText("120.0 MB");
  await expect(sharedRow).toContainText("64.0 MB");
  await expect(sharedRow).toContainText("うちリンク 1 件");

  // Select "WebP スプライトキャッシュのみ" and confirm dialog
  await page.getByRole("radio", { name: /WebP スプライトキャッシュのみ/ }).click();
  await page.getByRole("button", { name: "キャッシュを削除" }).click();

  const dialog = page.getByRole("dialog", { name: "プレビューキャッシュを削除しますか？" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("7.0 MB（13 ファイル）");
  await dialog.getByRole("button", { name: "削除を実行" }).click();
  await expect(dialog).toHaveCount(0);

  await expect(page.getByRole("status")).toContainText("7.0 MB（13 ファイル / 2 チーム）");
  await expect(personalRow).toContainText("0 B");
  await expect(personalRow).toContainText("2.0 MB");
  await expect(sharedRow).toContainText("1.0 MB");

  // Per-team clear on Robotics Lab clears its remaining TLB1 cache while leaving Alice Personal untouched
  await sharedRow.getByRole("button", { name: "クリア" }).click();
  const teamDialog = page.getByRole("dialog", { name: "プレビューキャッシュを削除しますか？" });
  await expect(teamDialog).toContainText("対象チーム: Robotics Lab");
  await expect(teamDialog).toContainText("1.0 MB（2 ファイル）");
  await teamDialog.getByRole("button", { name: "削除を実行" }).click();
  await expect(teamDialog).toHaveCount(0);

  await expect(page.getByRole("status")).toContainText("1.0 MB（2 ファイル / 1 チーム）");
  await expect(personalRow).toContainText("2.0 MB");
});

test("treats viewer-only shared teams as read-only while allowing personal team cache clear", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  // Add bob01 as viewer to Robotics Lab, then switch session to bob01
  await page.goto("/teams/team-shared-lab");
  await page.getByPlaceholder("既存ユーザー名を入力").fill("bob01");
  await page.getByLabel("Member role").selectOption("viewer");
  await page.getByRole("button", { name: "追加" }).click();
  await expect(page.locator("tbody tr", { hasText: "@bob01" })).toBeVisible();

  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.locator("#rovon-login-username").fill("bob01");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/(home|teams\/team-shared-lab)$/);

  await page.goto("/settings?section=storage");
  await expect(page.getByRole("heading", { name: "ストレージとキャッシュ" })).toBeVisible();

  const bobPersonalRow = page.locator("tbody tr", { hasText: "Bob Personal" });
  const labViewerRow = page.locator("tbody tr", { hasText: "Robotics Lab" });
  await expect(bobPersonalRow.getByRole("button", { name: "クリア" })).toBeVisible();
  await expect(labViewerRow).toContainText("閲覧のみ");
  await expect(labViewerRow.getByRole("button", { name: "クリア" })).toHaveCount(0);
});
