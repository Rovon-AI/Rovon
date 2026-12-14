import type {
  AuthConfig,
  AuthSession,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ChangeUsernameRequest,
  DeleteAccountResponse,
  LogoutResponse,
  UpdateProfileRequest,
} from "@/types/rovon";
import {
  ApiError,
  AUTH_REQUEST_TIMEOUT_MS,
  jsonRequestInit,
  requestJson,
} from "./client";

const AUTH_MUTATION_TIMEOUT_MS = 15_000;

export async function fetchAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  return requestJson<AuthConfig>(
    "/api/auth/config",
    { signal },
    AUTH_REQUEST_TIMEOUT_MS,
  );
}

export async function fetchCurrentSession(
  signal?: AbortSignal,
): Promise<AuthSession | null> {
  try {
    return await requestJson<AuthSession>(
      "/api/auth/me",
      { signal },
      AUTH_REQUEST_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

export async function loginAccount(
  username: string,
  password: string,
): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/login",
    jsonRequestInit("POST", { username, password }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function registerAccount(
  username: string,
  password: string,
  displayName?: string,
): Promise<AuthSession> {
  const trimmedDisplay = displayName?.trim();
  return requestJson<AuthSession>(
    "/api/auth/register",
    jsonRequestInit("POST", {
      username,
      password,
      ...(trimmedDisplay ? { display_name: trimmedDisplay } : {}),
    }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function loginDevMode(): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/dev-login",
    { method: "POST" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function logoutAccount(): Promise<LogoutResponse> {
  return requestJson<LogoutResponse>(
    "/api/auth/logout",
    { method: "POST" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function deleteAccount(password: string): Promise<DeleteAccountResponse> {
  return requestJson<DeleteAccountResponse>(
    "/api/auth/delete-account",
    jsonRequestInit("POST", { password }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function changeUsername(payload: ChangeUsernameRequest): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/username",
    jsonRequestInit("PATCH", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function changePassword(
  payload: ChangePasswordRequest,
): Promise<ChangePasswordResponse> {
  return requestJson<ChangePasswordResponse>(
    "/api/auth/password",
    jsonRequestInit("PUT", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function updateProfile(
  payload: UpdateProfileRequest,
): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/profile",
    jsonRequestInit("PATCH", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function uploadProfileAvatar(
  blob: Blob,
  filename: string = "avatar.webp",
): Promise<AuthSession> {
  const formData = new FormData();
  formData.append("file", blob, filename);
  return requestJson<AuthSession>(
    "/api/auth/profile/avatar",
    {
      method: "PUT",
      body: formData,
    },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function deleteProfileAvatar(): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/profile/avatar",
    { method: "DELETE" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}
