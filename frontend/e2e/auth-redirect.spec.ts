import { expect, test } from "@playwright/test";
import { installMockTickLabApi } from "./helpers/mockTickLabApi";

test("redirects unauthenticated /datasets to /login?next=%2Fdatasets and returns after login", async ({
  page,
}) => {
  await installMockTickLabApi(page, { initialUser: null });

  await page.goto("/datasets");

  // Unauthenticated access redirects to /login preserving the original path in `next`.
  await expect(page).toHaveURL(/\/login\?next=%2Fdatasets$/);

  await page.locator("#ticklab-login-username").fill("alice01");
  await page.locator("#ticklab-login-password").fill("TestPass123");
  await page.locator('button[type="submit"]').click();

  // After signing in, user returns directly to /datasets and sees their team datasets.
  await expect(page).toHaveURL(/\/datasets$/);
  await expect(page.getByText("so101_pick_cube")).toBeVisible();
  await expect(page.getByText("lekiwi_kitchen_nav")).toBeVisible();
});
