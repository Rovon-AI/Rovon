import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("searches and sorts /datasets, opens studio, edits episode task, and undoes the edit", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets");

  // Default ascending sort by name places lekiwi_kitchen_nav before so101_pick_cube.
  const rows = page.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("lekiwi_kitchen_nav");
  await expect(rows.nth(1)).toContainText("so101_pick_cube");

  // Toggle name sort descending -> so101_pick_cube moves to row 0.
  await page.getByRole("button", { name: "データセット名" }).click();
  await expect(rows.nth(0)).toContainText("so101_pick_cube");
  await expect(rows.nth(1)).toContainText("lekiwi_kitchen_nav");

  // Search filter narrows rows to the matching dataset.
  const searchInput = page.getByPlaceholder(/データセット名/);
  await searchInput.fill("so101");
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("so101_pick_cube");

  // Open Curation Studio for the filtered dataset.
  await rows.nth(0).getByRole("button", { name: "開く" }).click();
  await expect(page).toHaveURL(/\/datasets\/ds-so101$/);
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

  // Edit episode task text in the Inspector Edit tab.
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();
  const taskInput = page.getByPlaceholder("Enter task instruction...");
  await expect(taskInput).toHaveValue("Pick up the red cube");
  await taskInput.fill("Place the red cube into the bin");
  await page.getByRole("button", { name: "Save Task" }).click();

  await expect(page.getByText("Place the red cube into the bin").first()).toBeVisible();

  // Undo reverts the task text back to the original value.
  const undoButton = page.getByRole("button", { name: "Undo edit" });
  await expect(undoButton).toBeEnabled();
  await undoButton.click();

  await expect(taskInput).toHaveValue("Pick up the red cube");
  await expect(undoButton).toBeDisabled();
});
