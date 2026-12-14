import type { Page, Route } from "@playwright/test";
import type {
  AssignableTeamRole,
  AuthConfig,
  AuthSession,
  AuthUser,
  CacheClearTarget,
  CameraInfo,
  ChangePasswordResponse,
  ClearPreviewCacheResponse,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeEditorSummary,
  EpisodeSummary,
  OverridablePermissionKey,
  PaginatedDatasetEpisodesResponse,
  PresenceParticipant,
  StorageSummaryResponse,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamPermissions,
  TeamPresenceResponse,
  TeamRole,
  TeamStorageBreakdown,
  TeamSummary,
  WorkspaceBootstrapResponse,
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

function resolvePermissions(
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

export const MOCK_USERS: Record<"alice01" | "bob01", AuthUser> = {
  alice01: {
    id: "user-alice",
    username: "alice01",
    display_name: "Alice Owner",
    email: null,
    show_email_to_team: false,
    avatar_url: null,
    role: "user",
    is_dev_account: false,
    created_at: "2026-01-01T00:00:00Z",
    last_login_at: "2026-12-10T00:00:00Z",
  },
  bob01: {
    id: "user-bob",
    username: "bob01",
    display_name: "Bob Viewer",
    email: null,
    show_email_to_team: false,
    avatar_url: null,
    role: "user",
    is_dev_account: false,
    created_at: "2026-01-02T00:00:00Z",
    last_login_at: "2026-12-10T00:00:00Z",
  },
};

const DEFAULT_CAMERAS: CameraInfo[] = [
  {
    key: "observation.images.top",
    label: "top",
    width: 640,
    height: 480,
    fps: 30,
    codec: "h264",
    pix_fmt: "yuv420p",
    is_depth_map: false,
  },
];

interface TeamRecord {
  id: string;
  slug: string;
  name: string;
  is_personal: boolean;
  is_default: boolean;
  episode_auto_lock: boolean;
  created_at: string;
  updated_at: string;
  members: TeamMemberSummary[];
}

interface DatasetEpisodeState {
  episodes: EpisodeDetail[];
  undoStack: Array<{ episodes: EpisodeDetail[]; label: string }>;
}

const cloneEpisodeDetail = (detail: EpisodeDetail): EpisodeDetail =>
  JSON.parse(JSON.stringify(detail)) as EpisodeDetail;

const cloneEpisodes = (episodes: EpisodeDetail[]): EpisodeDetail[] =>
  episodes.map(cloneEpisodeDetail);

export interface MockApiOptions {
  initialUser?: "alice01" | "bob01" | null;
  initialAutoLockTeamIds?: string[];
  initialPresence?: PresenceParticipant[];
  simulateTaskConflictOnFirstSave?: {
    episodeId: string;
    serverTask: string;
    updatedByUser: EpisodeEditorSummary;
  };
}

/**
 * Install a stateful in-memory Rovon API router on a Playwright `Page`.
 *
 * Why: Smoke E2E specs verify end-to-end Next.js routing, auth redirects, localStorage
 * preferences, RBAC UI gating, and Studio curation flows deterministically without mutating
 * a shared PostgreSQL database or encoding MP4 fixtures on every run.
 */
export async function installMockRovonApi(page: Page, options: MockApiOptions = {}) {
  const users: AuthUser[] = [
    { ...MOCK_USERS.alice01 },
    { ...MOCK_USERS.bob01 },
  ];
  const avatarPayloads = new Map<string, { bytes: Buffer; contentType: string }>();
  const passwords = new Map<string, string>([
    ["alice01", "TestPass123"],
    ["bob01", "TestPass123"],
  ]);
  let activeUsername: string | null =
    options.initialUser === undefined ? "alice01" : options.initialUser;

  const authConfig: AuthConfig = {
    dev_mode_enabled: false,
    registration_enabled: true,
    password_min_length: 5,
    password_max_length: 20,
    username_min_length: 3,
    username_max_length: 32,
  };

  const makeMember = (
    user: AuthUser,
    role: TeamRole,
    overrides: Partial<Record<OverridablePermissionKey, boolean>> = {},
  ): TeamMemberSummary => ({
    user_id: user.id,
    username: user.username,
    display_name: user.display_name,
    email: user.show_email_to_team && user.email ? user.email : null,
    avatar_url: user.avatar_url,
    role,
    custom_permissions: { ...overrides },
    effective_permissions: resolvePermissions(role, overrides),
    joined_at: "2026-06-01T00:00:00Z",
  });

  const syncMemberProfile = (member: TeamMemberSummary): TeamMemberSummary => {
    const latest = users.find((u) => u.id === member.user_id);
    if (!latest) {
      return member;
    }
    return {
      ...member,
      display_name: latest.display_name,
      email: latest.show_email_to_team && latest.email ? latest.email : null,
      avatar_url: latest.avatar_url,
    };
  };

  const teams: TeamRecord[] = [
    {
      id: "team-personal-alice",
      slug: "personal-alice",
      name: "Alice Personal",
      is_personal: true,
      is_default: false,
      episode_auto_lock: false,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
      members: [makeMember(MOCK_USERS.alice01, "owner")],
    },
    {
      id: "team-shared-lab",
      slug: "robotics-lab",
      name: "Robotics Lab",
      is_personal: false,
      is_default: false,
      episode_auto_lock: options.initialAutoLockTeamIds?.includes("team-shared-lab") ?? false,
      created_at: "2026-02-01T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
      members: [makeMember(MOCK_USERS.alice01, "owner")],
    },
    {
      id: "team-personal-bob",
      slug: "personal-bob",
      name: "Bob Personal",
      is_personal: true,
      is_default: false,
      episode_auto_lock: false,
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
      members: [makeMember(MOCK_USERS.bob01, "owner")],
    },
  ];

  let presenceRoster: PresenceParticipant[] = [...(options.initialPresence ?? [])];
  let simulatedConflictPending = options.simulateTaskConflictOnFirstSave ?? null;

  const datasets: DatasetSummary[] = [
    {
      id: "ds-so101",
      name: "so101_pick_cube",
      team_id: "team-personal-alice",
      team_name: "Alice Personal",
      created_by: MOCK_USERS.alice01.id,
      codebase_version: "v3.0",
      robot_type: "so101",
      fps: 30,
      total_episodes: 3,
      active_episodes: 3,
      deleted_episodes: 0,
      total_frames: 270,
      total_tasks: 1,
      cameras: DEFAULT_CAMERAS,
      state_info: {
        feature_key: "observation.state",
        dtype: "float32",
        dimension: 2,
        axis_names: ["shoulder_pan.pos", "gripper.pos"],
      },
      action_info: {
        feature_key: "action",
        dtype: "float32",
        dimension: 2,
        axis_names: ["shoulder_pan.pos", "gripper.pos"],
      },
      updated_at: "2026-12-01T10:00:00Z",
    },
    {
      id: "ds-lekiwi",
      name: "lekiwi_kitchen_nav",
      team_id: "team-personal-alice",
      team_name: "Alice Personal",
      created_by: MOCK_USERS.alice01.id,
      codebase_version: "v3.0",
      robot_type: "lekiwi",
      fps: 30,
      total_episodes: 12,
      active_episodes: 12,
      deleted_episodes: 0,
      total_frames: 1080,
      total_tasks: 2,
      cameras: DEFAULT_CAMERAS,
      state_info: {
        feature_key: "observation.state",
        dtype: "float32",
        dimension: 2,
        axis_names: ["x.vel", "y.vel"],
      },
      action_info: {
        feature_key: "action",
        dtype: "float32",
        dimension: 2,
        axis_names: ["x.vel", "y.vel"],
      },
      updated_at: "2026-12-09T12:00:00Z",
    },
    {
      id: "ds-shared",
      name: "shared_lab_eval",
      team_id: "team-shared-lab",
      team_name: "Robotics Lab",
      created_by: MOCK_USERS.alice01.id,
      codebase_version: "v3.0",
      robot_type: "so101",
      fps: 30,
      total_episodes: 2,
      active_episodes: 2,
      deleted_episodes: 0,
      total_frames: 180,
      total_tasks: 1,
      cameras: DEFAULT_CAMERAS,
      state_info: {
        feature_key: "observation.state",
        dtype: "float32",
        dimension: 2,
        axis_names: ["shoulder_pan.pos", "gripper.pos"],
      },
      action_info: {
        feature_key: "action",
        dtype: "float32",
        dimension: 2,
        axis_names: ["shoulder_pan.pos", "gripper.pos"],
      },
      updated_at: "2026-12-08T08:00:00Z",
    },
  ];

  const teamStorageCounters = new Map<
    string,
    {
      managedCount: number;
      linkedCount: number;
      managedBytes: number;
      spriteBytes: number;
      spriteFiles: number;
      telemetryBytes: number;
      telemetryFiles: number;
    }
  >([
    [
      "team-personal-alice",
      {
        managedCount: 2,
        linkedCount: 0,
        managedBytes: 120 * 1024 * 1024,
        spriteBytes: 4 * 1024 * 1024,
        spriteFiles: 8,
        telemetryBytes: 2 * 1024 * 1024,
        telemetryFiles: 4,
      },
    ],
    [
      "team-shared-lab",
      {
        managedCount: 1,
        linkedCount: 1,
        managedBytes: 64 * 1024 * 1024,
        spriteBytes: 3 * 1024 * 1024,
        spriteFiles: 5,
        telemetryBytes: 1 * 1024 * 1024,
        telemetryFiles: 2,
      },
    ],
    [
      "team-personal-bob",
      {
        managedCount: 0,
        linkedCount: 0,
        managedBytes: 0,
        spriteBytes: 512 * 1024,
        spriteFiles: 2,
        telemetryBytes: 256 * 1024,
        telemetryFiles: 1,
      },
    ],
  ]);

  const buildStorageSummary = (user: AuthUser): StorageSummaryResponse => {
    const userTeams = teams.filter((t) => t.members.some((m) => m.user_id === user.id));
    const breakdowns: TeamStorageBreakdown[] = userTeams.map((t) => {
      const member = t.members.find((m) => m.user_id === user.id)!;
      const stats = teamStorageCounters.get(t.id) ?? {
        managedCount: 0,
        linkedCount: 0,
        managedBytes: 0,
        spriteBytes: 0,
        spriteFiles: 0,
        telemetryBytes: 0,
        telemetryFiles: 0,
      };
      return {
        team_id: t.id,
        team_name: t.name,
        is_personal: t.is_personal,
        my_role: member.role,
        can_clear_cache: member.effective_permissions.can_edit,
        dataset_count: stats.managedCount + stats.linkedCount,
        managed_dataset_count: stats.managedCount,
        linked_dataset_count: stats.linkedCount,
        managed_dataset_bytes: stats.managedBytes,
        sprite_cache_bytes: stats.spriteBytes,
        sprite_cache_files: stats.spriteFiles,
        telemetry_cache_bytes: stats.telemetryBytes,
        telemetry_cache_files: stats.telemetryFiles,
        total_cache_bytes: stats.spriteBytes + stats.telemetryBytes,
      };
    });

    const totalManagedCount = breakdowns.reduce((acc, item) => acc + item.managed_dataset_count, 0);
    const totalLinkedCount = breakdowns.reduce((acc, item) => acc + item.linked_dataset_count, 0);
    const totalManagedBytes = breakdowns.reduce((acc, item) => acc + item.managed_dataset_bytes, 0);
    const totalSpriteBytes = breakdowns.reduce((acc, item) => acc + item.sprite_cache_bytes, 0);
    const totalSpriteFiles = breakdowns.reduce((acc, item) => acc + item.sprite_cache_files, 0);
    const totalTelemetryBytes = breakdowns.reduce((acc, item) => acc + item.telemetry_cache_bytes, 0);
    const totalTelemetryFiles = breakdowns.reduce((acc, item) => acc + item.telemetry_cache_files, 0);

    const editable = breakdowns.filter((item) => item.can_clear_cache);
    const clearableSpriteBytes = editable.reduce((acc, item) => acc + item.sprite_cache_bytes, 0);
    const clearableSpriteFiles = editable.reduce((acc, item) => acc + item.sprite_cache_files, 0);
    const clearableTelemetryBytes = editable.reduce(
      (acc, item) => acc + item.telemetry_cache_bytes,
      0,
    );
    const clearableTelemetryFiles = editable.reduce(
      (acc, item) => acc + item.telemetry_cache_files,
      0,
    );

    const volume = {
      total_bytes: 500 * 1024 * 1024 * 1024,
      used_bytes: 150 * 1024 * 1024 * 1024,
      free_bytes: 350 * 1024 * 1024 * 1024,
    };

    return {
      datasets_volume: volume,
      cache_volume: volume,
      cache_on_same_volume: true,
      total_dataset_count: totalManagedCount + totalLinkedCount,
      managed_dataset_count: totalManagedCount,
      linked_dataset_count: totalLinkedCount,
      managed_dataset_bytes: totalManagedBytes,
      sprite_cache_bytes: totalSpriteBytes,
      sprite_cache_files: totalSpriteFiles,
      telemetry_cache_bytes: totalTelemetryBytes,
      telemetry_cache_files: totalTelemetryFiles,
      total_cache_bytes: totalSpriteBytes + totalTelemetryBytes,
      clearable_sprite_cache_bytes: clearableSpriteBytes,
      clearable_sprite_cache_files: clearableSpriteFiles,
      clearable_telemetry_cache_bytes: clearableTelemetryBytes,
      clearable_telemetry_cache_files: clearableTelemetryFiles,
      clearable_total_cache_bytes: clearableSpriteBytes + clearableTelemetryBytes,
      clearable_team_count: editable.length,
      teams: breakdowns,
      computed_at: "2026-12-14T12:00:00Z",
    };
  };

  const makeEpisodeDetail = (dataset: DatasetSummary, initialTask: string): EpisodeDetail => ({
    id: `${dataset.id}-ep-0`,
    dataset_id: dataset.id,
    sort_key: "000001",
    version: 1,
    display_order: 0,
    episode_index: 0,
    robot_type: dataset.robot_type,
    fps: dataset.fps,
    length: 90,
    duration_s: 3.0,
    tasks: [initialTask],
    task_summary: initialTask,
    is_deleted: false,
    clips: [
      {
        clip_index: 0,
        source_episode_id: `${dataset.id}-src-0`,
        source_episode_index: 0,
        source_total_frames: 90,
        start_frame: 0,
        end_frame: 89,
        frame_count: 90,
        timeline_start_frame: 0,
        timeline_end_frame: 89,
        fps: dataset.fps,
        chunk_index: 0,
        file_index: 0,
        from_timestamp: 0,
        to_timestamp: 3.0,
        cameras: [
          {
            camera_key: "observation.images.top",
            label: "top",
            chunk_index: 0,
            file_index: 0,
            relative_path: "videos/observation.images.top/chunk-000/file-000.mp4",
            from_timestamp: 0,
            to_timestamp: 3.0,
            source_from_timestamp: 0,
            source_to_timestamp: 3.0,
            width: 640,
            height: 480,
            fps: 30,
            codec: "h264",
            stream_url: `/api/datasets/${dataset.id}/videos/observation.images.top/0/0`,
          },
        ],
      },
    ],
    clip_boundaries: [0],
    is_trimmed: false,
    is_merged: false,
    cameras: [
      {
        camera_key: "observation.images.top",
        label: "top",
        chunk_index: 0,
        file_index: 0,
        relative_path: "videos/observation.images.top/chunk-000/file-000.mp4",
        from_timestamp: 0,
        to_timestamp: 3.0,
        width: 640,
        height: 480,
        fps: 30,
        codec: "h264",
        stream_url: `/api/datasets/${dataset.id}/videos/observation.images.top/0/0`,
      },
    ],
    state_info: dataset.state_info,
    action_info: dataset.action_info,
    parquet_columns: [],
    preview_rows: [],
    history: {
      can_undo: false,
      can_redo: false,
      current_step: 0,
      total_steps: 0,
      current_action_label: null,
      undo_label: null,
      redo_label: null,
    },
  });

  const episodeStateByDataset = new Map<string, DatasetEpisodeState>([
    [
      "ds-so101",
      {
        episodes: [makeEpisodeDetail(datasets[0], "Pick up the red cube")],
        undoStack: [],
      },
    ],
    [
      "ds-lekiwi",
      {
        episodes: [makeEpisodeDetail(datasets[1], "Navigate to the kitchen table")],
        undoStack: [],
      },
    ],
    [
      "ds-shared",
      {
        episodes: [
          makeEpisodeDetail(datasets[2], "Evaluate shared grasping policy"),
          {
            ...makeEpisodeDetail(datasets[2], "Evaluate shared placing policy"),
            id: "ds-shared-ep-1",
            sort_key: "000002",
            display_order: 1,
            episode_index: 1,
          },
        ],
        undoStack: [],
      },
    ],
  ]);

  const currentUser = (): AuthUser | null =>
    activeUsername ? (users.find((u) => u.username === activeUsername) ?? null) : null;

  const currentSession = (): AuthSession | null => {
    const user = currentUser();
    if (!user) {
      return null;
    }
    return {
      user,
      auth_mode: "password",
      expires_at: "2026-12-31T23:59:59Z",
    };
  };

  const toTeamSummary = (team: TeamRecord, userId: string): TeamSummary | null => {
    const membership = team.members.find((m) => m.user_id === userId);
    if (!membership) {
      return null;
    }
    return {
      id: team.id,
      slug: team.slug,
      name: team.name,
      is_personal: team.is_personal,
      is_default: team.is_default,
      my_role: membership.role,
      my_permissions: membership.effective_permissions,
      member_count: team.members.length,
      dataset_count: datasets.filter((d) => d.team_id === team.id).length,
      episode_auto_lock: Boolean(team.episode_auto_lock && !team.is_personal),
      created_at: team.created_at,
      updated_at: team.updated_at,
    };
  };

  const buildHistory = (state: DatasetEpisodeState): EditHistoryState => {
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
  };

  const toEpisodeSummary = (detail: EpisodeDetail): EpisodeSummary => ({
    id: detail.id,
    dataset_id: detail.dataset_id,
    sort_key: detail.sort_key,
    version: detail.version,
    display_order: detail.display_order,
    episode_index: detail.episode_index,
    length: detail.length,
    duration_s: detail.duration_s,
    tasks: detail.tasks,
    task_summary: detail.task_summary,
    is_deleted: detail.is_deleted,
    clip_count: detail.clips.length,
    is_trimmed: detail.is_trimmed,
    is_merged: detail.is_merged,
    is_edited: detail.is_trimmed || detail.is_merged,
    preview_source_episode_index: 0,
    preview_start_frame: 0,
  });

  const buildPageResponse = (dataset: DatasetSummary): PaginatedDatasetEpisodesResponse => {
    const epState = episodeStateByDataset.get(dataset.id)!;
    const history = buildHistory(epState);
    const episodesWithHistory = epState.episodes.map((ep) => ({ ...ep, history }));
    const firstActive = episodesWithHistory.find((ep) => !ep.is_deleted) ?? episodesWithHistory[0];
    const deletedCount = episodesWithHistory.filter((ep) => ep.is_deleted).length;
    return {
      dataset_id: dataset.id,
      robot_type: dataset.robot_type,
      fps: dataset.fps,
      video_stream_url_template: `/api/datasets/${dataset.id}/videos/{camera_key}/{chunk_index}/{file_index}`,
      cameras: dataset.cameras,
      state_info: dataset.state_info,
      action_info: dataset.action_info,
      history,
      total_count: episodesWithHistory.length,
      active_count: episodesWithHistory.length - deletedCount,
      deleted_count: deletedCount,
      offset: 0,
      limit: 200,
      has_more: false,
      next_cursor: null,
      episodes: episodesWithHistory.map(toEpisodeSummary),
      initial_episode_detail: firstActive ?? null,
    };
  };

  const renumberEpisodes = (episodes: EpisodeDetail[]) =>
    episodes.map((ep, idx) => ({
      ...ep,
      display_order: idx,
      episode_index: idx,
      sort_key: String(idx + 1).padStart(6, "0"),
    }));

  const findEpisodeLocation = (epId: string) => {
    for (const [datasetId, state] of episodeStateByDataset.entries()) {
      const idx = state.episodes.findIndex((ep) => ep.id === epId);
      if (idx >= 0) {
        return { datasetId, state, index: idx, episode: state.episodes[idx] };
      }
    }
    return null;
  };

  const fulfillJson = (route: Route, body: unknown, status = 200) =>
    route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method().toUpperCase();

    if (pathname === "/api/auth/config" && method === "GET") {
      return fulfillJson(route, authConfig);
    }

    if (pathname === "/api/auth/me" && method === "GET") {
      const session = currentSession();
      if (!session) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      return fulfillJson(route, session);
    }

    if (pathname === "/api/auth/register" && method === "POST") {
      const body = request.postDataJSON() as {
        username?: string;
        password?: string;
        display_name?: string | null;
      };
      const username = (body.username ?? "").trim();
      const password = body.password ?? "";
      if (users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return fulfillJson(route, { detail: "Username is already taken." }, 409);
      }
      const newUser: AuthUser = {
        id: `user-${username}`,
        username,
        display_name: body.display_name?.trim() || username,
        email: null,
        show_email_to_team: false,
        avatar_url: null,
        role: "user",
        is_dev_account: false,
        created_at: new Date().toISOString(),
        last_login_at: new Date().toISOString(),
      };
      users.push(newUser);
      passwords.set(username, password);
      teams.push({
        id: `team-personal-${username}`,
        slug: `personal-${username}`,
        name: `${newUser.display_name} Personal`,
        is_personal: true,
        is_default: false,
        episode_auto_lock: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        members: [makeMember(newUser, "owner")],
      });
      activeUsername = username;
      return fulfillJson(route, currentSession(), 201);
    }

    if (pathname === "/api/auth/login" && method === "POST") {
      const body = request.postDataJSON() as { username?: string; password?: string };
      const rawKey = (body.username ?? "").trim();
      const matchedUser = users.find((u) => u.username.toLowerCase() === rawKey.toLowerCase());
      const expectedPw = matchedUser ? passwords.get(matchedUser.username) : undefined;
      if (matchedUser && expectedPw && body.password === expectedPw) {
        activeUsername = matchedUser.username;
        return fulfillJson(route, currentSession());
      }
      return fulfillJson(route, { detail: "Invalid username or password." }, 401);
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      activeUsername = null;
      return fulfillJson(route, { ok: true });
    }

    if (pathname === "/api/auth/username" && method === "PATCH") {
      const session = currentSession();
      if (!session) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      if (session.user.is_dev_account) {
        return fulfillJson(
          route,
          { detail: "Development account username cannot be changed." },
          403,
        );
      }
      const body = (request.postDataJSON() ?? {}) as {
        username?: string;
        current_password?: string;
      };
      const nextUsername = (body.username ?? "").trim();
      const currentPw = body.current_password ?? "";
      const expectedPw = passwords.get(session.user.username);
      if (!expectedPw || currentPw !== expectedPw) {
        return fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      }
      if (nextUsername === session.user.username) {
        return fulfillJson(
          route,
          { detail: "New username must be different from your current username." },
          400,
        );
      }
      const normalized = nextUsername.toLowerCase();
      if (["dev", "guest", "system", "root", "admin", "anonymous"].includes(normalized)) {
        return fulfillJson(
          route,
          { detail: `Username '${nextUsername}' is reserved and cannot be used.` },
          400,
        );
      }
      if (users.some((u) => u.id !== session.user.id && u.username.toLowerCase() === normalized)) {
        return fulfillJson(route, { detail: "This username is already taken." }, 409);
      }

      const oldUsername = session.user.username;
      session.user.username = nextUsername;
      passwords.delete(oldUsername);
      passwords.set(nextUsername, expectedPw);
      activeUsername = nextUsername;
      for (const team of teams) {
        for (const member of team.members) {
          if (member.user_id === session.user.id) {
            member.username = nextUsername;
          }
        }
      }
      return fulfillJson(route, currentSession());
    }

    if (pathname === "/api/auth/password" && method === "PUT") {
      const session = currentSession();
      if (!session) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      if (session.user.is_dev_account) {
        return fulfillJson(
          route,
          { detail: "Development account password cannot be changed." },
          403,
        );
      }
      const body = (request.postDataJSON() ?? {}) as {
        current_password?: string;
        new_password?: string;
      };
      const currentPw = body.current_password ?? "";
      const newPw = body.new_password ?? "";
      const expectedPw = passwords.get(session.user.username);
      if (!expectedPw || currentPw !== expectedPw) {
        return fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      }
      if (newPw === currentPw) {
        return fulfillJson(
          route,
          { detail: "New password must be different from current password." },
          400,
        );
      }
      passwords.set(session.user.username, newPw);
      const resp: ChangePasswordResponse = {
        session: currentSession()!,
        revoked_other_sessions: 1,
      };
      return fulfillJson(route, resp);
    }

    if (pathname === "/api/auth/delete-account" && method === "POST") {
      const session = currentSession();
      if (!session) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      const body = request.postDataJSON() as { password?: string };
      if (session.user.is_dev_account) {
        return fulfillJson(route, { detail: "Development account cannot be deleted." }, 403);
      }
      if (body.password !== "TestPass123") {
        return fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      }
      const ownedShared = teams.some(
        (team) =>
          !team.is_personal &&
          team.members.some((m) => m.user_id === session.user.id && m.role === "owner"),
      );
      if (ownedShared) {
        return fulfillJson(
          route,
          {
            detail:
              "Transfer ownership of or delete shared teams you own before deleting your account.",
          },
          409,
        );
      }
      const personalTeam = teams.find(
        (team) =>
          team.is_personal && team.members.some((m) => m.user_id === session.user.id),
      );
      const personalDatasetCount = personalTeam
        ? datasets.filter((ds) => ds.team_id === personalTeam.id).length
        : 0;
      const deletedUsername = session.user.username;
      const userIdx = users.findIndex((u) => u.id === session.user.id);
      if (userIdx >= 0) {
        users.splice(userIdx, 1);
      }
      passwords.delete(deletedUsername);
      activeUsername = null;
      return fulfillJson(route, {
        ok: true,
        deleted_username: deletedUsername,
        deleted_personal_datasets: personalDatasetCount,
      });
    }

    const user = currentUser();
    if (!user) {
      return fulfillJson(route, { detail: "Authentication required." }, 401);
    }

    if (pathname === "/api/auth/profile" && method === "PATCH") {
      const body = request.postDataJSON() as {
        display_name?: string;
        email?: string | null;
        show_email_to_team?: boolean;
      };
      const cleanedName = (body.display_name ?? "").trim();
      if (!cleanedName) {
        return fulfillJson(route, { detail: "Display name is required." }, 422);
      }
      const cleanedEmail = body.email ? body.email.trim().toLowerCase() : null;
      user.display_name = cleanedName;
      user.email = cleanedEmail || null;
      user.show_email_to_team = Boolean(user.email && body.show_email_to_team);
      return fulfillJson(route, currentSession());
    }

    if (pathname === "/api/auth/profile/avatar" && method === "PUT") {
      const bodyBuffer = request.postDataBuffer() ?? Buffer.alloc(0);
      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      avatarPayloads.set(user.id, {
        bytes: bodyBuffer.length > 0 ? tinyPng : tinyPng,
        contentType: "image/png",
      });
      user.avatar_url = `/api/users/${user.id}/avatar?v=${Date.now()}`;
      return fulfillJson(route, currentSession());
    }

    if (pathname === "/api/auth/profile/avatar" && method === "DELETE") {
      avatarPayloads.delete(user.id);
      user.avatar_url = null;
      return fulfillJson(route, currentSession());
    }

    const userAvatarMatch = /^\/api\/users\/([^/]+)\/avatar$/.exec(pathname);
    if (userAvatarMatch && method === "GET") {
      const targetUserId = decodeURIComponent(userAvatarMatch[1]);
      const sharesTeam =
        targetUserId === user.id ||
        teams.some(
          (t) =>
            t.members.some((m) => m.user_id === user.id) &&
            t.members.some((m) => m.user_id === targetUserId),
        );
      const stored = avatarPayloads.get(targetUserId);
      if (!sharesTeam || !stored) {
        return fulfillJson(route, { detail: "Avatar not found." }, 404);
      }
      return route.fulfill({
        status: 200,
        contentType: stored.contentType,
        body: stored.bytes,
      });
    }

    // Teams list
    if (pathname === "/api/teams" && method === "GET") {
      const list = teams
        .map((team) => toTeamSummary(team, user.id))
        .filter((item): item is TeamSummary => item !== null);
      return fulfillJson(route, list);
    }

    // Team settings (episode_auto_lock)
    const teamSettingsMatch = /^\/api\/teams\/([^/]+)\/settings$/.exec(pathname);
    if (teamSettingsMatch && method === "PATCH") {
      const teamId = decodeURIComponent(teamSettingsMatch[1]);
      const record = teams.find((t) => t.id === teamId);
      const summary = record ? toTeamSummary(record, user.id) : null;
      if (!record || !summary) {
        return fulfillJson(route, { detail: "Team not found." }, 404);
      }
      if (!summary.my_permissions.can_manage_members) {
        return fulfillJson(route, { detail: "Insufficient permissions." }, 403);
      }
      if (record.is_personal) {
        return fulfillJson(
          route,
          { detail: "Auto episode lock is not available for Personal teams." },
          400,
        );
      }
      const body = request.postDataJSON() as { episode_auto_lock: boolean };
      record.episode_auto_lock = Boolean(body.episode_auto_lock);
      if (!record.episode_auto_lock) {
        const teamDsIds = new Set(datasets.filter((d) => d.team_id === teamId).map((d) => d.id));
        presenceRoster = presenceRoster.map((p) =>
          teamDsIds.has(p.dataset_id)
            ? { ...p, has_lock: false, mode: p.can_edit && p.episode_id ? "editing" : "viewing" }
            : p,
        );
      }
      return fulfillJson(route, toTeamSummary(record, user.id));
    }

    // Team presence roster
    const teamPresenceMatch = /^\/api\/teams\/([^/]+)\/presence$/.exec(pathname);
    if (teamPresenceMatch && method === "GET") {
      const teamId = decodeURIComponent(teamPresenceMatch[1]);
      const record = teams.find((t) => t.id === teamId);
      if (!record) {
        return fulfillJson(route, { detail: "Team not found." }, 404);
      }
      const teamDsIds = new Set(datasets.filter((d) => d.team_id === teamId).map((d) => d.id));
      const byDs = new Map<string, PresenceParticipant[]>();
      for (const p of presenceRoster) {
        if (!teamDsIds.has(p.dataset_id)) continue;
        const arr = byDs.get(p.dataset_id);
        if (arr) arr.push(p);
        else byDs.set(p.dataset_id, [p]);
      }
      const payload: TeamPresenceResponse = {
        team_id: teamId,
        datasets: Array.from(byDs.entries()).map(([dataset_id, participants]) => ({
          dataset_id,
          participants,
        })),
      };
      return fulfillJson(route, payload);
    }

    // Team detail & deletion
    const teamDetailMatch = /^\/api\/teams\/([^/]+)$/.exec(pathname);
    if (teamDetailMatch && method === "GET") {
      const teamId = decodeURIComponent(teamDetailMatch[1]);
      const record = teams.find((t) => t.id === teamId);
      const summary = record ? toTeamSummary(record, user.id) : null;
      if (!record || !summary) {
        return fulfillJson(route, { detail: "Team not found." }, 404);
      }
      const payload: TeamDetailResponse = {
        team: summary,
        members: record.members.map(syncMemberProfile),
      };
      return fulfillJson(route, payload);
    }
    if (teamDetailMatch && method === "DELETE") {
      const teamId = decodeURIComponent(teamDetailMatch[1]);
      const idx = teams.findIndex((t) => t.id === teamId);
      if (idx < 0) {
        return fulfillJson(route, { detail: "Team not found." }, 404);
      }
      const record = teams[idx];
      if (record.is_personal || record.is_default) {
        return fulfillJson(route, { detail: "System teams cannot be deleted." }, 400);
      }
      teams.splice(idx, 1);
      return fulfillJson(route, { ok: true, deleted_team_id: teamId, team_name: record.name });
    }

    // Add team member
    const addMemberMatch = /^\/api\/teams\/([^/]+)\/members$/.exec(pathname);
    if (addMemberMatch && method === "POST") {
      const teamId = decodeURIComponent(addMemberMatch[1]);
      const record = teams.find((t) => t.id === teamId);
      if (!record) {
        return fulfillJson(route, { detail: "Team not found." }, 404);
      }
      const body = request.postDataJSON() as {
        username: string;
        role: AssignableTeamRole;
        custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
      };
      const targetUser = users.find((u) => u.username === body.username);
      if (!targetUser) {
        return fulfillJson(route, { detail: "User not found." }, 404);
      }
      const member = makeMember(targetUser, body.role, body.custom_permissions ?? {});
      record.members = [...record.members.filter((m) => m.user_id !== targetUser.id), member];
      return fulfillJson(route, member, 201);
    }

    // Update / remove team member
    const memberItemMatch = /^\/api\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
    if (memberItemMatch && method === "PATCH") {
      const teamId = decodeURIComponent(memberItemMatch[1]);
      const targetUserId = decodeURIComponent(memberItemMatch[2]);
      const record = teams.find((t) => t.id === teamId);
      const existing = record?.members.find((m) => m.user_id === targetUserId);
      if (!record || !existing) {
        return fulfillJson(route, { detail: "Member not found." }, 404);
      }
      const body = request.postDataJSON() as {
        role: AssignableTeamRole;
        custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
      };
      const updated: TeamMemberSummary = {
        ...existing,
        role: body.role,
        custom_permissions: { ...(body.custom_permissions ?? {}) },
        effective_permissions: resolvePermissions(body.role, body.custom_permissions),
      };
      record.members = record.members.map((m) => (m.user_id === targetUserId ? updated : m));
      return fulfillJson(route, updated);
    }

    // Datasets list
    if (pathname === "/api/datasets" && method === "GET") {
      const teamId = url.searchParams.get("team_id");
      const userTeamIds = new Set(
        teams
          .filter((t) => t.members.some((m) => m.user_id === user.id))
          .map((t) => t.id),
      );
      const visible = datasets.filter(
        (ds) => userTeamIds.has(ds.team_id) && (!teamId || ds.team_id === teamId),
      );
      return fulfillJson(route, visible);
    }

    // Workspace bootstrap for Curation Studio
    if (pathname === "/api/workspace/bootstrap" && method === "GET") {
      const requestedDatasetId = url.searchParams.get("dataset_id");
      const userTeams = teams
        .map((team) => toTeamSummary(team, user.id))
        .filter((item): item is TeamSummary => item !== null);
      const targetDataset =
        datasets.find(
          (ds) => ds.id === requestedDatasetId && userTeams.some((t) => t.id === ds.team_id),
        ) ?? null;
      const selectedTeam = targetDataset
        ? (userTeams.find((t) => t.id === targetDataset.team_id) ?? null)
        : (userTeams[0] ?? null);
      const teamDatasets = selectedTeam
        ? datasets.filter((ds) => ds.team_id === selectedTeam.id)
        : [];
      const payload: WorkspaceBootstrapResponse = {
        teams: userTeams,
        selected_team_id: selectedTeam?.id ?? null,
        selected_team_role: selectedTeam?.my_role ?? null,
        selected_team_permissions: selectedTeam?.my_permissions ?? null,
        datasets: teamDatasets,
        selected_dataset_id: targetDataset?.id ?? null,
        initial_page: targetDataset ? buildPageResponse(targetDataset) : null,
      };
      return fulfillJson(route, payload);
    }

    // Paginated episodes
    const pageMatch = /^\/api\/datasets\/([^/]+)\/episodes\/page$/.exec(pathname);
    if (pageMatch && method === "GET") {
      const datasetId = decodeURIComponent(pageMatch[1]);
      const ds = datasets.find((d) => d.id === datasetId);
      if (!ds) {
        return fulfillJson(route, { detail: "Dataset not found." }, 404);
      }
      return fulfillJson(route, buildPageResponse(ds));
    }

    // Episode task edit
    const taskMatch = /^\/api\/episodes\/([^/]+)\/task$/.exec(pathname);
    if (taskMatch && method === "PATCH") {
      const epId = decodeURIComponent(taskMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      const dsObj = datasets.find((d) => d.id === loc.datasetId);
      const teamRec = dsObj ? teams.find((t) => t.id === dsObj.team_id) : undefined;
      const body = request.postDataJSON() as { task_text: string; expected_version?: number };
      const rawActor = request.headers()["x-rovon-actor-id"] || "default";
      const scopedActor = `${user.id}:${rawActor}`;
      if (teamRec?.episode_auto_lock && !teamRec.is_personal) {
        const lockHolder = presenceRoster.find(
          (p) => p.episode_id === epId && p.has_lock && p.actor_id !== scopedActor,
        );
        if (lockHolder) {
          return fulfillJson(
            route,
            {
              detail: {
                code: "episode_locked",
                message: `Episode is currently locked by ${lockHolder.display_name}`,
                episode_id: epId,
                locked_by: lockHolder,
              },
            },
            423,
          );
        }
      }
      if (simulatedConflictPending && simulatedConflictPending.episodeId === epId) {
        const conflictCfg = simulatedConflictPending;
        simulatedConflictPending = null;
        loc.state.episodes[loc.index] = {
          ...loc.episode,
          version: (loc.episode.version ?? 1) + 1,
          tasks: [conflictCfg.serverTask],
          task_summary: conflictCfg.serverTask,
          updated_at: new Date().toISOString(),
          updated_by_user: conflictCfg.updatedByUser,
        };
        return fulfillJson(route, { detail: "Episode was modified by another editor." }, 409);
      }
      if (
        body.expected_version !== undefined &&
        (loc.episode.version ?? 1) !== body.expected_version
      ) {
        return fulfillJson(route, { detail: "Episode was modified by another editor." }, 409);
      }
      const nextTask = body.task_text.trim();
      loc.state.undoStack.push({
        episodes: cloneEpisodes(loc.state.episodes),
        label: "Update task",
      });
      loc.state.episodes[loc.index] = {
        ...loc.episode,
        version: (loc.episode.version ?? 1) + 1,
        tasks: [nextTask],
        task_summary: nextTask,
        updated_at: new Date().toISOString(),
        updated_by_user: {
          user_id: user.id,
          username: user.username,
          display_name: user.display_name,
          avatar_url: user.avatar_url,
        },
      };
      const history = buildHistory(loc.state);
      const detail = { ...loc.state.episodes[loc.index], history };
      const result: EditMutationResult = {
        dataset_id: loc.datasetId,
        action_label: "Update task",
        affected_episode_ids: [detail.id],
        selected_episode_id: detail.id,
        history,
        episode_detail: detail,
      };
      return fulfillJson(route, result);
    }

    // Episode soft delete & restore
    const epRestoreMatch = /^\/api\/episodes\/([^/]+)\/restore$/.exec(pathname);
    if (epRestoreMatch && method === "POST") {
      const epId = decodeURIComponent(epRestoreMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      loc.state.undoStack.push({
        episodes: cloneEpisodes(loc.state.episodes),
        label: "Restore episode",
      });
      loc.state.episodes[loc.index] = {
        ...loc.episode,
        version: (loc.episode.version ?? 1) + 1,
        is_deleted: false,
      };
      const updated = loc.state.episodes[loc.index];
      return fulfillJson(route, {
        id: updated.id,
        dataset_id: loc.datasetId,
        episode_index: updated.episode_index,
        version: updated.version,
        is_deleted: false,
        history: buildHistory(loc.state),
      });
    }

    const epDeleteMatch = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
    if (epDeleteMatch && method === "DELETE") {
      const epId = decodeURIComponent(epDeleteMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      loc.state.undoStack.push({
        episodes: cloneEpisodes(loc.state.episodes),
        label: "Delete episode",
      });
      loc.state.episodes[loc.index] = {
        ...loc.episode,
        version: (loc.episode.version ?? 1) + 1,
        is_deleted: true,
      };
      const updated = loc.state.episodes[loc.index];
      return fulfillJson(route, {
        id: updated.id,
        dataset_id: loc.datasetId,
        episode_index: updated.episode_index,
        version: updated.version,
        is_deleted: true,
        history: buildHistory(loc.state),
      });
    }

    // Episode trim & trim reset
    const epTrimMatch = /^\/api\/episodes\/([^/]+)\/trim$/.exec(pathname);
    if (epTrimMatch && method === "PATCH") {
      const epId = decodeURIComponent(epTrimMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      const body = request.postDataJSON() as { start_frame: number; end_frame: number };
      const startFrame = Math.max(0, Math.trunc(body.start_frame));
      const endFrame = Math.max(startFrame, Math.trunc(body.end_frame));
      const nextLength = endFrame - startFrame + 1;
      loc.state.undoStack.push({
        episodes: cloneEpisodes(loc.state.episodes),
        label: "Trim episode",
      });
      const updatedClips = loc.episode.clips.map((c, cIdx) =>
        cIdx === 0
          ? {
              ...c,
              start_frame: startFrame,
              end_frame: endFrame,
              frame_count: nextLength,
              timeline_start_frame: 0,
              timeline_end_frame: nextLength - 1,
            }
          : c,
      );
      loc.state.episodes[loc.index] = {
        ...loc.episode,
        version: (loc.episode.version ?? 1) + 1,
        length: nextLength,
        duration_s: nextLength / loc.episode.fps,
        is_trimmed: true,
        clips: updatedClips,
      };
      const history = buildHistory(loc.state);
      const detail = { ...loc.state.episodes[loc.index], history };
      return fulfillJson(route, {
        dataset_id: loc.datasetId,
        action_label: "Trim episode",
        affected_episode_ids: [detail.id],
        selected_episode_id: detail.id,
        history,
        episode_detail: detail,
      });
    }

    // Episode split
    const epSplitMatch = /^\/api\/episodes\/([^/]+)\/split$/.exec(pathname);
    if (epSplitMatch && method === "POST") {
      const epId = decodeURIComponent(epSplitMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      const body = request.postDataJSON() as { split_at_frame: number };
      const splitAt = Math.trunc(body.split_at_frame);
      if (splitAt <= 0 || splitAt >= loc.episode.length) {
        return fulfillJson(route, { detail: "Invalid split frame." }, 400);
      }
      loc.state.undoStack.push({
        episodes: cloneEpisodes(loc.state.episodes),
        label: "Split episode",
      });
      const orig = loc.episode;
      const baseClip = orig.clips[0];
      const firstHalf: EpisodeDetail = {
        ...cloneEpisodeDetail(orig),
        version: (orig.version ?? 1) + 1,
        length: splitAt,
        duration_s: splitAt / orig.fps,
        clips: [
          {
            ...baseClip,
            clip_index: 0,
            start_frame: baseClip.start_frame,
            end_frame: baseClip.start_frame + splitAt - 1,
            frame_count: splitAt,
            timeline_start_frame: 0,
            timeline_end_frame: splitAt - 1,
          },
        ],
      };
      const secondLength = orig.length - splitAt;
      const secondHalf: EpisodeDetail = {
        ...cloneEpisodeDetail(orig),
        id: `${orig.id}-split-${loc.state.undoStack.length}`,
        version: 1,
        length: secondLength,
        duration_s: secondLength / orig.fps,
        clips: [
          {
            ...baseClip,
            clip_index: 0,
            start_frame: baseClip.start_frame + splitAt,
            end_frame: baseClip.end_frame,
            frame_count: secondLength,
            timeline_start_frame: 0,
            timeline_end_frame: secondLength - 1,
          },
        ],
      };
      const nextList = [...loc.state.episodes];
      nextList.splice(loc.index, 1, firstHalf, secondHalf);
      loc.state.episodes = renumberEpisodes(nextList);
      const history = buildHistory(loc.state);
      const selected = loc.state.episodes[loc.index];
      return fulfillJson(route, {
        dataset_id: loc.datasetId,
        action_label: "Split episode",
        affected_episode_ids: [firstHalf.id, secondHalf.id],
        selected_episode_id: selected.id,
        history,
        episode_detail: { ...selected, history },
      });
    }

    // Episodes merge
    const mergeMatch = /^\/api\/datasets\/([^/]+)\/episodes\/merge$/.exec(pathname);
    if (mergeMatch && method === "POST") {
      const datasetId = decodeURIComponent(mergeMatch[1]);
      const state = episodeStateByDataset.get(datasetId);
      if (!state) {
        return fulfillJson(route, { detail: "Dataset not found." }, 404);
      }
      const body = request.postDataJSON() as { episode_ids: string[] };
      const targetIds = body.episode_ids ?? [];
      const toMerge = targetIds
        .map((id) => state.episodes.find((ep) => ep.id === id))
        .filter((ep): ep is EpisodeDetail => Boolean(ep));
      if (toMerge.length < 2) {
        return fulfillJson(route, { detail: "Select at least 2 episodes to merge." }, 400);
      }
      state.undoStack.push({
        episodes: cloneEpisodes(state.episodes),
        label: "Merge episodes",
      });
      let cursorFrame = 0;
      const mergedClips = toMerge.flatMap((ep) =>
        ep.clips.map((c) => {
          const next = {
            ...c,
            timeline_start_frame: cursorFrame,
            timeline_end_frame: cursorFrame + c.frame_count - 1,
          };
          cursorFrame += c.frame_count;
          return next;
        }),
      ).map((c, idx) => ({ ...c, clip_index: idx }));
      const base = cloneEpisodeDetail(toMerge[0]);
      const mergedEp: EpisodeDetail = {
        ...base,
        version: (base.version ?? 1) + 1,
        length: cursorFrame,
        duration_s: cursorFrame / base.fps,
        is_merged: true,
        clips: mergedClips,
        clip_boundaries: mergedClips.map((c) => c.timeline_start_frame),
      };
      const firstIdx = state.episodes.findIndex((ep) => ep.id === targetIds[0]);
      const targetSet = new Set(targetIds);
      const remaining = state.episodes.filter((ep) => !targetSet.has(ep.id));
      remaining.splice(Math.max(0, firstIdx), 0, mergedEp);
      state.episodes = renumberEpisodes(remaining);
      const history = buildHistory(state);
      const selected = state.episodes.find((ep) => ep.id === mergedEp.id)!;
      return fulfillJson(route, {
        dataset_id: datasetId,
        action_label: "Merge episodes",
        affected_episode_ids: [selected.id],
        selected_episode_id: selected.id,
        history,
        episode_detail: { ...selected, history },
      });
    }

    // Undo edit
    const undoMatch = /^\/api\/datasets\/([^/]+)\/undo$/.exec(pathname);
    if (undoMatch && method === "POST") {
      const datasetId = decodeURIComponent(undoMatch[1]);
      const entry = episodeStateByDataset.get(datasetId);
      if (!entry || entry.undoStack.length === 0) {
        return fulfillJson(route, { detail: "Nothing to undo." }, 400);
      }
      const prev = entry.undoStack.pop()!;
      entry.episodes = cloneEpisodes(prev.episodes);
      const history = buildHistory(entry);
      const firstEp = entry.episodes[0];
      const detail = firstEp ? { ...firstEp, history } : null;
      const result: EditMutationResult = {
        dataset_id: datasetId,
        action_label: "Undo",
        affected_episode_ids: firstEp ? [firstEp.id] : [],
        selected_episode_id: firstEp ? firstEp.id : null,
        history,
        episode_detail: detail,
      };
      return fulfillJson(route, result);
    }

    // Episode detail
    const epDetailMatch = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
    if (epDetailMatch && method === "GET") {
      const epId = decodeURIComponent(epDetailMatch[1]);
      const loc = findEpisodeLocation(epId);
      if (!loc) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      return fulfillJson(route, { ...loc.episode, history: buildHistory(loc.state) });
    }

    // Episode telemetry
    const telemetryMatch = /^\/api\/episodes\/([^/]+)\/telemetry$/.exec(pathname);
    if (telemetryMatch && method === "GET") {
      const epId = decodeURIComponent(telemetryMatch[1]);
      return fulfillJson(route, {
        episode_id: epId,
        fps: 30,
        total_frames: 90,
        clip_boundaries: [0],
        state_axis_names: ["shoulder_pan.pos", "gripper.pos"],
        action_axis_names: ["shoulder_pan.pos", "gripper.pos"],
        state_series: [
          Array.from({ length: 90 }, (_, i) => Math.sin(i / 10)),
          Array.from({ length: 90 }, (_, i) => Math.cos(i / 10)),
        ],
        action_series: [
          Array.from({ length: 90 }, (_, i) => Math.sin((i + 1) / 10)),
          Array.from({ length: 90 }, (_, i) => Math.cos((i + 1) / 10)),
        ],
      });
    }

    // Storage & Cache summary / clear
    if (pathname === "/api/storage/summary" && method === "GET") {
      const activeUser = currentUser();
      if (!activeUser) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      return fulfillJson(route, buildStorageSummary(activeUser));
    }
    if (pathname === "/api/storage/cache/clear" && method === "POST") {
      const activeUser = currentUser();
      if (!activeUser) {
        return fulfillJson(route, { detail: "Authentication required." }, 401);
      }
      const body = (request.postDataJSON() ?? {}) as {
        target?: CacheClearTarget;
        team_id?: string | null;
      };
      const target: CacheClearTarget = body.target ?? "all";
      const requestedTeamId = body.team_id?.trim() || null;

      const userTeams = teams.filter((t) =>
        t.members.some((m) => m.user_id === activeUser.id),
      );
      let targetTeams: TeamRecord[];
      if (requestedTeamId) {
        const found = userTeams.find((t) => t.id === requestedTeamId);
        if (!found) {
          return fulfillJson(route, { detail: `Team '${requestedTeamId}' not found` }, 404);
        }
        const member = found.members.find((m) => m.user_id === activeUser.id)!;
        if (!member.effective_permissions.can_edit) {
          return fulfillJson(
            route,
            { detail: "Edit permission is required to clear preview cache for this team." },
            403,
          );
        }
        targetTeams = [found];
      } else {
        targetTeams = userTeams.filter(
          (t) => t.members.find((m) => m.user_id === activeUser.id)!.effective_permissions.can_edit,
        );
        if (targetTeams.length === 0) {
          return fulfillJson(
            route,
            { detail: "Edit permission on at least one team is required to clear preview cache." },
            403,
          );
        }
      }

      let spriteDeletedBytes = 0;
      let spriteDeletedFiles = 0;
      let telemetryDeletedBytes = 0;
      let telemetryDeletedFiles = 0;

      for (const t of targetTeams) {
        const stats = teamStorageCounters.get(t.id);
        if (!stats) {
          continue;
        }
        if (target === "all" || target === "sprites") {
          spriteDeletedBytes += stats.spriteBytes;
          spriteDeletedFiles += stats.spriteFiles;
          stats.spriteBytes = 0;
          stats.spriteFiles = 0;
        }
        if (target === "all" || target === "telemetry") {
          telemetryDeletedBytes += stats.telemetryBytes;
          telemetryDeletedFiles += stats.telemetryFiles;
          stats.telemetryBytes = 0;
          stats.telemetryFiles = 0;
        }
      }

      const resp: ClearPreviewCacheResponse = {
        target,
        team_id: requestedTeamId,
        cleared_team_count: targetTeams.length,
        deleted_bytes: spriteDeletedBytes + telemetryDeletedBytes,
        deleted_files: spriteDeletedFiles + telemetryDeletedFiles,
        sprite_deleted_bytes: spriteDeletedBytes,
        sprite_deleted_files: spriteDeletedFiles,
        telemetry_deleted_bytes: telemetryDeletedBytes,
        telemetry_deleted_files: telemetryDeletedFiles,
        summary: buildStorageSummary(activeUser),
      };
      return fulfillJson(route, resp);
    }

    // Dataset presence & episode lock endpoints
    const datasetPresenceMatch = /^\/api\/datasets\/([^/]+)\/presence$/.exec(pathname);
    if (datasetPresenceMatch) {
      const datasetId = decodeURIComponent(datasetPresenceMatch[1]);
      const dsObj = datasets.find((d) => d.id === datasetId);
      const teamRec = dsObj ? teams.find((t) => t.id === dsObj.team_id) : undefined;
      if (!dsObj || !teamRec) {
        return fulfillJson(route, { detail: "Dataset not found." }, 404);
      }
      const autoLock = Boolean(teamRec.episode_auto_lock && !teamRec.is_personal);
      const member = teamRec.members.find((m) => m.user_id === user.id);
      const canEditDs = Boolean(member?.effective_permissions.can_edit);
      const rawActor = request.headers()["x-rovon-actor-id"] || "default";
      const scopedActor = `${user.id}:${rawActor}`;

      if (method === "GET") {
        const list = presenceRoster.filter((p) => p.dataset_id === datasetId);
        return fulfillJson(route, {
          dataset_id: datasetId,
          episode_auto_lock: autoLock,
          lease_ttl_s: 45,
          participants: list,
        });
      }
      if (method === "PUT") {
        const body = (request.postDataJSON() ?? {}) as {
          episode_id?: string | null;
          request_lock?: boolean;
        };
        const epId = body.episode_id ?? null;
        const reqLock = body.request_lock ?? true;
        const epState = episodeStateByDataset.get(datasetId);
        const epIdx = epId
          ? (epState?.episodes.find((ep) => ep.id === epId)?.episode_index ?? null)
          : null;

        let hasLock = false;
        let mode: "editing" | "viewing" = "viewing";
        let lockDeniedBy: PresenceParticipant | null = null;
        if (autoLock) {
          if (canEditDs && epId && reqLock) {
            const holder = presenceRoster.find(
              (p) => p.dataset_id === datasetId && p.episode_id === epId && p.has_lock,
            );
            if (!holder || holder.actor_id === scopedActor) {
              hasLock = true;
              mode = "editing";
            } else if (holder.user_id === user.id) {
              presenceRoster = presenceRoster.map((p) =>
                p.actor_id === holder.actor_id ? { ...p, has_lock: false, mode: "viewing" } : p,
              );
              hasLock = true;
              mode = "editing";
            } else {
              lockDeniedBy = holder;
            }
          }
        } else {
          mode = canEditDs && epId ? "editing" : "viewing";
        }

        const nowIso = new Date().toISOString();
        const selfEntry: PresenceParticipant = {
          actor_id: scopedActor,
          user_id: user.id,
          username: user.username,
          display_name: user.display_name,
          avatar_url: user.avatar_url,
          dataset_id: datasetId,
          episode_id: epId,
          episode_index: epIdx,
          can_edit: canEditDs,
          mode,
          has_lock: hasLock,
          acquired_at: nowIso,
          last_heartbeat_at: nowIso,
          expires_at: new Date(Date.now() + 45_000).toISOString(),
        };
        presenceRoster = [
          ...presenceRoster.filter(
            (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
          ),
          selfEntry,
        ];
        return fulfillJson(route, {
          dataset_id: datasetId,
          episode_auto_lock: autoLock,
          lease_ttl_s: 45,
          participants: presenceRoster.filter((p) => p.dataset_id === datasetId),
          self_presence: selfEntry,
          lock_denied_by: lockDeniedBy,
        });
      }
      if (method === "DELETE") {
        const beforeLen = presenceRoster.length;
        presenceRoster = presenceRoster.filter(
          (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
        );
        return fulfillJson(route, { ok: true, removed: presenceRoster.length < beforeLen });
      }
    }

    const leavePresenceMatch = /^\/api\/datasets\/([^/]+)\/presence\/leave$/.exec(pathname);
    if (leavePresenceMatch && method === "POST") {
      const datasetId = decodeURIComponent(leavePresenceMatch[1]);
      const rawActor =
        url.searchParams.get("actor_id") || request.headers()["x-rovon-actor-id"] || "default";
      const scopedActor = `${user.id}:${rawActor}`;
      const beforeLen = presenceRoster.length;
      presenceRoster = presenceRoster.filter(
        (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
      );
      return fulfillJson(route, { ok: true, removed: presenceRoster.length < beforeLen });
    }

    const forceReleaseMatch =
      /^\/api\/datasets\/([^/]+)\/episodes\/([^/]+)\/lock\/force-release$/.exec(pathname);
    if (forceReleaseMatch && method === "POST") {
      const datasetId = decodeURIComponent(forceReleaseMatch[1]);
      const epId = decodeURIComponent(forceReleaseMatch[2]);
      const dsObj = datasets.find((d) => d.id === datasetId);
      const teamRec = dsObj ? teams.find((t) => t.id === dsObj.team_id) : undefined;
      const member = teamRec?.members.find((m) => m.user_id === user.id);
      if (!dsObj || !teamRec || !member?.effective_permissions.can_manage_members) {
        return fulfillJson(route, { detail: "Forbidden" }, 403);
      }
      presenceRoster = presenceRoster.map((p) =>
        p.dataset_id === datasetId && p.episode_id === epId && p.has_lock
          ? { ...p, has_lock: false, mode: "viewing" }
          : p,
      );
      return fulfillJson(route, {
        dataset_id: datasetId,
        episode_auto_lock: Boolean(teamRec.episode_auto_lock && !teamRec.is_personal),
        lease_ttl_s: 45,
        participants: presenceRoster.filter((p) => p.dataset_id === datasetId),
      });
    }

    const skipHistoryMatch = /^\/api\/datasets\/([^/]+)\/history\/skip$/.exec(pathname);
    if (skipHistoryMatch && method === "POST") {
      const datasetId = decodeURIComponent(skipHistoryMatch[1]);
      const state = episodeStateByDataset.get(datasetId);
      if (!state) {
        return fulfillJson(route, { detail: "Dataset not found." }, 404);
      }
      state.undoStack.pop();
      return fulfillJson(route, buildHistory(state));
    }

    // SSE event stream (return clean empty SSE payload to avoid noisy reconnect errors)
    if (/^\/api\/datasets\/[^/]+\/events$/.test(pathname)) {
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: ": connected\n\n",
      });
    }

    // Media / sprite / telemetry binary warm endpoints are non-critical for smoke tests.
    return route.fulfill({ status: 404, body: "" });
  });
}
