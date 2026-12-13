import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("performs soft delete/restore, trim, split, merge, and undo inside Curation Studio", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

  // 1) Soft delete & restore episode
  await page.getByRole("button", { name: "Delete Episode" }).click();
  await page.getByRole("button", { name: "Mark as Deleted" }).click();
  const restoreBtn = page.getByRole("button", { name: "Restore (Undo)" });
  await expect(restoreBtn).toBeVisible();
  await restoreBtn.click();
  await expect(page.getByRole("button", { name: "Delete Episode" })).toBeVisible();

  // 2) Open Edit tab -> Trim episode -> verify Trimmed badge -> Undo
  await page.getByRole("tab", { name: "Edit" }).click();
  const trimInputs = page.locator('input[type="number"]');
  await trimInputs.nth(1).fill("49");
  await page.getByRole("button", { name: "Apply Trim (50f)" }).click();
  await expect(page.getByText("Trimmed").first()).toBeVisible();

  const undoBtn = page.getByRole("button", { name: "Undo edit" });
  await undoBtn.click();
  await expect(page.getByText("Trimmed")).toHaveCount(0);

  // 3) Expand Split accordion -> step forward 1 frame -> Split episode -> Merge both episodes -> Undo
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.getByRole("button", { name: "Next frame" }).click();
  const splitBtn = page.getByRole("button", { name: /Split at Frame #1 \(S\)/ });
  await expect(splitBtn).toBeEnabled();
  await splitBtn.click();

  const mergeCheckbox0 = page.getByLabel("Select episode 0 for merge");
  const mergeCheckbox1 = page.getByLabel("Select episode 1 for merge");
  await expect(mergeCheckbox0).toBeVisible();
  await expect(mergeCheckbox1).toBeVisible();
  await mergeCheckbox0.click();
  await mergeCheckbox1.click();

  await page.getByRole("button", { name: "Merge Selected (2)" }).click();
  await expect(page.getByText("Merged ×2").first()).toBeVisible();

  await undoBtn.click();
  await expect(page.getByText("Merged ×2")).toHaveCount(0);
});
