import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("dismisses tutorial, restores it from account menu, and launches a recent dataset from /home", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/home");

  const tutorialHeading = page.getByRole("heading", { name: "はじめての Rovon ガイド" });
  await expect(tutorialHeading).toBeVisible();
  await expect(page.getByRole("heading", { name: "クイックアクセス" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "最近の編集" })).toBeVisible();

  // Dismiss tutorial permanently and verify persistence across reload.
  await page.getByRole("button", { name: "二度と表示しない" }).click();
  await expect(tutorialHeading).toBeHidden();

  await page.reload();
  await expect(tutorialHeading).toBeHidden();

  // Reopen tutorial from the top-right account menu.
  await page.getByRole("button", { name: /Alice Owner/ }).click();
  await page.getByRole("button", { name: "チュートリアルを表示" }).last().click();
  await expect(tutorialHeading).toBeVisible();

  // Launch a recent dataset directly into Curation Studio.
  await page.getByRole("button", { name: /lekiwi_kitchen_nav/ }).click();
  await expect(page).toHaveURL(/\/datasets\/ds-lekiwi$/);
  await expect(page.getByText("lekiwi_kitchen_nav")).toBeVisible();
});
