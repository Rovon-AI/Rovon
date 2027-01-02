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
  await page.getByRole("tab", { name: /^(Local folder|ローカルフォルダ)$/ }).click();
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

test("supports HDF5 natural-sorted episode preview, chunked upload, and HDF5 export estimate UI", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  let committedSession = false;
  await page.route("**/api/datasets/import-hdf5/sessions", async (route) => {
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        session_id: "e2e-h5-sess",
        dataset_name: "aloha_e2e",
        file_count: 3,
        chunk_size_bytes: 32 * 1024 * 1024,
        max_upload_bytes: 2 * 1024 * 1024 * 1024,
      }),
    });
  });
  await page.route("**/api/datasets/import-hdf5/sessions/e2e-h5-sess/**", async (route) => {
    if (route.request().url().endsWith("/commit")) {
      committedSession = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          job_id: "e2e-h5-job",
          source_type: "hdf5_files",
          dataset_name: "aloha_e2e",
          team_id: "team-personal",
          status: "completed",
          stage: "completed",
          progress_percent: 100,
          processed_episodes: 3,
          total_episodes: 3,
          result: {
            dataset_id: "aloha_e2e",
            dataset_name: "aloha_e2e",
            episodes_indexed: 3,
            total_frames: 30,
            robot_type: "aloha_vx300s",
            message: "Imported",
          },
          error: null,
          created_at: "2027-01-02T00:00:00Z",
          updated_at: "2027-01-02T00:00:01Z",
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.goto("/datasets");
  await page.getByRole("button", { name: /^(Import|インポート)$/ }).click();
  await page.getByRole("tab", { name: "HDF5" }).click();

  const fileInput = page.locator('[role="dialog"] input[type="file"][accept=".hdf5,.h5"]');
  await fileInput.setInputFiles([
    { name: "episode_10.hdf5", mimeType: "application/octet-stream", buffer: Buffer.from("10") },
    { name: "episode_2.hdf5", mimeType: "application/octet-stream", buffer: Buffer.from("2") },
    { name: "episode_0.hdf5", mimeType: "application/octet-stream", buffer: Buffer.from("0") },
  ]);

  // Verify natural numeric sort order in preview
  const items = page.locator('[role="dialog"] ul li');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText("episode_0.hdf5");
  await expect(items.nth(1)).toContainText("episode_2.hdf5");
  await expect(items.nth(2)).toContainText("episode_10.hdf5");

  await page.locator("#rovon-import-hdf5-name").fill("aloha_e2e");
  await page.locator('[role="dialog"] form button[type="submit"]').click();
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(committedSession).toBe(true);

  // Verify ExportDatasetModal HDF5 format options & 2 GiB warning banner
  await page.route("**/api/datasets/ds-so101/export/estimate**", async (route) => {
    const url = new URL(route.request().url());
    const isRaw = url.searchParams.get("hdf5_compression") === "uncompressed";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        dataset_id: "ds-so101",
        export_format: url.searchParams.get("export_format") || "lerobot_v3",
        hdf5_compression: isRaw ? "uncompressed" : "jpeg",
        active_episodes: 2,
        active_frames: 1000,
        estimated_bytes: isRaw ? 3 * 1024 * 1024 * 1024 : 150 * 1024 * 1024,
        warning_threshold_bytes: 2 * 1024 * 1024 * 1024,
        max_export_bytes: 10 * 1024 * 1024 * 1024,
        available_disk_bytes: 50 * 1024 * 1024 * 1024,
        exceeds_warning: isRaw,
        exceeds_limit: false,
        exceeds_available_disk: false,
        warning_message: isRaw
          ? "Estimated export size is 3.00 GiB (>= 2 GiB). Consider switching to JPEG compression."
          : null,
        limit_error_message: null,
      }),
    });
  });

  await page.goto("/datasets/ds-so101");
  await page.getByRole("button", { name: "Export" }).click();
  const exportDialog = page.getByRole("dialog");
  await exportDialog.getByRole("button", { name: /HDF5/ }).click();
  await expect(exportDialog.getByText(/Recommended|推奨/).first()).toBeVisible();
  await expect(exportDialog.locator('input[id*="jpeg"]')).toHaveCount(0);
  await expect(exportDialog.getByRole("status")).toHaveCount(0);

  await exportDialog.getByRole("button", { name: /Uncompressed uint8|非圧縮 uint8/ }).click();
  await expect(exportDialog.getByRole("status")).toContainText("3.00 GiB");
});
