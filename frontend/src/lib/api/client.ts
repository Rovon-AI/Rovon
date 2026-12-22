// Default to same-origin relative paths so FastAPI serves both UI and /api/* on one port
// (or Vite dev server proxies /api/* during local HMR). Setting VITE_API_URL overrides for split deployments.
export const API_BASE_URL: string = (import.meta.env?.VITE_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

export function resolveApiUrl(path: string | null | undefined): string | null {
  if (!path) {
    return null;
  }
  if (path.startsWith("/")) {
    return `${API_BASE_URL}${path}`;
  }
  return path;
}

export const ACTOR_ID_STORAGE_KEY = "rovon.actor_id";
export const ACTOR_ID_HEADER = "X-Rovon-Actor-Id";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly detailPayload?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; detailPayload?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options?.code;
    this.detailPayload = options?.detailPayload;
  }
}

let fallbackMemoryActorId: string | null = null;

function generateActorUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `${rand()}${rand()}-${rand()}-${rand()}-${rand()}-${rand()}${rand()}${rand()}`;
}

/**
 * Return a stable per-browser-tab actor identifier for isolated Undo/Redo history.
 *
 * Why sessionStorage: each tab gets an independent Undo/Redo stack even when multiple
 * curators or browser tabs edit the same dataset concurrently, while staying SSR-safe.
 */
export function getClientActorId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const existing = window.sessionStorage.getItem(ACTOR_ID_STORAGE_KEY);
    if (existing && existing.trim().length > 0) {
      return existing;
    }
    const created = generateActorUuid();
    window.sessionStorage.setItem(ACTOR_ID_STORAGE_KEY, created);
    return created;
  } catch {
    if (!fallbackMemoryActorId) {
      fallbackMemoryActorId = generateActorUuid();
    }
    return fallbackMemoryActorId;
  }
}

export class RequestTimeoutError extends Error {
  constructor(message: string = "Request timed out.") {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

export const AUTH_REQUEST_TIMEOUT_MS = 8_000;

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized(): void {
  if (unauthorizedHandler) {
    unauthorizedHandler();
  }
}

interface ParsedApiErrorBody {
  message: string;
  code?: string;
  detailPayload?: Record<string, unknown>;
}

async function parseErrorResponseBody(response: Response): Promise<ParsedApiErrorBody> {
  const raw = await response.text().catch(() => "");
  if (!raw) {
    return { message: `API request failed: ${response.status} ${response.statusText}` };
  }
  try {
    const parsed = JSON.parse(raw) as {
      detail?:
        | string
        | Record<string, unknown>
        | Array<{ msg?: string; loc?: Array<string | number> }>;
    };
    if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
      return { message: parsed.detail };
    }
    if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const messages = parsed.detail
        .map((item) => item?.msg?.replace(/^Value error,\s*/i, "").trim())
        .filter((msg): msg is string => Boolean(msg));
      if (messages.length > 0) {
        return { message: messages[0] };
      }
    }
    if (parsed.detail && typeof parsed.detail === "object" && !Array.isArray(parsed.detail)) {
      const obj = parsed.detail;
      const msg =
        typeof obj.message === "string" && obj.message.length > 0
          ? obj.message
          : `API request failed: ${response.status} ${response.statusText}`;
      const code = typeof obj.code === "string" ? obj.code : undefined;
      return { message: msg, code, detailPayload: obj };
    }
  } catch {
    // Non-JSON error body; fall back to raw text.
  }
  return { message: raw };
}

export async function parseErrorMessage(response: Response): Promise<string> {
  const parsed = await parseErrorResponseBody(response);
  return parsed.message;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export async function requestJson<T>(
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  if (import.meta.env?.VITE_DEMO_MODE === "true") {
    const { handleDemoRequest } = await import("@/demo/mockApi");
    return handleDemoRequest<T>(path, init);
  }

  const controller = new AbortController();
  const externalSignal = init?.signal;
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timerId =
    timeoutMs !== undefined && timeoutMs > 0
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  const headers = new Headers(init?.headers);
  if (!headers.has(ACTOR_ID_HEADER)) {
    const actorId = getClientActorId();
    if (actorId) {
      headers.set(ACTOR_ID_HEADER, actorId);
    }
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
      credentials: "include",
      cache: "no-store",
    });
  } catch (error) {
    if (timedOut) {
      throw new RequestTimeoutError();
    }
    throw error;
  } finally {
    if (timerId !== null) {
      globalThis.clearTimeout(timerId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("/api/auth/")) {
      notifyUnauthorized();
    }
    const parsedError = await parseErrorResponseBody(response);
    throw new ApiError(parsedError.message, response.status, {
      code: parsedError.code,
      detailPayload: parsedError.detailPayload,
    });
  }

  return (await response.json()) as T;
}

export function jsonRequestInit(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
}
