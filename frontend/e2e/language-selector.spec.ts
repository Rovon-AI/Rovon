import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("switches language via globe popover on /login and Language & Region in /settings without topbar toggle", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: null, initialLocale: null });

  // 1) Pre-auth /login: defaults to EN; globe popover switches to JA and back to EN.
  await page.goto("/login");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const enGlobeTrigger = page.getByRole("button", { name: "Language" });
  await expect(enGlobeTrigger).toContainText("EN");
  await enGlobeTrigger.click();

  const jaPopoverOption = page.getByRole("button", { name: "日本語" });
  await expect(jaPopoverOption).toBeVisible();
  await jaPopoverOption.click();

  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  const globeTrigger = page.getByRole("button", { name: "言語 / Language" });
  await expect(globeTrigger).toContainText("JA");
  await globeTrigger.click();

  const enPopoverOption = page.getByRole("button", { name: "English" });
  await expect(enPopoverOption).toBeVisible();
  await expect(enPopoverOption.locator("svg")).toHaveCount(1);
  await enPopoverOption.click();

  await expect(page.getByRole("button", { name: "Language" })).toContainText("EN");
  await expect(page.getByRole("heading", { name: "Sign In" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // 2) Sign in and verify post-login header has no JA/EN toggle and account menu has no language picker.
  await page.locator("#rovon-login-username").fill("alice01");
  await page.locator("#rovon-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/home$/);

  await expect(page.locator("header button", { hasText: /^(JA|EN)$/ })).toHaveCount(0);

  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await expect(page.getByText("Language", { exact: true })).toHaveCount(0);

  // Navigate to Settings from account menu.
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  await expect(page.locator("header button", { hasText: /^(JA|EN)$/ })).toHaveCount(0);

  // 3) Open Language & Region section and verify pinned selection + aligned language list.
  await page.getByRole("button", { name: "Language & Region" }).click();
  await expect(page).toHaveURL(/\/settings\?section=language$/);

  await expect(page.getByText("Current language")).toBeVisible();
  await expect(page.getByText("Selected", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Available languages")).toBeVisible();

  const jaOption = page.getByRole("button", { name: /日本語/ });
  const enOption = page.getByRole("button", { name: /English/ });
  await expect(jaOption).toBeVisible();
  await expect(enOption).toBeVisible();
  await expect(jaOption.locator("svg").first()).toBeVisible();
  await expect(enOption.locator("svg").first()).toBeVisible();
  await expect(enOption).toHaveAttribute("aria-pressed", "true");

  // Verify English names ("Japanese" and "English") align in the same vertical column.
  const jaEnglishBox = await jaOption.locator("span").nth(1).boundingBox();
  const enEnglishBox = await enOption.locator("span").nth(1).boundingBox();
  expect(jaEnglishBox).not.toBeNull();
  expect(enEnglishBox).not.toBeNull();
  expect(Math.abs(jaEnglishBox!.x - enEnglishBox!.x)).toBeLessThanOrEqual(1);

  // 4) Switch back to 日本語 and verify persistence across reload.
  await jaOption.click();
  await expect(page.getByRole("heading", { name: "表示言語" })).toBeVisible();
  await expect(page.getByText("現在選択中の言語")).toBeVisible();
  await expect(page.getByText("選択中", { exact: true })).toHaveCount(0);
  await expect(jaOption).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");

  await page.reload();
  await expect(page.getByRole("heading", { name: "表示言語" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");

  // 5) Appearance section no longer contains the old Language block.
  await page.getByRole("button", { name: "外観・レイアウト" }).click();
  await expect(page.getByRole("heading", { name: "表示言語" })).toHaveCount(0);
});
