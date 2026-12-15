import type {
  AuthConfig,
  AuthSession,
  AuthUser,
  CameraInfo,
  DatasetSummary,
  EpisodeDetail,
  EpisodeSummary,
  OverridablePermissionKey,
  PaginatedDatasetEpisodesResponse,
  PresenceParticipant,
  StorageSummaryResponse,
  TeamMemberSummary,
  TeamRole,
  TeamStorageBreakdown,
  TeamSummary,
} from "@/types/rovon";
import {
  buildHistory,
  type DatasetEpisodeState,
  type MockApiOptions,
  type MockApiState,
  resolvePermissions,
  type TeamRecord,
  type TeamStorageCounters,
} from "./types";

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

function makeEpisodeDetail(dataset: DatasetSummary, initialTask: string): EpisodeDetail {
  return {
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
  };
}

export function createInitialMockState(options: MockApiOptions): MockApiState {
  const users: AuthUser[] = [{ ...MOCK_USERS.alice01 }, { ...MOCK_USERS.bob01 }];
  const avatarPayloads = new Map<string, { bytes: Buffer; contentType: string }>();
  const passwords = new Map<string, string>([
    ["alice01", "TestPass123"],
    ["bob01", "TestPass123"],
  ]);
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

  const teamStorageCounters = new Map<string, TeamStorageCounters>([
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

  const episodeStateByDataset = new Map<string, DatasetEpisodeState>([
    ["ds-so101", { episodes: [makeEpisodeDetail(datasets[0], "Pick up the red cube")], undoStack: [] }],
    ["ds-lekiwi", { episodes: [makeEpisodeDetail(datasets[1], "Navigate to the kitchen table")], undoStack: [] }],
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

  const presenceRoster: PresenceParticipant[] = [...(options.initialPresence ?? [])];

  const state: MockApiState = {
    users,
    avatarPayloads,
    passwords,
    activeUsername: options.initialUser === undefined ? "alice01" : options.initialUser,
    authConfig,
    teams,
    presenceRoster,
    simulatedConflictPending: options.simulateTaskConflictOnFirstSave ?? null,
    datasets,
    teamStorageCounters,
    episodeStateByDataset,
    makeMember,
    syncMemberProfile: (member) => {
      const latest = state.users.find((u) => u.id === member.user_id);
      if (!latest) return member;
      return {
        ...member,
        display_name: latest.display_name,
        email: latest.show_email_to_team && latest.email ? latest.email : null,
        avatar_url: latest.avatar_url,
      };
    },
    currentUser: () =>
      state.activeUsername
        ? (state.users.find((u) => u.username === state.activeUsername) ?? null)
        : null,
    currentSession: (): AuthSession | null => {
      const user = state.currentUser();
      if (!user) return null;
      return { user, auth_mode: "password", expires_at: "2026-12-31T23:59:59Z" };
    },
    toTeamSummary: (team, userId): TeamSummary | null => {
      const membership = team.members.find((m) => m.user_id === userId);
      if (!membership) return null;
      return {
        id: team.id,
        slug: team.slug,
        name: team.name,
        is_personal: team.is_personal,
        is_default: team.is_default,
        my_role: membership.role,
        my_permissions: membership.effective_permissions,
        member_count: team.members.length,
        dataset_count: state.datasets.filter((d) => d.team_id === team.id).length,
        episode_auto_lock: Boolean(team.episode_auto_lock && !team.is_personal),
        created_at: team.created_at,
        updated_at: team.updated_at,
      };
    },
    buildStorageSummary: (user): StorageSummaryResponse => {
      const userTeams = state.teams.filter((t) => t.members.some((m) => m.user_id === user.id));
      const breakdowns: TeamStorageBreakdown[] = userTeams.map((t) => {
        const member = t.members.find((m) => m.user_id === user.id)!;
        const stats = state.teamStorageCounters.get(t.id) ?? {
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
      const sum = (fn: (b: TeamStorageBreakdown) => number, list = breakdowns) =>
        list.reduce((acc, item) => acc + fn(item), 0);
      const editable = breakdowns.filter((item) => item.can_clear_cache);
      const volume = {
        total_bytes: 500 * 1024 * 1024 * 1024,
        used_bytes: 150 * 1024 * 1024 * 1024,
        free_bytes: 350 * 1024 * 1024 * 1024,
      };
      const totalManagedCount = sum((i) => i.managed_dataset_count);
      const totalLinkedCount = sum((i) => i.linked_dataset_count);
      const totalSpriteBytes = sum((i) => i.sprite_cache_bytes);
      const totalTelemetryBytes = sum((i) => i.telemetry_cache_bytes);
      const clearableSpriteBytes = sum((i) => i.sprite_cache_bytes, editable);
      const clearableTelemetryBytes = sum((i) => i.telemetry_cache_bytes, editable);

      return {
        datasets_volume: volume,
        cache_volume: volume,
        cache_on_same_volume: true,
        total_dataset_count: totalManagedCount + totalLinkedCount,
        managed_dataset_count: totalManagedCount,
        linked_dataset_count: totalLinkedCount,
        managed_dataset_bytes: sum((i) => i.managed_dataset_bytes),
        sprite_cache_bytes: totalSpriteBytes,
        sprite_cache_files: sum((i) => i.sprite_cache_files),
        telemetry_cache_bytes: totalTelemetryBytes,
        telemetry_cache_files: sum((i) => i.telemetry_cache_files),
        total_cache_bytes: totalSpriteBytes + totalTelemetryBytes,
        clearable_sprite_cache_bytes: clearableSpriteBytes,
        clearable_sprite_cache_files: sum((i) => i.sprite_cache_files, editable),
        clearable_telemetry_cache_bytes: clearableTelemetryBytes,
        clearable_telemetry_cache_files: sum((i) => i.telemetry_cache_files, editable),
        clearable_total_cache_bytes: clearableSpriteBytes + clearableTelemetryBytes,
        clearable_team_count: editable.length,
        teams: breakdowns,
        computed_at: "2026-12-14T12:00:00Z",
      };
    },
    buildPageResponse: (dataset): PaginatedDatasetEpisodesResponse => {
      const epState = state.episodeStateByDataset.get(dataset.id)!;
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
    },
    findEpisodeLocation: (epId) => {
      for (const [datasetId, epState] of state.episodeStateByDataset.entries()) {
        const idx = epState.episodes.findIndex((ep) => ep.id === epId);
        if (idx >= 0) {
          return { datasetId, state: epState, index: idx, episode: epState.episodes[idx] };
        }
      }
      return null;
    },
  };

  return state;
}
