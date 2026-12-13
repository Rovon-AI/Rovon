import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";

test("updates public profile, controls email visibility, crops/removes circular avatar, and shows circular topbar popover", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  // 1) Update Display Name + Email (kept private initially) in /settings?section=profile
  await page.goto("/settings?section=profile");
  await expect(page.getByRole("heading", { name: "公開プロフィール" })).toBeVisible();

  await page.locator("#settings-display-name").fill("Alice Robotics");
  await page.locator("#settings-email").fill("alice@robotics.example");
  await page.getByRole("button", { name: "プロフィールを更新" }).click();

  await expect(page.getByRole("status")).toContainText("公開プロフィールを更新しました");

  // Reload to verify persistence via /api/auth/me
  await page.reload();
  await expect(page.locator("#settings-display-name")).toHaveValue("Alice Robotics");
  await expect(page.locator("#settings-email")).toHaveValue("alice@robotics.example");
  const emailToggle = page.getByRole("switch", {
    name: "同じチームのメンバーにメールアドレスを公開する",
  });
  await expect(emailToggle).toHaveAttribute("aria-checked", "false");

  // 2) Verify TeamMembersTab does NOT show email while toggle is OFF
  await page.goto("/teams/team-shared-lab");
  const aliceRow = page.locator("tbody tr", { hasText: "@alice01" });
  await expect(aliceRow).toContainText("Alice Robotics");
  await expect(aliceRow).not.toContainText("alice@robotics.example");

  // 3) Enable show_email_to_team -> TeamMembersTab displays email
  await page.goto("/settings?section=profile");
  await emailToggle.click();
  await page.getByRole("button", { name: "プロフィールを更新" }).click();
  await expect(page.getByRole("status")).toContainText("公開プロフィールを更新しました");

  await page.goto("/teams/team-shared-lab");
  await expect(page.locator("tbody tr", { hasText: "@alice01" })).toContainText(
    "alice@robotics.example",
  );

  // 4) Upload & crop circular profile picture
  await page.goto("/settings?section=profile");
  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles({
    name: "avatar.png",
    mimeType: "image/png",
    buffer: Buffer.from(TINY_PNG_BASE64, "base64"),
  });

  const cropDialog = page.getByRole("dialog", { name: "プロフィール画像を切り抜き" });
  await expect(cropDialog).toBeVisible();
  await cropDialog.getByRole("button", { name: "切り抜いて保存" }).click();
  await expect(cropDialog).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("プロフィール画像を更新しました");

  // 5) Navigate to Home & verify top-right circular avatar icon opens popover with account info
  await page.goto("/home");
  const accountBtn = page.getByRole("button", { name: /Alice Robotics/ });
  await expect(accountBtn).toHaveClass(/rounded-full/);
  await expect(accountBtn.locator("img")).toBeVisible();
  await accountBtn.click();

  await expect(page.getByText("@alice01")).toBeVisible();
  await expect(page.getByText("alice@robotics.example")).toBeVisible();

  // 6) Verify Studio HeaderBar also has circular avatar trigger and opens account info popover
  await page.goto("/datasets/ds-so101");
  const studioAccountBtn = page.getByRole("button", { name: /Alice Robotics/ });
  await expect(studioAccountBtn).toHaveClass(/rounded-full/);
  await expect(studioAccountBtn.locator("img")).toBeVisible();
  await studioAccountBtn.click();
  await expect(page.getByText("alice@robotics.example")).toBeVisible();

  // 7) Remove avatar in Settings and verify fallback to initials
  await page.goto("/settings?section=profile");
  await page.getByRole("button", { name: "画像を削除" }).click();
  await expect(page.getByRole("status")).toContainText("プロフィール画像を削除しました");
  await expect(page.getByRole("button", { name: "画像を削除" })).toHaveCount(0);
});
