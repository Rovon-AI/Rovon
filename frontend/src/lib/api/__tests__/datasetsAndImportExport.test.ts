import { afterEach, describe, expect, it, vi } from "vitest";
import { setUnauthorizedHandler } from "../client";
import {
  deleteDataset,
  fetchDatasets,
  fetchEpisodeDetail,
  fetchEpisodePreview,
  fetchEpisodes,
  fetchEpisodeTelemetry,
  fetchHistoryState,
  fetchPaginatedDatasetEpisodes,
  fetchResolvedDatasetEpisodes,
  fetchWorkspaceBootstrap,
  getDatasetEventsUrl,
  getVideoStreamUrl,
  moveDatasetToTeam,
  triggerScan,
} from "../datasets";
import {
  downloadExportJobZip,
  exportDatasetZip,
  fetchExportJobStatus,
  importDatasetZip,
  importLocalDataset,
  startExportJob,
} from "../importExport";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setUnauthorizedHandler(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("datasets API client", () => {
  it("serializes query parameters and encodes identifiers across dataset endpoints", async () => {
    const spy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = spy as unknown as typeof fetch;

    await fetchDatasets("team/1");
    await triggerScan("team/1");
    await moveDatasetToTeam("ds/1", "team-2");
    await deleteDataset("ds/1", false);
    await fetchEpisodes("ds/1", "  pick cup ");
    await fetchEpisodeDetail("ep/1", undefined, { includePreview: false });
    await fetchPaginatedDatasetEpisodes("ds/1", {
      offset: -5,
      limit: 0,
      query: "  fold ",
      includeDeleted: false,
      includeFirstPlayback: true,
      afterSortKey: "00010",
    });
    await fetchWorkspaceBootstrap({
      datasetId: "ds/1",
      teamId: "team-1",
      limit: 50,
      includeDeleted: true,
    });
    await fetchResolvedDatasetEpisodes("ds/1");
    await fetchEpisodePreview("ep/1");
    await fetchEpisodeTelemetry("ep/1");
    await fetchHistoryState("ds/1");

    const calls = spy.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0][0]).toMatch(/\/api\/datasets\?team_id=team%2F1$/);
    expect(calls[1][0]).toMatch(/\/api\/scan\?team_id=team%2F1$/);
    expect(calls[1][1].method).toBe("POST");
    expect(calls[2][0]).toMatch(/\/api\/datasets\/ds%2F1\/move$/);
    expect(JSON.parse(String(calls[2][1].body))).toEqual({ target_team_id: "team-2" });
    expect(calls[3][0]).toMatch(/\/api\/datasets\/ds%2F1\?delete_files=false$/);
    expect(calls[3][1].method).toBe("DELETE");
    expect(calls[4][0]).toMatch(/\/api\/datasets\/ds%2F1\/episodes\?q=pick\+cup$/);
    expect(calls[5][0]).toMatch(/\/api\/episodes\/ep%2F1\?include_preview=false$/);
    expect(calls[6][0]).toMatch(
      /\/api\/datasets\/ds%2F1\/episodes\/page\?offset=0&limit=1&q=fold&include_deleted=false&include_first_playback=true&after_sort_key=00010$/,
    );
    expect(calls[7][0]).toMatch(
      /\/api\/workspace\/bootstrap\?dataset_id=ds%2F1&team_id=team-1&limit=50&include_deleted=true$/,
    );
    expect(calls[8][0]).toMatch(/\/api\/datasets\/ds%2F1\/episodes\/resolved$/);
    expect(calls[9][0]).toMatch(/\/api\/episodes\/ep%2F1\/preview$/);
    expect(calls[10][0]).toMatch(/\/api\/episodes\/ep%2F1\/telemetry$/);
    expect(calls[11][0]).toMatch(/\/api\/datasets\/ds%2F1\/history$/);
  });

  it("resolves event and video stream URLs", () => {
    expect(getDatasetEventsUrl("ds/1")).toMatch(/\/api\/datasets\/ds%2F1\/events/);
    expect(getVideoStreamUrl("https://cdn.example.com/v.mp4")).toBe("https://cdn.example.com/v.mp4");
    expect(getVideoStreamUrl("api/episodes/1/videos/cam")).toMatch(/\/api\/episodes\/1\/videos\/cam$/);
  });
});

describe("importExport API client", () => {
  it("submits trimmed local import payloads and forwards AbortSignal", async () => {
    const controller = new AbortController();
    const spy = vi.fn(async () =>
      new Response(JSON.stringify({ dataset_id: "ds1", episodes_indexed: 2 }), { status: 200 }),
    );
    globalThis.fetch = spy as unknown as typeof fetch;

    const result = await importLocalDataset(
      {
        source_path: "  /data/my_ds ",
        mode: "link",
        dataset_name: "  my_ds ",
        team_id: " team-1 ",
      },
      controller.signal,
    );

    expect(result.dataset_id).toBe("ds1");
    const [url, init] = spy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/api\/datasets\/import-local$/);
    expect(init.signal).toBeDefined();
    expect(JSON.parse(String(init.body))).toEqual({
      source_path: "/data/my_ds",
      mode: "link",
      dataset_name: "my_ds",
      team_id: "team-1",
    });

    // External AbortSignal aborts in-flight local import
    globalThis.fetch = vi.fn(
      (_input, reqInit) =>
        new Promise<Response>((_resolve, reject) => {
          reqInit?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    ) as unknown as typeof fetch;
    const inflightController = new AbortController();
    const pending = importLocalDataset(
      { source_path: "/data/ds2", mode: "copy" },
      inflightController.signal,
    );
    inflightController.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("handles XHR ZIP upload progress, completion, 401 notification, and abort", async () => {
    class MockXHR {
      static latest: MockXHR | null = null;
      upload: { onprogress: ((ev: ProgressEvent) => void) | null; onload: (() => void) | null } = {
        onprogress: null,
        onload: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      withCredentials = false;
      status = 0;
      statusText = "";
      responseText = "";
      openedUrl = "";
      sentBody: FormData | null = null;
      open(_method: string, url: string) {
        this.openedUrl = url;
      }
      send(body: FormData) {
        MockXHR.latest = this;
        this.sentBody = body;
      }
      abort() {
        this.onabort?.();
      }
    }

    vi.stubGlobal("XMLHttpRequest", MockXHR);
    const onProgress = vi.fn();
    const file = new File([new Uint8Array([1, 2, 3, 4])], "demo.zip", { type: "application/zip" });

    const task = importDatasetZip(file, {
      datasetName: "  demo ",
      teamId: "team-9",
      onProgress,
    });
    const xhr = MockXHR.latest!;
    expect(xhr.openedUrl).toMatch(/\/api\/datasets\/import\?team_id=team-9$/);
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.sentBody?.get("dataset_name")).toBe("demo");
    expect(xhr.sentBody?.get("team_id")).toBe("team-9");

    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 } as ProgressEvent);
    xhr.upload.onload?.();
    expect(onProgress).toHaveBeenCalledWith({ loaded: 2, total: 4, percent: 50 });
    expect(onProgress).toHaveBeenCalledWith({ loaded: 4, total: 4, percent: 100 });

    xhr.status = 200;
    xhr.responseText = JSON.stringify({ dataset_id: "demo", episodes_indexed: 1 });
    await expect(
      (() => {
        xhr.onload?.();
        return task.promise;
      })(),
    ).resolves.toEqual({ dataset_id: "demo", episodes_indexed: 1 });

    // 401 unauthorized triggers notifyUnauthorized and rejects with server detail
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    const unauthorizedTask = importDatasetZip(file);
    const xhr401 = MockXHR.latest!;
    xhr401.status = 401;
    xhr401.responseText = JSON.stringify({ detail: "Auth required" });
    xhr401.onload?.();
    await expect(unauthorizedTask.promise).rejects.toThrow("Auth required");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // Abort rejects with AbortError
    const abortTask = importDatasetZip(file);
    abortTask.abort();
    await expect(abortTask.promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("polls export jobs and triggers native browser download navigation without fetch/blob", async () => {
    const mockLink = {
      href: "",
      rel: "",
      download: "",
      style: { display: "" },
      click: vi.fn(),
      remove: vi.fn(),
    };
    const appendChild = vi.fn();
    vi.stubGlobal("document", {
      createElement: vi.fn(() => mockLink),
      body: { appendChild },
    });

    let callIndex = 0;
    const fetchSpy = vi.fn(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({ job_id: "job-1", dataset_id: "ds/1", status: "queued", progress_percent: 0 }),
          { status: 202 },
        );
      }
      return new Response(
        JSON.stringify({
          job_id: "job-1",
          dataset_id: "ds/1",
          status: "completed",
          progress_percent: 100,
          download_url: "/api/datasets/ds%2F1/export/jobs/job-1/download",
        }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const updates: string[] = [];
    await exportDatasetZip("ds/1", {
      onProgress: (job) => updates.push(job.status),
    });

    expect(updates).toEqual(["queued", "completed"]);
    // Only start (1) + poll (1) hit fetch(); the ZIP download uses native <a> navigation.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mockLink.href).toMatch(/\/api\/datasets\/ds%2F1\/export\/jobs\/job-1\/download$/);
    expect(mockLink.rel).toBe("noopener");
    expect(mockLink.style.display).toBe("none");
    expect(appendChild).toHaveBeenCalledWith(mockLink);
    expect(mockLink.click).toHaveBeenCalledTimes(1);
    expect(mockLink.remove).toHaveBeenCalledTimes(1);

    // Aborted signal cancels native download navigation before clicking.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      downloadExportJobZip("ds/1", "/api/datasets/ds%2F1/export/jobs/j/download", aborted.signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Presigned full URL is used directly without prepending API_BASE_URL.
    await downloadExportJobZip("ds/1", "https://s3.example.com/bucket/export.zip?sig=abc");
    expect(mockLink.href).toBe("https://s3.example.com/bucket/export.zip?sig=abc");

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ job_id: "j2", dataset_id: "ds/1", status: "running" }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(startExportJob("ds/1", 10)).resolves.toMatchObject({ job_id: "j2" });
    await expect(fetchExportJobStatus("ds/1", "j2")).resolves.toMatchObject({ status: "running" });
  });
});
