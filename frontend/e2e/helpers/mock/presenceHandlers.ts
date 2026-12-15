import type { AuthUser, PresenceParticipant } from "@/types/rovon";
import { fulfillJson, type RouteContext } from "./types";

export async function handlePresenceAndEventRoutes(
  ctx: RouteContext,
  user: AuthUser,
): Promise<boolean> {
  const { route, request, url, pathname, method, state } = ctx;

  const datasetPresenceMatch = /^\/api\/datasets\/([^/]+)\/presence$/.exec(pathname);
  if (datasetPresenceMatch) {
    const datasetId = decodeURIComponent(datasetPresenceMatch[1]);
    const dsObj = state.datasets.find((d) => d.id === datasetId);
    const teamRec = dsObj ? state.teams.find((t) => t.id === dsObj.team_id) : undefined;
    if (!dsObj || !teamRec) {
      await fulfillJson(route, { detail: "Dataset not found." }, 404);
      return true;
    }
    const autoLock = Boolean(teamRec.episode_auto_lock && !teamRec.is_personal);
    const member = teamRec.members.find((m) => m.user_id === user.id);
    const canEditDs = Boolean(member?.effective_permissions.can_edit);
    const rawActor = request.headers()["x-rovon-actor-id"] || "default";
    const scopedActor = `${user.id}:${rawActor}`;

    if (method === "GET") {
      const list = state.presenceRoster.filter((p) => p.dataset_id === datasetId);
      await fulfillJson(route, {
        dataset_id: datasetId,
        episode_auto_lock: autoLock,
        lease_ttl_s: 45,
        participants: list,
      });
      return true;
    }
    if (method === "PUT") {
      const body = (request.postDataJSON() ?? {}) as {
        episode_id?: string | null;
        request_lock?: boolean;
      };
      const epId = body.episode_id ?? null;
      const reqLock = body.request_lock ?? true;
      const epState = state.episodeStateByDataset.get(datasetId);
      const epIdx = epId
        ? (epState?.episodes.find((ep) => ep.id === epId)?.episode_index ?? null)
        : null;

      let hasLock = false;
      let mode: "editing" | "viewing" = "viewing";
      let lockDeniedBy: PresenceParticipant | null = null;
      if (autoLock) {
        if (canEditDs && epId && reqLock) {
          const holder = state.presenceRoster.find(
            (p) => p.dataset_id === datasetId && p.episode_id === epId && p.has_lock,
          );
          if (!holder || holder.actor_id === scopedActor) {
            hasLock = true;
            mode = "editing";
          } else if (holder.user_id === user.id) {
            state.presenceRoster = state.presenceRoster.map((p) =>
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
      state.presenceRoster = [
        ...state.presenceRoster.filter(
          (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
        ),
        selfEntry,
      ];
      await fulfillJson(route, {
        dataset_id: datasetId,
        episode_auto_lock: autoLock,
        lease_ttl_s: 45,
        participants: state.presenceRoster.filter((p) => p.dataset_id === datasetId),
        self_presence: selfEntry,
        lock_denied_by: lockDeniedBy,
      });
      return true;
    }
    if (method === "DELETE") {
      const beforeLen = state.presenceRoster.length;
      state.presenceRoster = state.presenceRoster.filter(
        (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
      );
      await fulfillJson(route, { ok: true, removed: state.presenceRoster.length < beforeLen });
      return true;
    }
  }

  const leavePresenceMatch = /^\/api\/datasets\/([^/]+)\/presence\/leave$/.exec(pathname);
  if (leavePresenceMatch && method === "POST") {
    const datasetId = decodeURIComponent(leavePresenceMatch[1]);
    const rawActor =
      url.searchParams.get("actor_id") || request.headers()["x-rovon-actor-id"] || "default";
    const scopedActor = `${user.id}:${rawActor}`;
    const beforeLen = state.presenceRoster.length;
    state.presenceRoster = state.presenceRoster.filter(
      (p) => !(p.dataset_id === datasetId && p.actor_id === scopedActor),
    );
    await fulfillJson(route, { ok: true, removed: state.presenceRoster.length < beforeLen });
    return true;
  }

  const forceReleaseMatch =
    /^\/api\/datasets\/([^/]+)\/episodes\/([^/]+)\/lock\/force-release$/.exec(pathname);
  if (forceReleaseMatch && method === "POST") {
    const datasetId = decodeURIComponent(forceReleaseMatch[1]);
    const epId = decodeURIComponent(forceReleaseMatch[2]);
    const dsObj = state.datasets.find((d) => d.id === datasetId);
    const teamRec = dsObj ? state.teams.find((t) => t.id === dsObj.team_id) : undefined;
    const member = teamRec?.members.find((m) => m.user_id === user.id);
    if (!dsObj || !teamRec || !member?.effective_permissions.can_manage_members) {
      await fulfillJson(route, { detail: "Forbidden" }, 403);
      return true;
    }
    state.presenceRoster = state.presenceRoster.map((p) =>
      p.dataset_id === datasetId && p.episode_id === epId && p.has_lock
        ? { ...p, has_lock: false, mode: "viewing" }
        : p,
    );
    await fulfillJson(route, {
      dataset_id: datasetId,
      episode_auto_lock: Boolean(teamRec.episode_auto_lock && !teamRec.is_personal),
      lease_ttl_s: 45,
      participants: state.presenceRoster.filter((p) => p.dataset_id === datasetId),
    });
    return true;
  }

  if (/^\/api\/datasets\/[^/]+\/events$/.test(pathname)) {
    await route.fulfill({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": connected\n\n",
    });
    return true;
  }

  return false;
}
