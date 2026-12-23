import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteHfToken,
  exportDatasetToHf,
  fetchHfTokenStatus,
  importDatasetFromHf,
  saveHfToken,
} from "../huggingface";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("huggingface API client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("manages HF token status, save, and delete", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse({
          configured: false,
          token_hint: null,
          hf_username: null,
          updated_at: null,
          env_fallback_available: false,
          needs_reconfiguration: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          configured: true,
          token_hint: "hf_...1234",
          hf_username: "alice",
          updated_at: "2026-12-21T00:00:00Z",
          env_fallback_available: false,
          needs_reconfiguration: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          configured: false,
          token_hint: null,
          hf_username: null,
          updated_at: null,
          env_fallback_available: false,
          needs_reconfiguration: false,
        }),
      );

    await expect(fetchHfTokenStatus()).resolves.toMatchObject({ configured: false });
    await expect(saveHfToken("hf_test1234")).resolves.toMatchObject({
      configured: true,
      hf_username: "alice",
    });
    await expect(deleteHfToken()).resolves.toMatchObject({ configured: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("polls HF import job to completion", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          {
            job_id: "imp-1",
            repo_id: "org/ds",
            revision: "v3.0",
            dataset_name: "ds",
            team_id: "team-1",
            status: "queued",
            stage: "queued",
            progress_percent: 0,
            downloaded_files: 0,
            total_files: 0,
            result: null,
            error: null,
            created_at: "",
            updated_at: "",
          },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          job_id: "imp-1",
          repo_id: "org/ds",
          revision: "v3.0",
          dataset_name: "ds",
          team_id: "team-1",
          status: "completed",
          stage: "completed",
          progress_percent: 100,
          downloaded_files: 5,
          total_files: 5,
          result: {
            dataset_id: "ds-uuid",
            dataset_name: "ds",
            team_id: "team-1",
            episodes_indexed: 2,
            total_frames: 200,
            robot_type: "so101",
            message: "ok",
          },
          error: null,
          created_at: "",
          updated_at: "",
        }),
      );

    const progressStages: string[] = [];
    const promise = importDatasetFromHf(
      { repo_id: "org/ds", revision: "v3.0" },
      { onProgress: (job) => progressStages.push(job.stage) },
    );
    await vi.runAllTimersAsync();
    const res = await promise;
    expect(res.dataset_id).toBe("ds-uuid");
    expect(progressStages).toEqual(["queued", "completed"]);
  });

  it("cancels HF import job when aborted", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          {
            job_id: "imp-cancel",
            repo_id: "org/ds",
            revision: null,
            dataset_name: "ds",
            team_id: "team-1",
            status: "running",
            stage: "downloading",
            progress_percent: 30,
            downloaded_files: 1,
            total_files: 10,
            result: null,
            error: null,
            created_at: "",
            updated_at: "",
          },
          202,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ job_id: "imp-cancel", status: "cancelled" }));

    const controller = new AbortController();
    const promise = importDatasetFromHf(
      { repo_id: "org/ds" },
      { signal: controller.signal },
    );
    // Catch before timers settle
    const handled = promise.then(
      () => null,
      (err: unknown) => err as Error,
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    const err = await handled;
    expect(err?.name).toBe("AbortError");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/datasets/import-hf/jobs/imp-cancel/cancel"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("polls HF export job to completion with PR link", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          {
            job_id: "exp-hf-1",
            dataset_id: "ds-1",
            target: "huggingface",
            status: "queued",
            stage: "queued",
            progress_percent: 0,
            processed_episodes: 0,
            total_episodes: 2,
            total_shards: 0,
            download_url: null,
            hf_repo_id: "org/curated",
            error: null,
            created_at: "",
            updated_at: "",
          },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          job_id: "exp-hf-1",
          dataset_id: "ds-1",
          target: "huggingface",
          status: "completed",
          stage: "completed",
          progress_percent: 100,
          processed_episodes: 2,
          total_episodes: 2,
          total_shards: 1,
          download_url: null,
          hf_repo_id: "org/curated",
          hf_repo_url: "https://huggingface.co/datasets/org/curated",
          hf_pr_url: "https://huggingface.co/datasets/org/curated/discussions/1",
          error: null,
          created_at: "",
          updated_at: "",
        }),
      );

    const promise = exportDatasetToHf("ds-1", {
      repo_id: "org/curated",
      private: true,
      create_pr: true,
    });
    await vi.runAllTimersAsync();
    const done = await promise;
    expect(done.hf_pr_url).toBe("https://huggingface.co/datasets/org/curated/discussions/1");
  });

  it("cancels in-flight HF export job on AbortSignal abort", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse(
          {
            job_id: "exp-hf-cancel",
            dataset_id: "ds-1",
            target: "huggingface",
            status: "queued",
            stage: "queued",
            progress_percent: 0,
            processed_episodes: 0,
            total_episodes: 2,
            total_shards: 0,
            download_url: null,
            hf_repo_id: "org/curated",
            error: null,
            created_at: "",
            updated_at: "",
          },
          202,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          job_id: "exp-hf-cancel",
          dataset_id: "ds-1",
          target: "huggingface",
          status: "cancelled",
          stage: "cancelled",
          progress_percent: 0,
          processed_episodes: 0,
          total_episodes: 2,
          total_shards: 0,
          download_url: null,
          hf_repo_id: "org/curated",
          error: null,
          created_at: "",
          updated_at: "",
        }),
      );

    const controller = new AbortController();
    const promise = exportDatasetToHf(
      "ds-1",
      {
        repo_id: "org/curated",
        private: true,
        create_pr: false,
      },
      { signal: controller.signal },
    );

    await vi.advanceTimersByTimeAsync(100);
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain("/api/datasets/ds-1/export/jobs/exp-hf-cancel/cancel");
  });
});
