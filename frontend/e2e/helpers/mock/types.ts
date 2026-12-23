import type { Request, Route } from "@playwright/test";
import type {
  AuthConfig,
  AuthSession,
  AuthUser,
  DatasetSummary,
  EpisodeDetail,
  EpisodeEditorSummary,
  OverridablePermissionKey,
  PaginatedDatasetEpisodesResponse,
  PresenceParticipant,
  StorageSummaryResponse,
  TeamMemberSummary,
  TeamPermissions,
  TeamRole,
  TeamSummary,
} from "@/types/rovon";

const ROLE_BASE_PERMISSIONS: Record<TeamRole, TeamPermissions> = {
  owner: {
    can_view: true,
    can_edit: true,
    can_import: true,
    can_export: true,
    can_delete_dataset: true,
    can_move_dataset: true,
    can_manage_members: true,
    can_manage_team: true,
  },
  admin: {
    can_view: true,
    can_edit: true,
    can_import: true,
    can_export: true,
    can_delete_dataset: true,
    can_move_dataset: true,
    can_manage_members: true,
    can_manage_team: true,
  },
  editor: {
    can_view: true,
    can_edit: true,
    can_import: true,
    can_export: true,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
    can_manage_team: false,
  },
  viewer: {
    can_view: true,
    can_edit: false,
    can_import: false,
    can_export: false,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
    can_manage_team: false,
  },
  custom: {
    can_view: true,
    can_edit: false,
    can_import: false,
    can_export: false,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
    can_manage_team: false,
  },
};

export function resolvePermissions(
  role: TeamRole,
  overrides?: Partial<Record<OverridablePermissionKey, boolean>> | null,
): TeamPermissions {
  const base: TeamPermissions = { ...ROLE_BASE_PERMISSIONS[role] };
  if (role === "owner" || !overrides) {
    return base;
  }
  const keys: OverridablePermissionKey[] = [
    "can_edit",
    "can_import",
    "can_export",
    "can_delete_dataset",
    "can_move_dataset",
    "can_manage_members",
  ];
  for (const key of keys) {
    if (typeof overrides[key] === "boolean") {
      base[key] = overrides[key];
    }
  }
  return base;
}

export interface TeamRecord {
  id: string;
  slug: string;
  name: string;
  is_personal: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
  members: TeamMemberSummary[];
}

export interface DatasetEpisodeState {
  episodes: EpisodeDetail[];
  undoStack: Array<{ episodes: EpisodeDetail[]; label: string }>;
}

export interface TeamStorageCounters {
  managedCount: number;
  linkedCount: number;
  managedBytes: number;
  spriteBytes: number;
  spriteFiles: number;
  telemetryBytes: number;
  telemetryFiles: number;
}

export interface MockApiOptions {
  initialUser?: "alice01" | "bob01" | null;
  initialLocale?: "ja" | "en" | null;
  initialPresence?: PresenceParticipant[];
  simulateTaskConflictOnFirstSave?: {
    episodeId: string;
    serverTask: string;
    updatedByUser: EpisodeEditorSummary;
    reason?: "field_conflict" | "deleted" | "structure_changed";
    serverDeleted?: boolean;
  };
}

export interface MockApiState {
  users: AuthUser[];
  avatarPayloads: Map<string, { bytes: Buffer; contentType: string }>;
  passwords: Map<string, string>;
  activeUsername: string | null;
  authConfig: AuthConfig;
  teams: TeamRecord[];
  presenceRoster: PresenceParticipant[];
  simulatedConflictPending: MockApiOptions["simulateTaskConflictOnFirstSave"] | null;
  datasets: DatasetSummary[];
  teamStorageCounters: Map<string, TeamStorageCounters>;
  episodeStateByDataset: Map<string, DatasetEpisodeState>;
  makeMember: (
    user: AuthUser,
    role: TeamRole,
    overrides?: Partial<Record<OverridablePermissionKey, boolean>>,
  ) => TeamMemberSummary;
  syncMemberProfile: (member: TeamMemberSummary) => TeamMemberSummary;
  currentUser: () => AuthUser | null;
  currentSession: () => AuthSession | null;
  toTeamSummary: (team: TeamRecord, userId: string) => TeamSummary | null;
  buildStorageSummary: (user: AuthUser) => StorageSummaryResponse;
  buildPageResponse: (dataset: DatasetSummary) => PaginatedDatasetEpisodesResponse;
  findEpisodeLocation: (epId: string) => {
    datasetId: string;
    state: DatasetEpisodeState;
    index: number;
    episode: EpisodeDetail;
  } | null;
}

export interface RouteContext {
  route: Route;
  request: Request;
  url: URL;
  pathname: string;
  method: string;
  state: MockApiState;
}

export const fulfillJson = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

export const cloneEpisodeDetail = (detail: EpisodeDetail): EpisodeDetail =>
  JSON.parse(JSON.stringify(detail)) as EpisodeDetail;

export const cloneEpisodes = (episodes: EpisodeDetail[]): EpisodeDetail[] =>
  episodes.map(cloneEpisodeDetail);

export const renumberEpisodes = (episodes: EpisodeDetail[]) =>
  episodes.map((ep, idx) => ({
    ...ep,
    display_order: idx,
    episode_index: idx,
    sort_key: String(idx + 1).padStart(6, "0"),
  }));

export function buildHistory(state: DatasetEpisodeState) {
  const top = state.undoStack[state.undoStack.length - 1] ?? null;
  return {
    can_undo: state.undoStack.length > 0,
    can_redo: false,
    current_step: state.undoStack.length,
    total_steps: state.undoStack.length,
    current_action_label: top?.label ?? null,
    undo_label: top?.label ?? null,
    redo_label: null,
  };
}
