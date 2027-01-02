import type { AuthConfig, TeamSummary } from "@/types/rovon";

const SELECTED_TEAM_STORAGE_PREFIX = "rovon.selected_team.v1";

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  dev_mode_enabled: false,
  registration_enabled: true,
  invite_links_enabled: true,
  storage_backend: "local",
  supports_local_scan: true,
  supports_local_link: true,
  password_min_length: 5,
  password_max_length: 20,
  username_min_length: 3,
  username_max_length: 32,
};

export type AuthStatus = "checking" | "unauthenticated" | "authenticated";
export type AuthNoticeKind = "none" | "expired" | "timeout" | "connection" | "deleted";

function getSelectedTeamStorageKey(userId: string): string {
  return `${SELECTED_TEAM_STORAGE_PREFIX}.${userId}`;
}

export function readStoredTeamId(userId: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage.getItem(getSelectedTeamStorageKey(userId));
  } catch {
    return null;
  }
}

export function writeStoredTeamId(userId: string, teamId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(getSelectedTeamStorageKey(userId), teamId);
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

export function clearStoredTeamId(userId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(getSelectedTeamStorageKey(userId));
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

export function pickInitialTeamId(teams: TeamSummary[], userId: string, preferredTeamId?: string): string {
  if (teams.length === 0) {
    return "";
  }
  if (preferredTeamId && teams.some((t) => t.id === preferredTeamId)) {
    return preferredTeamId;
  }
  const stored = readStoredTeamId(userId);
  if (stored && teams.some((t) => t.id === stored)) {
    return stored;
  }
  const personal = teams.find((t) => t.is_personal);
  if (personal) {
    return personal.id;
  }
  return teams[0].id;
}

export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") {
    return "/home";
  }
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.startsWith("/login")
  ) {
    return "/home";
  }
  return trimmed;
}
