import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("performs soft delete/restore, trim, split, merge, and undo inside Curation Studio", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel" }).click();

  // 1) Soft delete & restore episode
  const episodeZeroRow = page
    .locator("aside button")
    .filter({ hasText: "#00" })
    .first()
    .locator("xpath=..");
  await episodeZeroRow.hover();
  await episodeZeroRow.getByRole("button", { name: "Delete episode 0" }).click();
  await page.locator("aside button").filter({ hasText: "#00" }).first().click();
  const restoreBtn = page.getByRole("button", { name: "Restore (Undo)" });
  await expect(restoreBtn).toBeVisible();
  await restoreBtn.click();
  await episodeZeroRow.hover();
  await expect(episodeZeroRow.getByRole("button", { name: "Delete episode 0" })).toBeVisible();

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

  await page.getByRole("button", { name: /^(Merge \(2\)|結合 \(2\))$/ }).click();
  await expect(page.getByText("Merged ×2").first()).toBeVisible();

  await undoBtn.click();
  await expect(page.getByText("Merged ×2")).toHaveCount(0);
});

test("clicking a visible episode keeps the sidebar scroll position instead of pinning it to top", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

  // Split once so we have 2 visible episodes (#0 and #1).
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.getByRole("button", { name: "Next frame" }).click();
  await page.getByRole("button", { name: /Split at Frame #1 \(S\)/ }).click();

  const ep1Button = page.locator("aside button").filter({ hasText: "#01" }).first();
  await expect(ep1Button).toBeVisible();
  const initialBox = await ep1Button.boundingBox();
  expect(initialBox).not.toBeNull();

  // Clicking #1 while it is already visible should not scroll #1 to the top of the list.
  await ep1Button.click();
  const afterBox = await ep1Button.boundingBox();
  expect(afterBox).not.toBeNull();
  expect(Math.abs((afterBox?.y ?? 0) - (initialBox?.y ?? 0))).toBeLessThan(2);
});

test("moves to the next active episode after deleting the selected episode", async ({ page }) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.getByRole("button", { name: "Next frame" }).click();
  await page.getByRole("button", { name: /Split at Frame #1 \(S\)/ }).click();

  const firstEpisode = page.locator("aside button").filter({ hasText: "#00" }).first();
  await firstEpisode.click();
  await expect(firstEpisode.getByText(/^\d+\.\ds$/)).toBeVisible();
  const firstEpisodeRow = firstEpisode.locator("xpath=..");
  const firstEpisodeBox = await firstEpisodeRow.boundingBox();
  const sidebarDeleteButton = firstEpisodeRow.getByRole("button", {
    name: "Delete episode 0",
  });
  const sidebarDeleteBox = await sidebarDeleteButton.boundingBox();
  if (!firstEpisodeBox || !sidebarDeleteBox) {
    throw new Error("Expected the episode row and its delete button to have visible bounds");
  }
  expect(sidebarDeleteBox.width).toBeLessThanOrEqual(28.5);
  expect(sidebarDeleteBox.height).toBeLessThanOrEqual(28.5);
  expect(
    Math.abs(
      sidebarDeleteBox.y +
        sidebarDeleteBox.height / 2 -
        (firstEpisodeBox.y + firstEpisodeBox.height / 2),
    ),
  ).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: "Delete episode 0" }).last().click();

  await expect(page.getByText("Episode #1", { exact: true })).toBeVisible();
});

test("updates episode task instruction and resets trim inside Curation Studio", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();

  // 1) Update task instruction and verify persistence in sidebar.
  const taskInput = page.getByPlaceholder("Enter task instruction...");
  await taskInput.fill("Place cube into blue tray");
  await page.getByRole("button", { name: "Save Task" }).click();
  await expect(page.getByText("Place cube into blue tray").first()).toBeVisible();

  // 2) Trim episode and then reset trim back to source length.
  const trimInputs = page.locator('input[type="number"]');
  await trimInputs.nth(1).fill("39");
  await page.getByRole("button", { name: "Apply Trim (40f)" }).click();
  await expect(page.getByText("Trimmed").first()).toBeVisible();

  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.getByText("Trimmed")).toHaveCount(0);
});

test("bulk deletes checked episodes with auto-advance and restores all with a single undo", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

  // Split episode #00 into #00 and #01, then split #01 into #01 and #02 so we have 3 episodes.
  await page.getByRole("button", { name: "Toggle right panel" }).click();
  await page.getByRole("tab", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Split", exact: true }).click();
  await page.getByRole("button", { name: "Next frame" }).click();
  await page.getByRole("button", { name: /Split at Frame #1 \(S\)/ }).click();
  const ep1Btn = page.locator("aside button").filter({ hasText: "#01" }).first();
  await expect(ep1Btn).toBeVisible();
  await ep1Btn.click();
  await page.getByRole("button", { name: "Next frame" }).click();
  await page.getByRole("button", { name: /Split at Frame #1 \(S\)/ }).click();
  await expect(page.locator("aside button").filter({ hasText: "#02" }).first()).toBeVisible();

  // Select #00 and check #00 and #01.
  await page.locator("aside button").filter({ hasText: "#00" }).first().click();
  const checkbox0 = page.getByLabel("Select episode 0 for merge");
  const checkbox1 = page.getByLabel("Select episode 1 for merge");
  await checkbox0.click();

  // With 1 checked: Delete (1) is enabled, Merge (1) is visible but disabled.
  await expect(page.getByRole("button", { name: /^(Delete \(1\)|削除 \(1\))$/ })).toBeEnabled();
  await expect(page.getByRole("button", { name: /^(Merge \(1\)|結合 \(1\))$/ })).toBeDisabled();

  await checkbox1.click();
  await expect(page.getByRole("button", { name: /^(Delete \(2\)|削除 \(2\))$/ })).toBeEnabled();
  await expect(page.getByRole("button", { name: /^(Merge \(2\)|結合 \(2\))$/ })).toBeEnabled();

  // Click Delete (2), then verify the single undo restores both episodes.
  await page.getByRole("button", { name: /^(Delete \(2\)|削除 \(2\))$/ }).click();

  // Both #00 and #01 are marked deleted, and selection auto-advances to #02.
  await expect(page.getByText("Episode #2", { exact: true })).toBeVisible();
  await expect(page.locator("aside").getByText("Deleted", { exact: true })).toHaveCount(2);

  // Single Undo restores both #00 and #01 at once.
  await page.getByRole("button", { name: "Undo edit" }).click();
  await expect(page.locator("aside").getByText("Deleted", { exact: true })).toHaveCount(0);
});
