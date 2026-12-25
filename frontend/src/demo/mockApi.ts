import { demoStateStore, type DemoStateStore } from "@/demo/demoStateStore";
import {
  DEFAULT_DEMO_DATASET_ID,
  DEMO_DISPLAY_NAME,
  DEMO_TEAM_ID,
  DEMO_TEAM_NAME,
  DEMO_TEAM_SLUG,
  DEMO_USER_ID,
  DEMO_USERNAME,
} from "@/demo/isDemoMode";
import { ApiError } from "@/lib/api/client";
import type {
  AuthConfig,
  AuthSession,
  DatasetPresenceResponse,
  PresenceParticipant,
  PresenceUpdateResponse,
  StorageSummaryResponse,
  TeamActivityResponse,
  TeamDetailResponse,
  TeamPermissions,
  TeamPresenceResponse,
  TeamSummary,
} from "@/types/rovon";

const DEMO_UNAVAILABLE_MESSAGE =
  "This action requires a Rovon backend server and is disabled in the static browser demo. Use the Demo bar to export/import curation JSON or reset demo data.";

const DEMO_PERMISSIONS: TeamPermissions = {
  can_view: true,
  can_edit: true,
  can_import: false,
  can_export: false,
  can_delete_dataset: false,
  can_move_dataset: false,
  can_manage_members: false,
  can_manage_team: false,
};

function buildDemoAuthConfig(): AuthConfig {
  return {
    dev_mode_enabled: false,
    registration_enabled: false,
    password_min_length: 8,
    password_max_length: 128,
    username_min_length: 3,
    username_max_length: 32,
  };
}

export function buildDemoSession(): AuthSession {
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
  return {
    user: {
      id: DEMO_USER_ID,
      username: DEMO_USERNAME,
      display_name: DEMO_DISPLAY_NAME,
      email: null,
      show_email_to_team: false,
      avatar_url: null,
      role: "user",
      is_dev_account: false,
      created_at: now,
      last_login_at: now,
    },
    auth_mode: "dev",
    expires_at: expires,
  };
}

function buildDemoTeam(datasetCount: number): TeamSummary {
  const now = new Date().toISOString();
  return {
    id: DEMO_TEAM_ID,
    slug: DEMO_TEAM_SLUG,
    name: DEMO_TEAM_NAME,
    is_personal: false,
    is_default: true,
    my_role: "owner",
    my_permissions: DEMO_PERMISSIONS,
    member_count: 1,
    dataset_count: datasetCount,
    episode_auto_lock: false,
    created_at: now,
    updated_at: now,
  };
}

function buildDemoTeamDetail(datasetCount: number): TeamDetailResponse {
  const team = buildDemoTeam(datasetCount);
  const session = buildDemoSession();
  return {
    team,
    members: [
      {
        user_id: session.user.id,
        username: session.user.username,
        display_name: session.user.display_name,
        email: null,
        avatar_url: null,
        role: "owner",
        custom_permissions: {},
        effective_permissions: DEMO_PERMISSIONS,
        joined_at: team.created_at,
      },
    ],
  };
}

function buildSelfPresence(datasetId: string, episodeId: string | null): PresenceParticipant {
  const now = new Date();
  const expires = new Date(now.getTime() + 60_000);
  return {
    actor_id: `${DEMO_USER_ID}:demo-tab`,
    user_id: DEMO_USER_ID,
    username: DEMO_USERNAME,
    display_name: DEMO_DISPLAY_NAME,
    avatar_url: null,
    dataset_id: datasetId,
    episode_id: episodeId,
    episode_index: null,
    can_edit: true,
    mode: "editing",
    has_lock: false,
    acquired_at: now.toISOString(),
    last_heartbeat_at: now.toISOString(),
    expires_at: expires.toISOString(),
  };
}

function buildDemoStorageSummary(datasetCount: number): StorageSummaryResponse {
  const demoBytes = 16_320_000;
  return {
    datasets_volume: { total_bytes: 25 * 1024 * 1024, used_bytes: demoBytes, free_bytes: 9 * 1024 * 1024 },
    cache_volume: { total_bytes: 25 * 1024 * 1024, used_bytes: 0, free_bytes: 25 * 1024 * 1024 },
    cache_on_same_volume: true,
    total_dataset_count: datasetCount,
    managed_dataset_count: datasetCount,
    linked_dataset_count: 0,
    managed_dataset_bytes: demoBytes,
    sprite_cache_bytes: 0,
    sprite_cache_files: 0,
    telemetry_cache_bytes: 0,
    telemetry_cache_files: 0,
    total_cache_bytes: 0,
    clearable_sprite_cache_bytes: 0,
    clearable_sprite_cache_files: 0,
    clearable_telemetry_cache_bytes: 0,
    clearable_telemetry_cache_files: 0,
    clearable_total_cache_bytes: 0,
    clearable_team_count: 0,
    teams: [
      {
        team_id: DEMO_TEAM_ID,
        team_name: DEMO_TEAM_NAME,
        is_personal: false,
        my_role: "owner",
        can_clear_cache: false,
        dataset_count: datasetCount,
        managed_dataset_count: datasetCount,
        linked_dataset_count: 0,
        managed_dataset_bytes: demoBytes,
        sprite_cache_bytes: 0,
        sprite_cache_files: 0,
        telemetry_cache_bytes: 0,
        telemetry_cache_files: 0,
        total_cache_bytes: 0,
      },
    ],
    computed_at: new Date().toISOString(),
  };
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  if (!init?.body || typeof init.body !== "string") {
    return {};
  }
  try {
    const parsed = JSON.parse(init.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function handleDemoRequest<T>(
  rawPath: string,
  init?: RequestInit,
  store: DemoStateStore = demoStateStore,
): Promise<T> {
  await store.ensureLoaded();

  const method = (init?.method ?? "GET").toUpperCase();
  const url = new URL(rawPath, "https://demo.rovon.local");
  const pathname = url.pathname;
  const sp = url.searchParams;
  const body = parseJsonBody(init);

  // Auth routes
  if (pathname === "/api/auth/config" && method === "GET") {
    return buildDemoAuthConfig() as T;
  }
  if (pathname === "/api/auth/me" && method === "GET") {
    return buildDemoSession() as T;
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    return { ok: true } as T;
  }
  if (pathname.startsWith("/api/auth/")) {
    throw new ApiError(DEMO_UNAVAILABLE_MESSAGE, 403, { code: "demo_mode_disabled" });
  }

  // Teams routes
  const datasets = store.getDatasetSummaries();
  if (pathname === "/api/teams" && method === "GET") {
    return [buildDemoTeam(datasets.length)] as T;
  }
  let match = /^\/api\/teams\/([^/]+)$/.exec(pathname);
  if (match && method === "GET") {
    return buildDemoTeamDetail(datasets.length) as T;
  }
  match = /^\/api\/teams\/([^/]+)\/presence$/.exec(pathname);
  if (match && method === "GET") {
    const payload: TeamPresenceResponse = { team_id: match[1]!, datasets: [] };
    return payload as T;
  }
  match = /^\/api\/teams\/([^/]+)\/activity$/.exec(pathname);
  if (match && method === "GET") {
    const payload: TeamActivityResponse = {
      team_id: match[1]!,
      items: [],
      total_count: 0,
      offset: 0,
      limit: 50,
      has_more: false,
      next_cursor: null,
    };
    return payload as T;
  }
  if (pathname.startsWith("/api/teams")) {
    throw new ApiError(DEMO_UNAVAILABLE_MESSAGE, 403, { code: "demo_mode_disabled" });
  }

  // Storage & Hugging Face routes
  if (pathname === "/api/storage/summary" && method === "GET") {
    return buildDemoStorageSummary(datasets.length) as T;
  }
  if (pathname === "/api/users/me/integrations/huggingface" && method === "GET") {
    return {
      configured: false,
      token_hint: null,
      hf_username: null,
      updated_at: null,
      env_fallback_available: false,
      needs_reconfiguration: false,
    } as T;
  }
  if (
    pathname === "/api/storage/cache/clear" ||
    pathname.startsWith("/api/users/me/integrations/") ||
    pathname.startsWith("/api/datasets/import") ||
    pathname === "/api/scan"
  ) {
    throw new ApiError(DEMO_UNAVAILABLE_MESSAGE, 403, { code: "demo_mode_disabled" });
  }

  // Workspace bootstrap
  if (pathname === "/api/workspace/bootstrap" && method === "GET") {
    const requestedDsId = sp.get("dataset_id") || DEFAULT_DEMO_DATASET_ID;
    const selectedDs =
      datasets.find((ds) => ds.id === requestedDsId) ?? datasets[0] ?? null;
    const limit = Number(sp.get("limit") ?? "200") || 200;
    const includeDeleted = sp.get("include_deleted") === "true";
    const initialPage = selectedDs
      ? store.getPaginatedEpisodes(selectedDs.id, {
          offset: 0,
          limit,
          includeDeleted,
          includeFirstPlayback: true,
        })
      : null;
    return {
      teams: [buildDemoTeam(datasets.length)],
      selected_team_id: DEMO_TEAM_ID,
      selected_team_role: "owner",
      selected_team_permissions: DEMO_PERMISSIONS,
      datasets,
      selected_dataset_id: selectedDs?.id ?? null,
      initial_page: initialPage,
    } as T;
  }

  // Datasets list & sub-routes
  if (pathname === "/api/datasets" && method === "GET") {
    return datasets as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes\/page$/.exec(pathname);
  if (match && method === "GET") {
    const dsId = decodeURIComponent(match[1]!);
    return store.getPaginatedEpisodes(dsId, {
      offset: Number(sp.get("offset") ?? "0") || 0,
      limit: Number(sp.get("limit") ?? "200") || 200,
      query: sp.get("q") ?? undefined,
      includeDeleted: sp.get("include_deleted") === "true",
      includeFirstPlayback: sp.get("include_first_playback") === "true",
    }) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes\/resolved$/.exec(pathname);
  if (match && method === "GET") {
    return store.getResolvedEpisodes(decodeURIComponent(match[1]!)) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes$/.exec(pathname);
  if (match && method === "GET") {
    const page = store.getPaginatedEpisodes(decodeURIComponent(match[1]!), {
      query: sp.get("q") ?? undefined,
      includeDeleted: true,
      limit: 1000,
    });
    return page.episodes as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes\/merge$/.exec(pathname);
  if (match && method === "POST") {
    const ids = Array.isArray(body.episode_ids) ? body.episode_ids.map(String) : [];
    return store.mergeEpisodes(decodeURIComponent(match[1]!), ids) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes\/bulk-delete$/.exec(pathname);
  if (match && method === "POST") {
    const ids = Array.isArray(body.episode_ids) ? body.episode_ids.map(String) : [];
    return store.bulkDeleteEpisodes(decodeURIComponent(match[1]!), ids) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/episodes\/bulk-restore$/.exec(pathname);
  if (match && method === "POST") {
    const ids = Array.isArray(body.episode_ids) ? body.episode_ids.map(String) : [];
    return store.bulkRestoreEpisodes(decodeURIComponent(match[1]!), ids) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/history$/.exec(pathname);
  if (match && method === "GET") {
    return store.getHistoryState(decodeURIComponent(match[1]!)) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/history\/skip$/.exec(pathname);
  if (match && method === "POST") {
    const direction = body.direction === "redo" ? "redo" : "undo";
    return store.skipHistoryConflict(decodeURIComponent(match[1]!), direction) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/undo$/.exec(pathname);
  if (match && method === "POST") {
    return store.undo(decodeURIComponent(match[1]!), sp.get("episode_id") ?? undefined) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/redo$/.exec(pathname);
  if (match && method === "POST") {
    return store.redo(decodeURIComponent(match[1]!), sp.get("episode_id") ?? undefined) as T;
  }

  match = /^\/api\/datasets\/([^/]+)\/presence$/.exec(pathname);
  if (match) {
    const dsId = decodeURIComponent(match[1]!);
    if (method === "DELETE") {
      return { ok: true, removed: true } as T;
    }
    const self = buildSelfPresence(dsId, typeof body.episode_id === "string" ? body.episode_id : null);
    if (method === "PUT") {
      const payload: PresenceUpdateResponse = {
        dataset_id: dsId,
        episode_auto_lock: false,
        lease_ttl_s: 60,
        participants: [self],
        self_presence: self,
      };
      return payload as T;
    }
    const payload: DatasetPresenceResponse = {
      dataset_id: dsId,
      episode_auto_lock: false,
      lease_ttl_s: 60,
      participants: [self],
    };
    return payload as T;
  }

  if (
    /^\/api\/datasets\/[^/]+\/(export|move|reset|episodes\/reset)/.test(pathname) ||
    (/^\/api\/datasets\/[^/]+$/.test(pathname) && method === "DELETE")
  ) {
    throw new ApiError(DEMO_UNAVAILABLE_MESSAGE, 403, { code: "demo_mode_disabled" });
  }

  // Episode routes
  match = /^\/api\/episodes\/([^/]+)\/preview$/.exec(pathname);
  if (match && method === "GET") {
    return (await store.getEpisodePreview(decodeURIComponent(match[1]!))) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/telemetry$/.exec(pathname);
  if (match && method === "GET") {
    return (await store.getEpisodeTelemetry(decodeURIComponent(match[1]!))) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/restore$/.exec(pathname);
  if (match && method === "POST") {
    return store.setEpisodeDeleted(decodeURIComponent(match[1]!), false) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/trim\/reset$/.exec(pathname);
  if (match && method === "POST") {
    return store.resetEpisodeTrim(decodeURIComponent(match[1]!)) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/trim$/.exec(pathname);
  if (match && method === "PATCH") {
    return store.trimEpisode(
      decodeURIComponent(match[1]!),
      Number(body.start_frame ?? 0),
      Number(body.end_frame ?? 0),
    ) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/task$/.exec(pathname);
  if (match && method === "PATCH") {
    return store.updateEpisodeTask(
      decodeURIComponent(match[1]!),
      typeof body.task_text === "string" ? body.task_text : "",
    ) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/subtasks$/.exec(pathname);
  if (match && method === "PUT") {
    const subtasks = Array.isArray(body.subtasks) ? body.subtasks : [];
    return store.updateEpisodeSubtasks(decodeURIComponent(match[1]!), subtasks) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/split$/.exec(pathname);
  if (match && method === "POST") {
    return store.splitEpisode(
      decodeURIComponent(match[1]!),
      Number(body.split_at_frame ?? 0),
    ) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/clips\/reorder$/.exec(pathname);
  if (match && method === "PATCH") {
    const indices = Array.isArray(body.clip_indices) ? body.clip_indices.map(Number) : [];
    return store.reorderEpisodeClips(decodeURIComponent(match[1]!), indices) as T;
  }

  match = /^\/api\/episodes\/([^/]+)\/clips\/unmerge$/.exec(pathname);
  if (match && method === "POST") {
    return store.unmergeClip(
      decodeURIComponent(match[1]!),
      Number(body.clip_index ?? -1),
    ) as T;
  }

  match = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
  if (match) {
    const epId = decodeURIComponent(match[1]!);
    if (method === "GET") {
      const includePreview = sp.get("include_preview") !== "false";
      return (await store.getEpisodeDetail(epId, includePreview)) as T;
    }
    if (method === "DELETE") {
      return store.setEpisodeDeleted(epId, true) as T;
    }
  }

  throw new ApiError(DEMO_UNAVAILABLE_MESSAGE, 404, { code: "demo_route_not_found" });
}
