import type { Page, Route } from "@playwright/test";
import type {
  AssignableTeamRole,
  AuthConfig,
  AuthSession,
  AuthUser,
  CameraInfo,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  OverridablePermissionKey,
  PaginatedDatasetEpisodesResponse,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamPermissions,
  TeamRole,
  TeamSummary,
  WorkspaceBootstrapResponse,
} from "@/types/ticklab";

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
    role: "user",
    is_dev_account: false,
    created_at: "2026-01-01T00:00:00Z",
    last_login_at: "2026-12-10T00:00:00Z",
  },
  bob01: {
    id: "user-bob",
    username: "bob01",
    display_name: "Bob Viewer",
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
  created_at: string;
  updated_at: string;
  members: TeamMemberSummary[];
}

interface DatasetEpisodeState {
  detail: EpisodeDetail;
  undoStack: Array<{ taskSummary: string; label: string }>;
}

export interface MockApiOptions {
  initialUser?: "alice01" | "bob01" | null;
}

/**
 * Install a stateful in-memory TickLab API router on a Playwright `Page`.
 *
 * Why: Smoke E2E specs verify end-to-end Next.js routing, auth redirects, localStorage
 * preferences, RBAC UI gating, and Studio curation flows deterministically without mutating
 * a shared PostgreSQL database or encoding MP4 fixtures on every run.
 */
export async function installMockTickLabApi(page: Page, options: MockApiOptions = {}) {
  let activeUsername: "alice01" | "bob01" | null =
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
    role,
    custom_permissions: { ...overrides },
    effective_permissions: resolvePermissions(role, overrides),
    joined_at: "2026-06-01T00:00:00Z",
  });

  const teams: TeamRecord[] = [
    {
      id: "team-personal-alice",
      slug: "personal-alice",
      name: "Alice Personal",
      is_personal: true,
      is_default: false,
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
      created_at: "2026-01-02T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
      members: [makeMember(MOCK_USERS.bob01, "owner")],
    },
  ];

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
        detail: makeEpisodeDetail(datasets[0], "Pick up the red cube"),
        undoStack: [],
      },
    ],
    [
      "ds-lekiwi",
      {
        detail: makeEpisodeDetail(datasets[1], "Navigate to the kitchen table"),
        undoStack: [],
      },
    ],
    [
      "ds-shared",
      {
        detail: makeEpisodeDetail(datasets[2], "Evaluate shared grasping policy"),
        undoStack: [],
      },
    ],
  ]);

  const currentUser = (): AuthUser | null => (activeUsername ? MOCK_USERS[activeUsername] : null);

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
    const detail: EpisodeDetail = { ...epState.detail, history };
    return {
      dataset_id: dataset.id,
      robot_type: dataset.robot_type,
      fps: dataset.fps,
      video_stream_url_template: `/api/datasets/${dataset.id}/videos/{camera_key}/{chunk_index}/{file_index}`,
      cameras: dataset.cameras,
      state_info: dataset.state_info,
      action_info: dataset.action_info,
      history,
      total_count: 1,
      active_count: 1,
      deleted_count: 0,
      offset: 0,
      limit: 200,
      has_more: false,
      next_cursor: null,
      episodes: [toEpisodeSummary(detail)],
      initial_episode_detail: detail,
    };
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

    if (pathname === "/api/auth/login" && method === "POST") {
      const body = request.postDataJSON() as { username?: string; password?: string };
      const key = (body.username ?? "").trim() as "alice01" | "bob01";
      if ((key === "alice01" || key === "bob01") && body.password === "TestPass123") {
        activeUsername = key;
        return fulfillJson(route, currentSession());
      }
      return fulfillJson(route, { detail: "Invalid username or password." }, 401);
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      activeUsername = null;
      return fulfillJson(route, { ok: true });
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

    // Teams list
    if (pathname === "/api/teams" && method === "GET") {
      const list = teams
        .map((team) => toTeamSummary(team, user.id))
        .filter((item): item is TeamSummary => item !== null);
      return fulfillJson(route, list);
    }

    // Team detail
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
        members: record.members,
      };
      return fulfillJson(route, payload);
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
      const targetUser = Object.values(MOCK_USERS).find((u) => u.username === body.username);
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
      const entry = Array.from(episodeStateByDataset.values()).find((s) => s.detail.id === epId);
      if (!entry) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      const body = request.postDataJSON() as { task_text: string };
      const nextTask = body.task_text.trim();
      entry.undoStack.push({
        taskSummary: entry.detail.task_summary,
        label: "Update task",
      });
      entry.detail = {
        ...entry.detail,
        version: (entry.detail.version ?? 1) + 1,
        tasks: [nextTask],
        task_summary: nextTask,
      };
      const history = buildHistory(entry);
      const detail = { ...entry.detail, history };
      const result: EditMutationResult = {
        dataset_id: entry.detail.dataset_id,
        action_label: "Update task",
        affected_episode_ids: [entry.detail.id],
        selected_episode_id: entry.detail.id,
        history,
        episode_detail: detail,
      };
      return fulfillJson(route, result);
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
      entry.detail = {
        ...entry.detail,
        version: (entry.detail.version ?? 1) + 1,
        tasks: [prev.taskSummary],
        task_summary: prev.taskSummary,
      };
      const history = buildHistory(entry);
      const detail = { ...entry.detail, history };
      const result: EditMutationResult = {
        dataset_id: datasetId,
        action_label: "Undo",
        affected_episode_ids: [entry.detail.id],
        selected_episode_id: entry.detail.id,
        history,
        episode_detail: detail,
      };
      return fulfillJson(route, result);
    }

    // Episode detail
    const epDetailMatch = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
    if (epDetailMatch && method === "GET") {
      const epId = decodeURIComponent(epDetailMatch[1]);
      const entry = Array.from(episodeStateByDataset.values()).find((s) => s.detail.id === epId);
      if (!entry) {
        return fulfillJson(route, { detail: "Episode not found." }, 404);
      }
      return fulfillJson(route, { ...entry.detail, history: buildHistory(entry) });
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
