import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("changes username with password confirmation, persists across reload, and allows sign-in with new username", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/settings?section=account");
  await expect(page.getByRole("heading", { name: "ユーザー名の変更" })).toBeVisible();

  await page.locator("#settings-username").fill("aliceNew");
  await page.getByRole("button", { name: "ユーザー名を変更" }).click();

  const dialog = page.getByRole("dialog", { name: "ユーザー名を変更しますか？" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("@alice01");
  await expect(dialog).toContainText("@aliceNew");

  // Wrong password stays inside dialog and displays translated error alert.
  await dialog.locator("#change-username-password").fill("WrongPass99");
  await dialog.getByRole("button", { name: "ユーザー名を変更する" }).click();
  await expect(dialog.getByRole("alert")).toContainText("現在のパスワードが正しくありません");

  // Correct password updates username and keeps session & display_name intact.
  await dialog.locator("#change-username-password").fill("TestPass123");
  await dialog.getByRole("button", { name: "ユーザー名を変更する" }).click();
  await expect(dialog).toHaveCount(0);

  await expect(page.getByRole("status")).toContainText("ユーザー名を @aliceNew に変更しました");
  await expect(page.getByText("@aliceNew").first()).toBeVisible();

  await page.reload();
  await expect(page.locator("#settings-username")).toHaveValue("aliceNew");
  await expect(page.getByText("@aliceNew").first()).toBeVisible();

  // Sign out and sign back in with the new username.
  await page.getByRole("link", { name: "ワークスペースに戻る" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.locator("#rovon-login-username").fill("aliceNew");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/home$/);
});

test("validates and updates password, keeps current session, and signs in with the new password", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/settings?section=account");
  await expect(page.getByRole("heading", { name: "パスワード変更" })).toBeVisible();

  // Mismatch client validation
  await page.locator("#settings-current-pw").fill("TestPass123");
  await page.locator("#settings-new-pw").fill("NewPass456");
  await page.locator("#settings-confirm-pw").fill("OtherPass456");
  await page.getByRole("button", { name: "パスワードを更新" }).click();
  await expect(page.getByRole("alert")).toContainText("新しいパスワード（確認）が一致していません");

  // Wrong current password API guard
  await page.locator("#settings-current-pw").fill("WrongPass99");
  await page.locator("#settings-confirm-pw").fill("NewPass456");
  await page.getByRole("button", { name: "パスワードを更新" }).click();
  await expect(page.getByRole("alert")).toContainText("現在のパスワードが正しくありません");

  // Successful update clears inputs and shows revoked session count notice
  await page.locator("#settings-current-pw").fill("TestPass123");
  await page.getByRole("button", { name: "パスワードを更新" }).click();
  await expect(page.getByRole("status")).toContainText("他の端末・ブラウザのセッション（1 件）を無効化しました");
  await expect(page.locator("#settings-current-pw")).toHaveValue("");
  await expect(page.locator("#settings-new-pw")).toHaveValue("");
  await expect(page.locator("#settings-confirm-pw")).toHaveValue("");

  // Sign out, verify old password fails and new password succeeds
  await page.getByRole("link", { name: "ワークスペースに戻る" }).click();
  await expect(page).toHaveURL(/\/home$/);
  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.locator("#rovon-login-username").fill("alice01");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();
  await expect(page.getByText("名前またはパスワードが正しくありません")).toBeVisible();

  await page.locator("#rovon-login-password").fill("NewPass456");
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/home$/);
});
