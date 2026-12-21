import type {
  AuthUser,
  EditMutationResult,
  EpisodeDetail,
  TeamSummary,
  WorkspaceBootstrapResponse,
} from "@/types/rovon";
import {
  buildHistory,
  cloneEpisodeDetail,
  cloneEpisodes,
  fulfillJson,
  renumberEpisodes,
  type RouteContext,
} from "./types";

export async function handleDatasetAndCurationRoutes(
  ctx: RouteContext,
  user: AuthUser,
): Promise<boolean> {
  const { route, request, url, pathname, method, state } = ctx;

  if (pathname === "/api/datasets" && method === "GET") {
    const teamId = url.searchParams.get("team_id");
    const userTeamIds = new Set(
      state.teams.filter((t) => t.members.some((m) => m.user_id === user.id)).map((t) => t.id),
    );
    const visible = state.datasets.filter(
      (ds) => userTeamIds.has(ds.team_id) && (!teamId || ds.team_id === teamId),
    );
    await fulfillJson(route, visible);
    return true;
  }

  if (pathname === "/api/workspace/bootstrap" && method === "GET") {
    const requestedDatasetId = url.searchParams.get("dataset_id");
    const userTeams = state.teams
      .map((team) => state.toTeamSummary(team, user.id))
      .filter((item): item is TeamSummary => item !== null);
    const targetDataset =
      state.datasets.find(
        (ds) => ds.id === requestedDatasetId && userTeams.some((t) => t.id === ds.team_id),
      ) ?? null;
    const selectedTeam = targetDataset
      ? (userTeams.find((t) => t.id === targetDataset.team_id) ?? null)
      : (userTeams[0] ?? null);
    const teamDatasets = selectedTeam
      ? state.datasets.filter((ds) => ds.team_id === selectedTeam.id)
      : [];
    const payload: WorkspaceBootstrapResponse = {
      teams: userTeams,
      selected_team_id: selectedTeam?.id ?? null,
      selected_team_role: selectedTeam?.my_role ?? null,
      selected_team_permissions: selectedTeam?.my_permissions ?? null,
      datasets: teamDatasets,
      selected_dataset_id: targetDataset?.id ?? null,
      initial_page: targetDataset ? state.buildPageResponse(targetDataset) : null,
    };
    await fulfillJson(route, payload);
    return true;
  }

  const pageMatch = /^\/api\/datasets\/([^/]+)\/episodes\/page$/.exec(pathname);
  if (pageMatch && method === "GET") {
    const datasetId = decodeURIComponent(pageMatch[1]);
    const ds = state.datasets.find((d) => d.id === datasetId);
    if (!ds) {
      await fulfillJson(route, { detail: "Dataset not found." }, 404);
      return true;
    }
    await fulfillJson(route, state.buildPageResponse(ds));
    return true;
  }

  const subtasksMatch = /^\/api\/episodes\/([^/]+)\/subtasks$/.exec(pathname);
  if (subtasksMatch && method === "PUT") {
    const epId = decodeURIComponent(subtasksMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as {
      subtasks: Array<{ id: string; start_frame: number; end_frame: number; label: string }>;
      expected_version?: number;
    };
    const nextVersion = (loc.episode.version ?? 1) + 1;
    const updated = {
      ...loc.episode,
      subtasks: body.subtasks,
      version: nextVersion,
      updated_at: new Date().toISOString(),
    };
    loc.state.episodes[loc.index] = updated;
    const history = buildHistory(loc.state);
    await fulfillJson(route, {
      dataset_id: loc.datasetId,
      action_label: "Edit Subtasks",
      affected_episode_ids: [epId],
      selected_episode_id: epId,
      history,
      updated_versions: { [epId]: nextVersion },
      episode_detail: { ...updated, history },
    });
    return true;
  }

  const taskMatch = /^\/api\/episodes\/([^/]+)\/task$/.exec(pathname);
  if (taskMatch && method === "PATCH") {
    const epId = decodeURIComponent(taskMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as { task_text: string; expected_version?: number };
    if (state.simulatedConflictPending && state.simulatedConflictPending.episodeId === epId) {
      const conflictCfg = state.simulatedConflictPending;
      state.simulatedConflictPending = null;
      loc.state.episodes[loc.index] = {
        ...loc.episode,
        version: (loc.episode.version ?? 1) + 1,
        tasks: [conflictCfg.serverTask],
        task_summary: conflictCfg.serverTask,
        is_deleted: conflictCfg.serverDeleted ?? loc.episode.is_deleted,
        updated_at: new Date().toISOString(),
        updated_by_user: conflictCfg.updatedByUser,
      };
      await fulfillJson(
        route,
        {
          detail: {
            code: "edit_conflict",
            reason: conflictCfg.reason ?? "field_conflict",
            message: "Episode was modified by another editor.",
          },
        },
        409,
      );
      return true;
    }
    if (
      body.expected_version !== undefined &&
      (loc.episode.version ?? 1) !== body.expected_version
    ) {
      await fulfillJson(
        route,
        {
          detail: {
            code: "edit_conflict",
            reason: "field_conflict",
            message: "Episode was modified by another editor.",
          },
        },
        409,
      );
      return true;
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
    await fulfillJson(route, result);
    return true;
  }

  const epRestoreMatch = /^\/api\/episodes\/([^/]+)\/restore$/.exec(pathname);
  if (epRestoreMatch && method === "POST") {
    const epId = decodeURIComponent(epRestoreMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    loc.state.undoStack.push({ episodes: cloneEpisodes(loc.state.episodes), label: "Restore episode" });
    loc.state.episodes[loc.index] = {
      ...loc.episode,
      version: (loc.episode.version ?? 1) + 1,
      is_deleted: false,
    };
    const updated = loc.state.episodes[loc.index];
    await fulfillJson(route, {
      id: updated.id,
      dataset_id: loc.datasetId,
      episode_index: updated.episode_index,
      version: updated.version,
      is_deleted: false,
      history: buildHistory(loc.state),
    });
    return true;
  }

  const epDeleteMatch = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
  if (epDeleteMatch && method === "DELETE") {
    const epId = decodeURIComponent(epDeleteMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    loc.state.undoStack.push({ episodes: cloneEpisodes(loc.state.episodes), label: "Delete episode" });
    loc.state.episodes[loc.index] = {
      ...loc.episode,
      version: (loc.episode.version ?? 1) + 1,
      is_deleted: true,
    };
    const updated = loc.state.episodes[loc.index];
    await fulfillJson(route, {
      id: updated.id,
      dataset_id: loc.datasetId,
      episode_index: updated.episode_index,
      version: updated.version,
      is_deleted: true,
      history: buildHistory(loc.state),
    });
    return true;
  }

  const epTrimMatch = /^\/api\/episodes\/([^/]+)\/trim$/.exec(pathname);
  if (epTrimMatch && method === "PATCH") {
    const epId = decodeURIComponent(epTrimMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as { start_frame: number; end_frame: number };
    const startFrame = Math.max(0, Math.trunc(body.start_frame));
    const endFrame = Math.max(startFrame, Math.trunc(body.end_frame));
    const nextLength = endFrame - startFrame + 1;
    loc.state.undoStack.push({ episodes: cloneEpisodes(loc.state.episodes), label: "Trim episode" });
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
    await fulfillJson(route, {
      dataset_id: loc.datasetId,
      action_label: "Trim episode",
      affected_episode_ids: [detail.id],
      selected_episode_id: detail.id,
      history,
      episode_detail: detail,
    });
    return true;
  }

  const epTrimResetMatch = /^\/api\/episodes\/([^/]+)\/trim\/reset$/.exec(pathname);
  if (epTrimResetMatch && method === "POST") {
    const epId = decodeURIComponent(epTrimResetMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    loc.state.undoStack.push({ episodes: cloneEpisodes(loc.state.episodes), label: "Reset trim" });
    let cursor = 0;
    const resetClips = loc.episode.clips.map((c) => {
      const total = c.source_total_frames;
      const updated = {
        ...c,
        start_frame: 0,
        end_frame: Math.max(0, total - 1),
        frame_count: total,
        timeline_start_frame: cursor,
        timeline_end_frame: cursor + Math.max(0, total - 1),
      };
      cursor += total;
      return updated;
    });
    loc.state.episodes[loc.index] = {
      ...loc.episode,
      version: (loc.episode.version ?? 1) + 1,
      length: cursor,
      duration_s: cursor / loc.episode.fps,
      is_trimmed: false,
      clips: resetClips,
    };
    const history = buildHistory(loc.state);
    const detail = { ...loc.state.episodes[loc.index], history };
    await fulfillJson(route, {
      dataset_id: loc.datasetId,
      action_label: "Reset trim",
      affected_episode_ids: [detail.id],
      selected_episode_id: detail.id,
      history,
      episode_detail: detail,
    });
    return true;
  }

  const epSplitMatch = /^\/api\/episodes\/([^/]+)\/split$/.exec(pathname);
  if (epSplitMatch && method === "POST") {
    const epId = decodeURIComponent(epSplitMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as { split_at_frame: number };
    const splitAt = Math.trunc(body.split_at_frame);
    if (splitAt <= 0 || splitAt >= loc.episode.length) {
      await fulfillJson(route, { detail: "Invalid split frame." }, 400);
      return true;
    }
    loc.state.undoStack.push({ episodes: cloneEpisodes(loc.state.episodes), label: "Split episode" });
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
    await fulfillJson(route, {
      dataset_id: loc.datasetId,
      action_label: "Split episode",
      affected_episode_ids: [firstHalf.id, secondHalf.id],
      selected_episode_id: selected.id,
      history,
      episode_detail: { ...selected, history },
    });
    return true;
  }

  const mergeMatch = /^\/api\/datasets\/([^/]+)\/episodes\/merge$/.exec(pathname);
  if (mergeMatch && method === "POST") {
    const datasetId = decodeURIComponent(mergeMatch[1]);
    const epState = state.episodeStateByDataset.get(datasetId);
    if (!epState) {
      await fulfillJson(route, { detail: "Dataset not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as { episode_ids: string[] };
    const targetIds = body.episode_ids ?? [];
    const toMerge = targetIds
      .map((id) => epState.episodes.find((ep) => ep.id === id))
      .filter((ep): ep is EpisodeDetail => Boolean(ep));
    if (toMerge.length < 2) {
      await fulfillJson(route, { detail: "Select at least 2 episodes to merge." }, 400);
      return true;
    }
    epState.undoStack.push({ episodes: cloneEpisodes(epState.episodes), label: "Merge episodes" });
    let cursorFrame = 0;
    const mergedClips = toMerge
      .flatMap((ep) =>
        ep.clips.map((c) => {
          const next = {
            ...c,
            timeline_start_frame: cursorFrame,
            timeline_end_frame: cursorFrame + c.frame_count - 1,
          };
          cursorFrame += c.frame_count;
          return next;
        }),
      )
      .map((c, idx) => ({ ...c, clip_index: idx }));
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
    const firstIdx = epState.episodes.findIndex((ep) => ep.id === targetIds[0]);
    const targetSet = new Set(targetIds);
    const remaining = epState.episodes.filter((ep) => !targetSet.has(ep.id));
    remaining.splice(Math.max(0, firstIdx), 0, mergedEp);
    epState.episodes = renumberEpisodes(remaining);
    const history = buildHistory(epState);
    const selected = epState.episodes.find((ep) => ep.id === mergedEp.id)!;
    await fulfillJson(route, {
      dataset_id: datasetId,
      action_label: "Merge episodes",
      affected_episode_ids: [selected.id],
      selected_episode_id: selected.id,
      history,
      episode_detail: { ...selected, history },
    });
    return true;
  }

  const bulkDeleteMatch = /^\/api\/datasets\/([^/]+)\/episodes\/bulk-delete$/.exec(pathname);
  if (bulkDeleteMatch && method === "POST") {
    const datasetId = decodeURIComponent(bulkDeleteMatch[1]);
    const epState = state.episodeStateByDataset.get(datasetId);
    if (!epState) {
      await fulfillJson(route, { detail: "Dataset not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as { episode_ids: string[] };
    const targetIds = body.episode_ids ?? [];
    if (targetIds.length < 1) {
      await fulfillJson(route, { detail: "Select at least 1 episode to delete." }, 400);
      return true;
    }
    const targetSet = new Set(targetIds);
    const label =
      targetIds.length === 1 ? "Delete 1 Episode" : `Delete ${targetIds.length} Episodes`;
    epState.undoStack.push({ episodes: cloneEpisodes(epState.episodes), label });
    for (const ep of epState.episodes) {
      if (targetSet.has(ep.id)) {
        ep.is_deleted = true;
        ep.version = (ep.version ?? 1) + 1;
      }
    }
    const history = buildHistory(epState);
    await fulfillJson(route, {
      dataset_id: datasetId,
      action_label: label,
      affected_episode_ids: targetIds,
      selected_episode_id: null,
      history,
    });
    return true;
  }

  const undoMatch = /^\/api\/datasets\/([^/]+)\/undo$/.exec(pathname);
  if (undoMatch && method === "POST") {
    const datasetId = decodeURIComponent(undoMatch[1]);
    const entry = state.episodeStateByDataset.get(datasetId);
    if (!entry || entry.undoStack.length === 0) {
      await fulfillJson(route, { detail: "Nothing to undo." }, 400);
      return true;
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
    await fulfillJson(route, result);
    return true;
  }

  const epDetailMatch = /^\/api\/episodes\/([^/]+)$/.exec(pathname);
  if (epDetailMatch && method === "GET") {
    const epId = decodeURIComponent(epDetailMatch[1]);
    const loc = state.findEpisodeLocation(epId);
    if (!loc) {
      await fulfillJson(route, { detail: "Episode not found." }, 404);
      return true;
    }
    await fulfillJson(route, { ...loc.episode, history: buildHistory(loc.state) });
    return true;
  }

  const telemetryMatch = /^\/api\/episodes\/([^/]+)\/telemetry$/.exec(pathname);
  if (telemetryMatch && method === "GET") {
    const epId = decodeURIComponent(telemetryMatch[1]);
    await fulfillJson(route, {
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
    return true;
  }

  const skipHistoryMatch = /^\/api\/datasets\/([^/]+)\/history\/skip$/.exec(pathname);
  if (skipHistoryMatch && method === "POST") {
    const datasetId = decodeURIComponent(skipHistoryMatch[1]);
    const epState = state.episodeStateByDataset.get(datasetId);
    if (!epState) {
      await fulfillJson(route, { detail: "Dataset not found." }, 404);
      return true;
    }
    epState.undoStack.pop();
    await fulfillJson(route, buildHistory(epState));
    return true;
  }

  return false;
}
