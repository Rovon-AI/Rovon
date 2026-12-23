import { expect, test } from "@playwright/test";

test("imports a real LeRobot v3.0 dataset, persists task edits across reload in PostgreSQL, and undoes the edit", async ({
  page,
}) => {
  const sourcePath = process.env.FULLSTACK_IMPORT_SOURCE;
  expect(sourcePath, "FULLSTACK_IMPORT_SOURCE must be set by scripts/run_fullstack_e2e.sh").toBeTruthy();

  const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 100)}`;
  const username = `fscur${suffix}`;
  const password = "FsPass123";
  const datasetName = `demo_fs_${suffix}`;

  try {
    await page.addInitScript(() => {
      if (window.localStorage.getItem("rovon.locale.v1") === null) {
        window.localStorage.setItem("rovon.locale.v1", "ja");
      }
    });
    // 1) Register an isolated test user
    await page.goto("/login");
    await page.getByRole("button", { name: "アカウント作成はこちら" }).click();
    await page.locator("#rovon-reg-username").fill(username);
    await page.locator("#rovon-reg-password").fill(password);
    await page.locator("#rovon-reg-confirm-password").fill(password);
    await page.getByRole("button", { name: "アカウントを作成" }).click();
    await expect(page).toHaveURL(/\/home$/);

    // 2) Import the generated dummy LeRobot v3.0 dataset into Personal workspace via real API
    const importResult = await page.evaluate(
      async ({ src, name }) => {
        const res = await fetch("/api/datasets/import-local", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source_path: src,
            mode: "copy",
            dataset_name: name,
          }),
        });
        return { ok: res.ok, status: res.status, body: await res.json() };
      },
      { src: sourcePath!, name: datasetName },
    );
    expect(importResult.ok, JSON.stringify(importResult.body)).toBe(true);
    const datasetId = String(importResult.body.dataset_id);

    // 3) Verify dataset appears in /datasets and open Studio
    await page.goto("/datasets");
    const row = page.locator("tbody tr", { hasText: datasetName });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "開く" }).click();
    await expect(page).toHaveURL(new RegExp(`/datasets/${datasetId}$`));

    // 4) Edit episode 0 task in Studio Inspector Edit tab and confirm PostgreSQL persistence across reload
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("tab", { name: "Edit" }).click();
    const taskInput = page.getByPlaceholder("Enter task instruction...");
    await expect(taskInput).not.toHaveValue("");
    const originalTask = await taskInput.inputValue();
    const updatedTask = `Fullstack persisted task ${suffix}`;

    await taskInput.fill(updatedTask);
    await page.getByRole("button", { name: "Save Task" }).click();
    await expect(page.getByText(updatedTask).first()).toBeVisible();

    await page.reload();
    await expect(page.getByText(updatedTask).first()).toBeVisible();

    // 5) Undo edit and confirm rollback to original task in PostgreSQL
    await page.getByRole("button", { name: "Undo edit" }).click();
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("tab", { name: "Edit" }).click();
    await expect(page.getByPlaceholder("Enter task instruction...")).toHaveValue(originalTask);
  } finally {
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
});
