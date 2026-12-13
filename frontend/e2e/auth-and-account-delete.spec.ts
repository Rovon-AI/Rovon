import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("registers a new user on /login, verifies client password validation, and signs out cleanly", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: null });

  await page.goto("/login");
  await page.getByRole("button", { name: "アカウント作成はこちら" }).click();

  await page.locator("#rovon-reg-username").fill("charlie01");
  await page.locator("#rovon-reg-password").fill("abc");
  await page.locator("#rovon-reg-confirm-password").fill("abc");
  await page.getByRole("button", { name: "アカウントを作成" }).click();

  // Client-side validation rejects too-short passwords without leaving /login.
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText(/5〜20文字/)).toBeVisible();

  await page.locator("#rovon-reg-password").fill("TestPass123");
  await page.locator("#rovon-reg-confirm-password").fill("TestPass123");
  await page.getByRole("button", { name: "アカウントを作成" }).click();

  await expect(page).toHaveURL(/\/home$/);
  await page.getByRole("button", { name: /charlie01/ }).click();
  await page.getByRole("button", { name: "ログアウト" }).click();

  await expect(page).toHaveURL(/\/login/);
});

test("enforces owned shared-team blocker for Alice and completes 2-step deletion with wrong-password guard for Bob", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/settings?section=account");
  await expect(page.getByText("Robotics Lab")).toBeVisible();
  const aliceDeleteBtn = page.getByRole("button", { name: "アカウントを削除" });
  await expect(aliceDeleteBtn).toBeDisabled();

  // Switch to Bob (who owns no shared teams).
  await installMockRovonApi(page, { initialUser: "bob01" });
  await page.goto("/settings?section=account");
  const bobDeleteBtn = page.getByRole("button", { name: "アカウントを削除" });
  await expect(bobDeleteBtn).toBeEnabled();
  await bobDeleteBtn.click();

  // Step 1 confirmation dialog
  await expect(
    page.getByRole("heading", { name: /アカウントを削除しますか？（ステップ 1 \/ 2）/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "理解しました、次へ進む" }).click();

  // Step 2: wrong password returns an error alert and stays inside the dialog.
  const passwordInput = page.locator("#delete-account-password");
  await passwordInput.fill("WrongPass99");
  await page.getByRole("button", { name: "アカウントを完全に削除する" }).click();
  await expect(page.getByRole("alert")).toContainText("現在のパスワードが正しくありません");

  // Correct password deletes the account and redirects to /login.
  await passwordInput.fill("TestPass123");
  await page.getByRole("button", { name: "アカウントを完全に削除する" }).click();
  await expect(page).toHaveURL(/\/login/);
});
