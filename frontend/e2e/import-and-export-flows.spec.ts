import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("imports a local dataset via ImportDatasetModal and navigates to its studio", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  let capturedPayload: Record<string, unknown> | null = null;
  await page.route("**/api/datasets/import-local", async (route) => {
    capturedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        dataset_id: "aloha_fold_towel",
        episodes_indexed: 4,
        skipped: false,
      }),
    });
  });

  await page.goto("/datasets");
  await expect(page.locator("tbody tr")).toHaveCount(2);

  // Open ImportDatasetModal from /datasets header button
  await page.getByRole("button", { name: /^(Import|インポート)$/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();

  // Switch to Local Folder tab and submit (copy-only UI, no symlink option)
  await page.getByRole("tab", { name: /^(Local folder path|ローカルフォルダパス指定)$/ }).click();
  await expect(page.getByText(/symlink/i)).toHaveCount(0);
  await page.locator("#rovon-import-local-path").fill("/data/raw/aloha_fold_towel");
  await page.locator("#rovon-import-local-name").fill("aloha_fold_towel");

  await page.locator('[role="dialog"] form button[type="submit"]').click();

  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page).toHaveURL(/\/datasets\/aloha_fold_towel$/);
  expect(capturedPayload).toMatchObject({
    source_path: "/data/raw/aloha_fold_towel",
    mode: "copy",
    dataset_name: "aloha_fold_towel",
  });
});

test("exports curated dataset ZIP via job polling and displays error banner on failure", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  let jobAttempt = 0;
  let pollCount = 0;

  await page.route("**/api/datasets/ds-so101/export/jobs", async (route) => {
    jobAttempt += 1;
    pollCount = 0;
    const jobId = jobAttempt === 1 ? "job-e2e-ok" : "job-e2e-fail";
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: jobId,
        dataset_id: "ds-so101",
        status: "queued",
        stage: "queued",
        progress_percent: 0,
        processed_episodes: 0,
        total_episodes: 2,
        total_shards: 1,
        download_url: null,
        error: null,
        created_at: "2026-12-17T00:00:00Z",
        updated_at: "2026-12-17T00:00:00Z",
      }),
    });
  });

  await page.route("**/api/datasets/ds-so101/export/jobs/**", async (route) => {
    const url = route.request().url();
    if (url.endsWith("/download")) {
      await route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="so101_pick_cube_exported.zip"',
        },
        body: Buffer.from("PK\x05\x06" + "\x00".repeat(18), "binary"),
      });
      return;
    }

    pollCount += 1;
    if (url.endsWith("/job-e2e-fail")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          job_id: "job-e2e-fail",
          dataset_id: "ds-so101",
          status: "failed",
          stage: "failed",
          progress_percent: 35,
          processed_episodes: 1,
          total_episodes: 2,
          total_shards: 1,
          download_url: null,
          error: "Mock export failure",
          created_at: "2026-12-17T00:00:00Z",
          updated_at: "2026-12-17T00:00:01Z",
        }),
      });
      return;
    }

    if (pollCount === 1) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          job_id: "job-e2e-ok",
          dataset_id: "ds-so101",
          status: "running",
          stage: "encoding_videos",
          progress_percent: 55,
          processed_episodes: 1,
          total_episodes: 2,
          total_shards: 1,
          download_url: null,
          error: null,
          created_at: "2026-12-17T00:00:00Z",
          updated_at: "2026-12-17T00:00:01Z",
        }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: "job-e2e-ok",
        dataset_id: "ds-so101",
        status: "completed",
        stage: "completed",
        progress_percent: 100,
        processed_episodes: 2,
        total_episodes: 2,
        total_shards: 1,
        download_url: "/api/datasets/ds-so101/export/jobs/job-e2e-ok/download",
        error: null,
        created_at: "2026-12-17T00:00:00Z",
        updated_at: "2026-12-17T00:00:02Z",
      }),
    });
  });

  await page.goto("/datasets/ds-so101");
  const exportButton = page.getByRole("button", { name: "Export" });
  await expect(exportButton).toBeEnabled();

  // Happy path: open unified Export modal, trigger ZIP export, wait for download
  await exportButton.click();
  const exportDialog = page.getByRole("dialog");
  await expect(exportDialog).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    exportDialog.locator('form button[type="submit"]').click(),
  ]);
  expect(download.suggestedFilename()).toBe("so101_pick_cube_exported.zip");
  await expect(exportDialog).toBeHidden();
  await expect(exportButton).toBeEnabled();

  // Error path: failed export job surfaces error message inside modal
  await exportButton.click();
  await expect(exportDialog).toBeVisible();
  await exportDialog.locator('form button[type="submit"]').click();
  await expect(exportDialog.getByText("Mock export failure")).toBeVisible();
});
