import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router";
import {
  ApiError,
  deleteAccount as deleteAccountApi,
  fetchAuthConfig,
  fetchCurrentSession,
  fetchTeams,
  isAbortError,
  logoutAccount,
  RequestTimeoutError,
  setUnauthorizedHandler,
} from "@/lib/api";
import type {
  AuthConfig,
  AuthSession,
  DeleteAccountResponse,
  TeamSummary,
} from "@/types/rovon";

const SELECTED_TEAM_STORAGE_PREFIX = "rovon.selected_team.v1";

const DEFAULT_AUTH_CONFIG: AuthConfig = {
  dev_mode_enabled: false,
  registration_enabled: true,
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

function readStoredTeamId(userId: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage.getItem(getSelectedTeamStorageKey(userId));
  } catch {
    return null;
  }
}

function writeStoredTeamId(userId: string, teamId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(getSelectedTeamStorageKey(userId), teamId);
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

function clearStoredTeamId(userId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(getSelectedTeamStorageKey(userId));
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

function pickInitialTeamId(teams: TeamSummary[], userId: string, preferredTeamId?: string): string {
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

interface AppSessionContextValue {
  authStatus: AuthStatus;
  authConfig: AuthConfig;
  authSession: AuthSession | null;
  authNoticeKind: AuthNoticeKind;
  teams: TeamSummary[];
  teamsLoading: boolean;
  selectedTeamId: string;
  activeTeam: TeamSummary | null;
  selectTeam: (teamId: string) => void;
  refreshTeams: (preferredTeamId?: string) => Promise<TeamSummary[]>;
  retryAuth: () => void;
  onAuthenticated: (session: AuthSession) => Promise<void>;
  updateAuthSession: (session: AuthSession) => void;
  logout: () => Promise<void>;
  isLoggingOut: boolean;
  deleteAccount: (password: string) => Promise<DeleteAccountResponse>;
  isDeletingAccount: boolean;
}

const AppSessionContext = createContext<AppSessionContextValue | null>(null);

export function AppSessionProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const pathnameRef = useRef<string>(pathname || "/");
  pathnameRef.current = pathname || "/";

  const [authStatus, setAuthStatus] = useState<AuthStatus>("checking");
  const [authConfig, setAuthConfig] = useState<AuthConfig>(DEFAULT_AUTH_CONFIG);
  const [authSession, setAuthSession] = useState<AuthSession | null>(null);
  const [authNoticeKind, setAuthNoticeKind] = useState<AuthNoticeKind>("none");
  const [authCheckNonce, setAuthCheckNonce] = useState<number>(0);

  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [teamsLoading, setTeamsLoading] = useState<boolean>(false);
  const [selectedTeamId, setSelectedTeamId] = useState<string>("");
  const [isLoggingOut, setIsLoggingOut] = useState<boolean>(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState<boolean>(false);

  const authSessionRef = useRef<AuthSession | null>(null);
  authSessionRef.current = authSession;
  const selectedTeamIdRef = useRef<string>("");
  selectedTeamIdRef.current = selectedTeamId;

  const loadTeamsForUser = useCallback(
    async (userId: string, preferredTeamId?: string): Promise<TeamSummary[]> => {
      setTeamsLoading(true);
      try {
        const list = await fetchTeams();
        setTeams(list);
        const nextId = pickInitialTeamId(list, userId, preferredTeamId ?? selectedTeamIdRef.current);
        setSelectedTeamId(nextId);
        if (nextId) {
          writeStoredTeamId(userId, nextId);
        }
        return list;
      } finally {
        setTeamsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthSession(null);
      setTeams([]);
      setSelectedTeamId("");
      setAuthStatus("unauthenticated");
      setAuthNoticeKind("expired");
      const current = pathnameRef.current;
      if (current && current !== "/login") {
        navigate(`/login?next=${encodeURIComponent(current)}`, { replace: true });
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [navigate]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    setAuthStatus("checking");
    Promise.allSettled([
      fetchAuthConfig(controller.signal),
      fetchCurrentSession(controller.signal),
    ])
      .then(async ([configResult, sessionResult]) => {
        if (!active) {
          return;
        }
        if (configResult.status === "fulfilled") {
          setAuthConfig(configResult.value);
        }
        if (sessionResult.status === "fulfilled" && sessionResult.value !== null) {
          const session = sessionResult.value;
          setAuthSession(session);
          setAuthNoticeKind("none");
          try {
            await loadTeamsForUser(session.user.id);
          } catch {
            // Team fetch errors are surfaced on individual workspace pages.
          }
          if (active) {
            setAuthStatus("authenticated");
          }
          return;
        }

        const err =
          sessionResult.status === "rejected"
            ? sessionResult.reason
            : configResult.status === "rejected"
              ? configResult.reason
              : null;
        setAuthSession(null);
        setTeams([]);
        setSelectedTeamId("");
        setAuthStatus("unauthenticated");
        if (err instanceof RequestTimeoutError) {
          setAuthNoticeKind("timeout");
        } else if (err instanceof ApiError && err.status === 401) {
          setAuthNoticeKind("none");
        } else if (err && !isAbortError(err)) {
          setAuthNoticeKind("connection");
        } else {
          setAuthNoticeKind("none");
        }
      })
      .catch(() => {
        if (!active) {
          return;
        }
        setAuthSession(null);
        setAuthStatus("unauthenticated");
        setAuthNoticeKind("connection");
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [authCheckNonce, loadTeamsForUser]);

  const selectTeam = useCallback((teamId: string) => {
    setSelectedTeamId(teamId);
    const uid = authSessionRef.current?.user.id;
    if (uid && teamId) {
      writeStoredTeamId(uid, teamId);
    }
  }, []);

  const refreshTeams = useCallback(
    async (preferredTeamId?: string): Promise<TeamSummary[]> => {
      const uid = authSessionRef.current?.user.id;
      if (!uid) {
        return [];
      }
      return loadTeamsForUser(uid, preferredTeamId);
    },
    [loadTeamsForUser],
  );

  const retryAuth = useCallback(() => {
    setAuthCheckNonce((prev) => prev + 1);
  }, []);

  const onAuthenticated = useCallback(
    async (session: AuthSession) => {
      setAuthSession(session);
      setAuthNoticeKind("none");
      try {
        await loadTeamsForUser(session.user.id);
      } catch {
        // Ignore transient errors; workspace page can retry.
      }
      setAuthStatus("authenticated");
    },
    [loadTeamsForUser],
  );

  const updateAuthSession = useCallback((session: AuthSession) => {
    setAuthSession(session);
  }, []);

  const logout = useCallback(async () => {
    setIsLoggingOut(true);
    try {
      await logoutAccount();
      setAuthSession(null);
      setTeams([]);
      setSelectedTeamId("");
      setAuthNoticeKind("none");
      setAuthStatus("unauthenticated");
      navigate("/login", { replace: true });
    } finally {
      setIsLoggingOut(false);
    }
  }, [navigate]);

  const deleteAccount = useCallback(
    async (password: string): Promise<DeleteAccountResponse> => {
      setIsDeletingAccount(true);
      try {
        const result = await deleteAccountApi(password);
        const deletedUserId = authSessionRef.current?.user.id;
        if (deletedUserId) {
          clearStoredTeamId(deletedUserId);
        }
        setAuthSession(null);
        setTeams([]);
        setSelectedTeamId("");
        setAuthNoticeKind("deleted");
        setAuthStatus("unauthenticated");
        navigate("/login", { replace: true });
        return result;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          setAuthSession(null);
          setTeams([]);
          setSelectedTeamId("");
          setAuthNoticeKind("expired");
          setAuthStatus("unauthenticated");
          navigate("/login", { replace: true });
        } else if (error instanceof ApiError && error.status === 409) {
          void refreshTeams().catch(() => {
            // Keep original 409 conflict error visible in the dialog if team refresh fails.
          });
        }
        throw error;
      } finally {
        setIsDeletingAccount(false);
      }
    },
    [navigate, refreshTeams],
  );

  const activeTeam = useMemo(
    () => teams.find((team) => team.id === selectedTeamId) ?? teams[0] ?? null,
    [selectedTeamId, teams],
  );

  const value = useMemo<AppSessionContextValue>(
    () => ({
      authStatus,
      authConfig,
      authSession,
      authNoticeKind,
      teams,
      teamsLoading,
      selectedTeamId,
      activeTeam,
      selectTeam,
      refreshTeams,
      retryAuth,
      onAuthenticated,
      updateAuthSession,
      logout,
      isLoggingOut,
      deleteAccount,
      isDeletingAccount,
    }),
    [
      activeTeam,
      authConfig,
      authNoticeKind,
      authSession,
      authStatus,
      deleteAccount,
      isDeletingAccount,
      isLoggingOut,
      logout,
      onAuthenticated,
      refreshTeams,
      retryAuth,
      selectTeam,
      selectedTeamId,
      teams,
      teamsLoading,
      updateAuthSession,
    ],
  );

  return <AppSessionContext.Provider value={value}>{children}</AppSessionContext.Provider>;
}

export function useAppSession(): AppSessionContextValue {
  const ctx = useContext(AppSessionContext);
  if (!ctx) {
    throw new Error("useAppSession must be used inside AppSessionProvider.");
  }
  return ctx;
}
