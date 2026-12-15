import type { AuthUser, ChangePasswordResponse } from "@/types/rovon";
import { fulfillJson, type RouteContext } from "./types";

export async function handlePublicAuthRoutes(ctx: RouteContext): Promise<boolean> {
  const { route, request, pathname, method, state } = ctx;

  if (pathname === "/api/auth/config" && method === "GET") {
    await fulfillJson(route, state.authConfig);
    return true;
  }

  if (pathname === "/api/auth/me" && method === "GET") {
    const session = state.currentSession();
    await fulfillJson(
      route,
      session ?? { detail: "Authentication required." },
      session ? 200 : 401,
    );
    return true;
  }

  if (pathname === "/api/auth/register" && method === "POST") {
    const body = request.postDataJSON() as {
      username?: string;
      password?: string;
      display_name?: string | null;
    };
    const username = (body.username ?? "").trim();
    const password = body.password ?? "";
    if (state.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      await fulfillJson(route, { detail: "Username is already taken." }, 409);
      return true;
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
    state.users.push(newUser);
    state.passwords.set(username, password);
    state.teams.push({
      id: `team-personal-${username}`,
      slug: `personal-${username}`,
      name: `${newUser.display_name} Personal`,
      is_personal: true,
      is_default: false,
      episode_auto_lock: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      members: [state.makeMember(newUser, "owner")],
    });
    state.activeUsername = username;
    await fulfillJson(route, state.currentSession(), 201);
    return true;
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    const body = request.postDataJSON() as { username?: string; password?: string };
    const rawKey = (body.username ?? "").trim();
    const matchedUser = state.users.find((u) => u.username.toLowerCase() === rawKey.toLowerCase());
    const expectedPw = matchedUser ? state.passwords.get(matchedUser.username) : undefined;
    if (matchedUser && expectedPw && body.password === expectedPw) {
      state.activeUsername = matchedUser.username;
      await fulfillJson(route, state.currentSession());
      return true;
    }
    await fulfillJson(route, { detail: "Invalid username or password." }, 401);
    return true;
  }

  if (pathname === "/api/auth/logout" && method === "POST") {
    state.activeUsername = null;
    await fulfillJson(route, { ok: true });
    return true;
  }

  if (pathname === "/api/auth/username" && method === "PATCH") {
    const session = state.currentSession();
    if (!session) {
      await fulfillJson(route, { detail: "Authentication required." }, 401);
      return true;
    }
    if (session.user.is_dev_account) {
      await fulfillJson(route, { detail: "Development account username cannot be changed." }, 403);
      return true;
    }
    const body = (request.postDataJSON() ?? {}) as {
      username?: string;
      current_password?: string;
    };
    const nextUsername = (body.username ?? "").trim();
    const currentPw = body.current_password ?? "";
    const expectedPw = state.passwords.get(session.user.username);
    if (!expectedPw || currentPw !== expectedPw) {
      await fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      return true;
    }
    if (nextUsername === session.user.username) {
      await fulfillJson(
        route,
        { detail: "New username must be different from your current username." },
        400,
      );
      return true;
    }
    const normalized = nextUsername.toLowerCase();
    if (["dev", "guest", "system", "root", "admin", "anonymous"].includes(normalized)) {
      await fulfillJson(
        route,
        { detail: `Username '${nextUsername}' is reserved and cannot be used.` },
        400,
      );
      return true;
    }
    if (state.users.some((u) => u.id !== session.user.id && u.username.toLowerCase() === normalized)) {
      await fulfillJson(route, { detail: "This username is already taken." }, 409);
      return true;
    }

    const oldUsername = session.user.username;
    session.user.username = nextUsername;
    state.passwords.delete(oldUsername);
    state.passwords.set(nextUsername, expectedPw);
    state.activeUsername = nextUsername;
    for (const team of state.teams) {
      for (const member of team.members) {
        if (member.user_id === session.user.id) {
          member.username = nextUsername;
        }
      }
    }
    await fulfillJson(route, state.currentSession());
    return true;
  }

  if (pathname === "/api/auth/password" && method === "PUT") {
    const session = state.currentSession();
    if (!session) {
      await fulfillJson(route, { detail: "Authentication required." }, 401);
      return true;
    }
    if (session.user.is_dev_account) {
      await fulfillJson(route, { detail: "Development account password cannot be changed." }, 403);
      return true;
    }
    const body = (request.postDataJSON() ?? {}) as {
      current_password?: string;
      new_password?: string;
    };
    const currentPw = body.current_password ?? "";
    const newPw = body.new_password ?? "";
    const expectedPw = state.passwords.get(session.user.username);
    if (!expectedPw || currentPw !== expectedPw) {
      await fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      return true;
    }
    if (newPw === currentPw) {
      await fulfillJson(
        route,
        { detail: "New password must be different from current password." },
        400,
      );
      return true;
    }
    state.passwords.set(session.user.username, newPw);
    const resp: ChangePasswordResponse = {
      session: state.currentSession()!,
      revoked_other_sessions: 1,
    };
    await fulfillJson(route, resp);
    return true;
  }

  if (pathname === "/api/auth/delete-account" && method === "POST") {
    const session = state.currentSession();
    if (!session) {
      await fulfillJson(route, { detail: "Authentication required." }, 401);
      return true;
    }
    const body = request.postDataJSON() as { password?: string };
    if (session.user.is_dev_account) {
      await fulfillJson(route, { detail: "Development account cannot be deleted." }, 403);
      return true;
    }
    if (body.password !== "TestPass123") {
      await fulfillJson(route, { detail: "Current password is incorrect." }, 403);
      return true;
    }
    const ownedShared = state.teams.some(
      (team) =>
        !team.is_personal &&
        team.members.some((m) => m.user_id === session.user.id && m.role === "owner"),
    );
    if (ownedShared) {
      await fulfillJson(
        route,
        {
          detail:
            "Transfer ownership of or delete shared teams you own before deleting your account.",
        },
        409,
      );
      return true;
    }
    const personalTeam = state.teams.find(
      (team) => team.is_personal && team.members.some((m) => m.user_id === session.user.id),
    );
    const personalDatasetCount = personalTeam
      ? state.datasets.filter((ds) => ds.team_id === personalTeam.id).length
      : 0;
    const deletedUsername = session.user.username;
    const userIdx = state.users.findIndex((u) => u.id === session.user.id);
    if (userIdx >= 0) {
      state.users.splice(userIdx, 1);
    }
    state.passwords.delete(deletedUsername);
    state.activeUsername = null;
    await fulfillJson(route, {
      ok: true,
      deleted_username: deletedUsername,
      deleted_personal_datasets: personalDatasetCount,
    });
    return true;
  }

  return false;
}

export async function handleProfileRoutes(ctx: RouteContext, user: AuthUser): Promise<boolean> {
  const { route, request, pathname, method, state } = ctx;

  if (pathname === "/api/auth/profile" && method === "PATCH") {
    const body = request.postDataJSON() as {
      display_name?: string;
      email?: string | null;
      show_email_to_team?: boolean;
    };
    const cleanedName = (body.display_name ?? "").trim();
    if (!cleanedName) {
      await fulfillJson(route, { detail: "Display name is required." }, 422);
      return true;
    }
    const cleanedEmail = body.email ? body.email.trim().toLowerCase() : null;
    user.display_name = cleanedName;
    user.email = cleanedEmail || null;
    user.show_email_to_team = Boolean(user.email && body.show_email_to_team);
    await fulfillJson(route, state.currentSession());
    return true;
  }

  if (pathname === "/api/auth/profile/avatar" && method === "PUT") {
    const bodyBuffer = request.postDataBuffer() ?? Buffer.alloc(0);
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    state.avatarPayloads.set(user.id, {
      bytes: bodyBuffer.length > 0 ? tinyPng : tinyPng,
      contentType: "image/png",
    });
    user.avatar_url = `/api/users/${user.id}/avatar?v=${Date.now()}`;
    await fulfillJson(route, state.currentSession());
    return true;
  }

  if (pathname === "/api/auth/profile/avatar" && method === "DELETE") {
    state.avatarPayloads.delete(user.id);
    user.avatar_url = null;
    await fulfillJson(route, state.currentSession());
    return true;
  }

  const userAvatarMatch = /^\/api\/users\/([^/]+)\/avatar$/.exec(pathname);
  if (userAvatarMatch && method === "GET") {
    const targetUserId = decodeURIComponent(userAvatarMatch[1]);
    const sharesTeam =
      targetUserId === user.id ||
      state.teams.some(
        (t) =>
          t.members.some((m) => m.user_id === user.id) &&
          t.members.some((m) => m.user_id === targetUserId),
      );
    const stored = state.avatarPayloads.get(targetUserId);
    if (!sharesTeam || !stored) {
      await fulfillJson(route, { detail: "Avatar not found." }, 404);
      return true;
    }
    await route.fulfill({
      status: 200,
      contentType: stored.contentType,
      body: stored.bytes,
    });
    return true;
  }

  return false;
}
