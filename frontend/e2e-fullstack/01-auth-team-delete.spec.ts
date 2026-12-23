import { expect, test } from "@playwright/test";

test("registers against real PostgreSQL, enforces owned-team deletion blocker, deletes team, deletes account, and rejects deleted credentials", async ({
  page,
}) => {
  const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 100)}`;
  const username = `fsauth${suffix}`;
  const password = "FsPass123";
  const teamName = `Team${suffix}`;
  let deleted = false;

  try {
    await page.addInitScript(() => {
      if (window.localStorage.getItem("rovon.locale.v1") === null) {
        window.localStorage.setItem("rovon.locale.v1", "ja");
      }
    });
    // 1) Register via /login UI
    await page.goto("/login");
    await page.getByRole("button", { name: "アカウント作成はこちら" }).click();
    await page.locator("#rovon-reg-username").fill(username);
    await page.locator("#rovon-reg-password").fill(password);
    await page.locator("#rovon-reg-confirm-password").fill(password);
    await page.getByRole("button", { name: "アカウントを作成" }).click();
    await expect(page).toHaveURL(/\/home$/);

    // 2) Create a shared team via /teams -> General tab
    await page.goto("/teams");
    await expect(page).toHaveURL(/\/teams\/[^/]+$/);
    await page.getByRole("tab", { name: "General" }).click();
    await page.getByPlaceholder("例: Robotics Lab").fill(teamName);
    await page.getByRole("button", { name: "チームを作成" }).click();

    // Switching to the newly created team or verifying its name appears in selector
    const teamSelector = page.getByLabel("Team selector");
    await expect(teamSelector).toContainText(teamName);
    const sharedTeamValue = await teamSelector.evaluate((el, target) => {
      const select = el as HTMLSelectElement;
      const opt = Array.from(select.options).find((o) => o.text.includes(target));
      return opt?.value ?? "";
    }, teamName);
    expect(sharedTeamValue).not.toBe("");

    // 3) Verify owned shared team blocks account deletion in /settings?section=account
    await page.goto("/settings?section=account");
    await expect(page.getByText(teamName)).toBeVisible();
    await expect(page.getByRole("button", { name: "アカウントを削除" })).toBeDisabled();

    // 4) Navigate to the shared team General tab and delete the empty shared team
    await page.goto(`/teams/${encodeURIComponent(sharedTeamValue)}`);
    await page.getByRole("tab", { name: "General" }).click();
    await page.getByRole("button", { name: "このチームを削除" }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "このチームを削除" })
      .click();
    await expect(teamSelector).not.toContainText(teamName);

    // 5) Return to Account settings and physically delete the user account
    await page.goto("/settings?section=account");
    const deleteAccountBtn = page.getByRole("button", { name: "アカウントを削除" });
    await expect(deleteAccountBtn).toBeEnabled();
    await deleteAccountBtn.click();

    await expect(
      page.getByRole("heading", { name: /アカウント削除の確認（ステップ 1 \/ 2）/ }),
    ).toBeVisible();
    await page.getByRole("button", { name: "注意事項に同意して次へ" }).click();

    await page.locator("#delete-account-password").fill(password);
    await page.getByRole("button", { name: "アカウントを完全に削除する" }).click();
    await expect(page).toHaveURL(/\/login/);
    deleted = true;

    // 6) Deleted user can no longer sign in
    await page.locator("#rovon-login-username").fill(username);
    await page.locator("#rovon-login-password").fill(password);
    await page.getByRole("button", { name: "ログイン", exact: true }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByText("名前またはパスワードが正しくありません")).toBeVisible();
  } finally {
    if (!deleted) {
      await page
        .evaluate(async (pw) => {
          await fetch("/api/auth/delete-account", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: pw }),
          });
        }, password)
        .catch(() => {});
    }
  }
});
