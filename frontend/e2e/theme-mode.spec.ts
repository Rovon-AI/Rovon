import { expect, test } from "@playwright/test";
import { installMockTickLabApi } from "./helpers/mockTickLabApi";

test("supports Sync with system, Dark, and Light themes with persistence across reload", async ({
  page,
}) => {
  await installMockTickLabApi(page, { initialUser: "alice01" });

  // 1) Default "system" mode follows OS dark preference immediately.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/settings?section=appearance");

  const systemButton = page.getByRole("button", { name: /システムと同期/ });
  const lightButton = page.getByRole("button", { name: /ライト/ });
  const darkButton = page.getByRole("button", { name: /ダーク/ });

  await expect(systemButton).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  // Neither Sync with system nor Dark should carry the unimplemented badge anymore.
  await expect(systemButton.getByText("未実装")).toHaveCount(0);
  await expect(darkButton.getByText("未実装")).toHaveCount(0);

  // 2) Live OS switch to light updates the active theme automatically while in "system" mode.
  await page.emulateMedia({ colorScheme: "light" });
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // 3) Explicit Dark mode overrides light OS and persists across reload and navigation to Studio.
  await darkButton.click();
  await expect(darkButton).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);

  await page.reload();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("so101_pick_cube")).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);

  // 4) Explicit Light mode overrides dark OS.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/settings?section=appearance");
  await lightButton.click();
  await expect(lightButton).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});
