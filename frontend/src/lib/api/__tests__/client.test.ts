import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  isAbortError,
  jsonRequestInit,
  parseErrorMessage,
  requestJson,
  RequestTimeoutError,
  resolveApiUrl,
  setUnauthorizedHandler,
} from "../client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  setUnauthorizedHandler(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("api client", () => {
  it("resolves API URLs and builds JSON request init", () => {
    expect(resolveApiUrl(null)).toBeNull();
    expect(resolveApiUrl("")).toBeNull();
    expect(resolveApiUrl("/api/datasets")).toMatch(/\/api\/datasets$/);
    expect(resolveApiUrl("https://example.com/data")).toBe("https://example.com/data");

    expect(jsonRequestInit("POST", { name: "ds1" })).toEqual({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"name":"ds1"}',
    });
    expect(jsonRequestInit("DELETE")).toEqual({
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: undefined,
    });
  });

  it("detects AbortError variants", () => {
    expect(isAbortError(new DOMException("Aborted", "AbortError"))).toBe(true);
    const err = new Error("Aborted");
    err.name = "AbortError";
    expect(isAbortError(err)).toBe(true);
    expect(isAbortError(new Error("Other"))).toBe(false);
  });

  it("parses string, FastAPI validation array, object, and raw error bodies", async () => {
    expect(
      await parseErrorMessage(
        new Response(JSON.stringify({ detail: "Not found" }), { status: 404 }),
      ),
    ).toBe("Not found");

    expect(
      await parseErrorMessage(
        new Response(
          JSON.stringify({ detail: [{ msg: "Value error, Invalid frame range" }] }),
          { status: 422 },
        ),
      ),
    ).toBe("Invalid frame range");

    expect(
      await parseErrorMessage(
        new Response(
          JSON.stringify({ detail: { message: "Locked by Alice", code: "episode_locked" } }),
          { status: 423 },
        ),
      ),
    ).toBe("Locked by Alice");

    expect(
      await parseErrorMessage(new Response("Plain error", { status: 500 })),
    ).toBe("Plain error");

    expect(
      await parseErrorMessage(new Response("", { status: 502, statusText: "Bad Gateway" })),
    ).toBe("API request failed: 502 Bad Gateway");
  });

  it("performs JSON requests, handles 401 unauthorized callback, and raises ApiError", async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    ) as typeof fetch;

    const okResult = await requestJson<{ ok: boolean }>("/api/datasets");
    expect(okResult).toEqual({ ok: true });
    expect(onUnauthorized).not.toHaveBeenCalled();

    // 401 on non-auth route triggers unauthorizedHandler and throws ApiError.
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ detail: { message: "Locked", code: "episode_locked" } }),
        { status: 401 },
      ),
    ) as typeof fetch;

    await expect(requestJson("/api/datasets")).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
      code: "episode_locked",
    } satisfies Partial<ApiError>);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // 401 on /api/auth/* does not trigger unauthorizedHandler.
    onUnauthorized.mockClear();
    await expect(requestJson("/api/auth/login")).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("throws RequestTimeoutError on timeout and propagates external abort", async () => {
    globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    ) as typeof fetch;

    await expect(requestJson("/api/slow", undefined, 15)).rejects.toBeInstanceOf(
      RequestTimeoutError,
    );

    const externalController = new AbortController();
    externalController.abort();
    await expect(
      requestJson("/api/aborted", { signal: externalController.signal }),
    ).rejects.toSatisfy(isAbortError);
  });
});
