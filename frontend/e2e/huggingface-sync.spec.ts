import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("saves HF token in Settings and imports dataset via Hugging Face tab", async ({ page }) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  let savedToken = false;
  await page.route("**/api/users/me/integrations/huggingface", async (route) => {
    const method = route.request().method();
    if (method === "PUT") {
      savedToken = true;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          configured: true,
          token_hint: "hf_...9999",
          hf_username: "alice_hf",
          updated_at: "2026-12-21T00:00:00Z",
          env_fallback_available: false,
          needs_reconfiguration: false,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: savedToken,
        token_hint: savedToken ? "hf_...9999" : null,
        hf_username: savedToken ? "alice_hf" : null,
        updated_at: savedToken ? "2026-12-21T00:00:00Z" : null,
        env_fallback_available: false,
        needs_reconfiguration: false,
      }),
    });
  });

  await page.route("**/api/datasets/import-hf/jobs", async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    expect(payload.repo_id).toBe("lerobot/so101_curated");
    expect(payload.revision).toBe("v3.0");
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: "hf-imp-1",
        repo_id: "lerobot/so101_curated",
        revision: "v3.0",
        dataset_name: "so101_curated",
        team_id: "team-personal-alice",
        status: "queued",
        stage: "queued",
        progress_percent: 0,
        downloaded_files: 0,
        total_files: 0,
        result: null,
        error: null,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      }),
    });
  });

  await page.route("**/api/datasets/import-hf/jobs/hf-imp-1", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: "hf-imp-1",
        repo_id: "lerobot/so101_curated",
        revision: "v3.0",
        dataset_name: "so101_curated",
        team_id: "team-personal-alice",
        status: "completed",
        stage: "completed",
        progress_percent: 100,
        downloaded_files: 4,
        total_files: 4,
        result: {
          dataset_id: "so101_curated",
          dataset_name: "so101_curated",
          episodes_indexed: 3,
          total_frames: 300,
          robot_type: "so101",
          message: "ok",
        },
        error: null,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:01Z",
      }),
    });
  });

  // Save token in Settings > Integrations
  await page.goto("/settings?section=integrations");
  await page.locator("#rovon-hf-token-input").fill("hf_secretTest9999");
  await page.locator("form button[type='submit']").click();
  await expect(page.getByText("@alice_hf")).toBeVisible();
  await expect(page.getByText("hf_...9999")).toBeVisible();

  // Import from Hugging Face tab on /datasets
  await page.goto("/datasets");
  await page.getByRole("button", { name: "インポート" }).click();
  await page.getByRole("tab", { name: "Hugging Face Hub" }).click();
  await page
    .locator("#rovon-import-hf-repo")
    .fill("https://huggingface.co/datasets/lerobot/so101_curated");
  await page.locator("#rovon-import-hf-revision").fill("v3.0");
  await page.locator('[role="dialog"] form button[type="submit"]').click();

  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(page).toHaveURL(/\/datasets\/so101_curated$/);
});

test("pushes curated dataset to Hugging Face via unified Export modal", async ({ page }) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.route("**/api/users/me/integrations/huggingface", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        token_hint: "hf_...1234",
        hf_username: "alice_hf",
        updated_at: "2026-12-21T00:00:00Z",
        env_fallback_available: false,
        needs_reconfiguration: false,
      }),
    });
  });

  await page.route("**/api/datasets/ds-so101/export-hf/jobs", async (route) => {
    const payload = route.request().postDataJSON() as Record<string, unknown>;
    expect(payload.repo_id).toBe("alice_hf/so101_clean");
    expect(payload.create_pr).toBe(true);
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: "hf-exp-1",
        dataset_id: "ds-so101",
        target: "huggingface",
        status: "queued",
        stage: "queued",
        progress_percent: 0,
        processed_episodes: 0,
        total_episodes: 2,
        total_shards: 0,
        download_url: null,
        hf_repo_id: "alice_hf/so101_clean",
        error: null,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:00Z",
      }),
    });
  });

  await page.route("**/api/datasets/ds-so101/export/jobs/hf-exp-1", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        job_id: "hf-exp-1",
        dataset_id: "ds-so101",
        target: "huggingface",
        status: "completed",
        stage: "completed",
        progress_percent: 100,
        processed_episodes: 2,
        total_episodes: 2,
        total_shards: 1,
        download_url: null,
        hf_repo_id: "alice_hf/so101_clean",
        hf_repo_url: "https://huggingface.co/datasets/alice_hf/so101_clean",
        hf_pr_url: "https://huggingface.co/datasets/alice_hf/so101_clean/discussions/1",
        error: null,
        created_at: "2026-12-21T00:00:00Z",
        updated_at: "2026-12-21T00:00:02Z",
      }),
    });
  });

  await page.goto("/datasets/ds-so101");
  await page.getByRole("button", { name: "Export" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "Hugging Face Hub" }).click();
  await dialog.locator("#rovon-export-hf-repo").fill("alice_hf/so101_clean");
  await dialog.getByRole("button", { name: /Pull Request/ }).click();
  await dialog.locator('form button[type="submit"]').click();

  await expect(dialog.getByRole("link", { name: /Pull Request/ })).toHaveAttribute(
    "href",
    "https://huggingface.co/datasets/alice_hf/so101_clean/discussions/1",
  );
  await expect(dialog.getByRole("link", { name: /リポジトリ|Open repository/ })).toHaveAttribute(
    "href",
    "https://huggingface.co/datasets/alice_hf/so101_clean",
  );
});
