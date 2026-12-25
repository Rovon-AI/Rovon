const PENDING_INVITE_STORAGE_KEY = "rovon.pending_invite_token.v1";
const INVITE_TOKEN_MIN_LENGTH = 32;
const INVITE_TOKEN_MAX_LENGTH = 128;
const INVITE_TOKEN_REGEX = /^[A-Za-z0-9_-]+$/;

export function isInviteTokenWellFormed(token: string | null | undefined): token is string {
  if (!token || typeof token !== "string") {
    return false;
  }
  if (token.length < INVITE_TOKEN_MIN_LENGTH || token.length > INVITE_TOKEN_MAX_LENGTH) {
    return false;
  }
  return INVITE_TOKEN_REGEX.test(token);
}

export function extractInviteTokenFromHash(hash: string): string | null {
  if (!hash || typeof hash !== "string") {
    return null;
  }
  const stripped = hash.startsWith("#") ? hash.slice(1) : hash;
  const trimmed = stripped.trim();
  return isInviteTokenWellFormed(trimmed) ? trimmed : null;
}

export function buildInviteUrl(
  invitePath: string,
  inviteUrl: string | null | undefined,
  origin?: string,
): string {
  if (inviteUrl && typeof inviteUrl === "string") {
    try {
      const parsed = new URL(inviteUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.toString();
      }
    } catch {
      // Fall through to safe origin + invitePath assembly.
    }
  }
  const safeOrigin =
    origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  const normalizedPath = invitePath.startsWith("/") ? invitePath : `/${invitePath}`;
  return `${safeOrigin}${normalizedPath}`;
}

export function savePendingInviteToken(token: string): void {
  if (typeof window === "undefined" || !isInviteTokenWellFormed(token)) {
    return;
  }
  try {
    window.sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, token);
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function readPendingInviteToken(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY);
    return isInviteTokenWellFormed(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function clearPendingInviteToken(): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function clearInviteTokenFromUrl(): void {
  if (typeof window === "undefined" || !window.location.hash) {
    return;
  }
  try {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  } catch {
    // Ignore History API errors in restricted environments.
  }
}

/**
 * Copy text to clipboard with an ``execCommand('copy')`` fallback for plain HTTP
 * LAN origins (where ``navigator.clipboard`` is unavailable outside secure contexts).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea selection copy.
    }
  }
  if (typeof document === "undefined" || !document.body) {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
