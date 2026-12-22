import {
  ChevronDown,
  Database,
  Home,
  Loader2,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Users,
  X,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { DemoModeBanner } from "@/components/DemoModeBanner";
import { WorkspaceAccountPopover } from "@/components/workspace/WorkspaceAccountPopover";
import { WorkspaceSidebar, type WorkspaceNavItem } from "@/components/workspace/WorkspaceSidebar";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import { setHomeTutorialDismissed } from "@/lib/workspacePreferences";

const SIDEBAR_COLLAPSED_STORAGE_KEY = "rovon.workspace.sidebar_collapsed.v1";

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { pathname: rawPathname } = useLocation();
  const pathname = rawPathname || "/home";
  const { messages } = useLocale();
  const {
    authStatus,
    authSession,
    teams,
    selectedTeamId,
    activeTeam,
    selectTeam,
    logout,
    isLoggingOut,
  } = useAppSession();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const wasMobileNavOpenRef = useRef(false);

  useEffect(() => {
    const mainEl = mainRef.current;
    if (mainEl) {
      mainEl.inert = mobileNavOpen;
    }
    if (mobileNavOpen) {
      wasMobileNavOpenRef.current = true;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          setMobileNavOpen(false);
        }
      };
      window.addEventListener("keydown", onKeyDown);
      return () => {
        window.removeEventListener("keydown", onKeyDown);
      };
    }
    if (wasMobileNavOpenRef.current) {
      wasMobileNavOpenRef.current = false;
      mobileMenuBtnRef.current?.focus();
    }
    return undefined;
  }, [mobileNavOpen]);

  // Restore sidebar preference post-mount to avoid SSR hydration mismatch.
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
      if (saved === "1") {
        setSidebarCollapsed(true);
      }
    } catch {
      // Ignore storage access failures.
    }
  }, []);

  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage access failures.
      }
      return next;
    });
  };

  useEffect(() => {
    if (authStatus === "unauthenticated") {
      navigate(`/login?next=${encodeURIComponent(pathname)}`, { replace: true });
    }
  }, [authStatus, navigate, pathname]);

  // Keep selected team in sync when navigating directly to /teams/[teamId].
  useEffect(() => {
    const match = /^\/teams\/([^/]+)/.exec(pathname);
    if (match && match[1] && teams.some((t) => t.id === match[1]) && match[1] !== selectedTeamId) {
      selectTeam(match[1]);
    }
  }, [pathname, selectTeam, selectedTeamId, teams]);

  if (authStatus !== "authenticated" || !authSession) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-white text-neutral-600 dark:bg-neutral-950 dark:text-neutral-400">
        <div className="flex items-center gap-2.5 text-sm font-medium">
          <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  const teamHref = selectedTeamId ? `/teams/${selectedTeamId}` : "/teams";
  const canEdit = activeTeam ? activeTeam.my_permissions.can_edit : true;

  const navItems: ReadonlyArray<WorkspaceNavItem> = [
    {
      id: "home",
      href: "/home",
      label: messages.nav.home,
      icon: Home,
      isActive: pathname === "/home",
    },
    {
      id: "datasets",
      href: "/datasets",
      label: messages.nav.datasets,
      icon: Database,
      isActive: pathname === "/datasets" || pathname.startsWith("/datasets/"),
    },
    {
      id: "teams",
      href: teamHref,
      label: messages.nav.team,
      icon: Users,
      isActive: pathname === "/teams" || pathname.startsWith("/teams/"),
    },
  ];

  const handleShowTutorial = () => {
    setHomeTutorialDismissed(false);
    if (pathname !== "/home") {
      navigate("/home");
    }
  };

  const handleTeamChange = (nextTeamId: string) => {
    selectTeam(nextTeamId);
    if (pathname.startsWith("/teams/")) {
      navigate(`/teams/${nextTeamId}`);
    }
  };

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-white text-neutral-950 dark:bg-neutral-950 dark:text-neutral-50">
      <DemoModeBanner />
      {/* Top workspace header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 bg-white px-3.5 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex min-w-0 items-center gap-2.5">
          {/* Mobile menu toggle */}
          <Button
            ref={mobileMenuBtnRef}
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen((prev) => !prev)}
            aria-label="Toggle navigation"
            aria-expanded={mobileNavOpen}
            className="h-8 w-8 rounded text-neutral-700 hover:bg-neutral-100 md:hidden dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            {mobileNavOpen ? (
              <X className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <Menu className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>

          {/* Desktop quick sidebar collapse/expand toggle */}
          <Button
            variant="ghost"
            size="icon"
            onClick={toggleSidebarCollapsed}
            title={sidebarCollapsed ? "Expand workspace sidebar" : "Collapse workspace sidebar"}
            aria-label={sidebarCollapsed ? "Expand workspace sidebar" : "Collapse workspace sidebar"}
            aria-pressed={sidebarCollapsed}
            className="hidden h-8 w-8 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:inline-flex dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>

          <Link
            to="/home"
            className="flex shrink-0 items-center rounded px-1 py-1 transition-colors duration-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <img
              src="/images/rovon-logo.png"
              alt="Rovon"
              className="h-5 w-auto object-contain dark:invert dark:hue-rotate-180"
            />
          </Link>

          <span className="text-neutral-300 dark:text-neutral-700">/</span>

          <div className="relative flex items-center">
            <select
              aria-label="Team selector"
              value={selectedTeamId}
              onChange={(event) => handleTeamChange(event.target.value)}
              className="h-8 max-w-[220px] cursor-pointer appearance-none rounded border border-neutral-300 bg-white pr-8 pl-2.5 text-sm font-medium text-neutral-900 outline-none transition-colors duration-100 hover:border-neutral-400 focus-visible:border-[#0a4c95] focus-visible:ring-2 focus-visible:ring-[#0a4c95]/25 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:border-neutral-600 dark:focus-visible:border-blue-500 dark:focus-visible:ring-blue-500/30"
            >
              {teams.length === 0 ? (
                <option value="">{messages.nav.noTeams}</option>
              ) : (
                teams.map((team) => {
                  const tag = team.is_personal
                    ? ` (${messages.team.personalTag})`
                    : team.is_default
                      ? ` (${messages.team.defaultTag})`
                      : "";
                  return (
                    <option key={team.id} value={team.id}>
                      {team.name}
                      {tag}
                    </option>
                  );
                })
              )}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2.5 h-4 w-4 text-neutral-500 dark:text-neutral-400"
              strokeWidth={1.75}
            />
          </div>

          {!canEdit && (
            <span className="hidden rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900 sm:inline-flex dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200">
              {messages.team.readOnlyBadge}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          {/* Circular avatar-only account trigger */}
          <WorkspaceAccountPopover
            authSession={authSession}
            isLoggingOut={isLoggingOut}
            onShowTutorial={handleShowTutorial}
            onLogout={() => void logout()}
          />
        </div>
      </header>

      {/* Main body: Collapsible left workspace sidebar + page viewport */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <WorkspaceSidebar
          navItems={navItems}
          activeTeam={activeTeam}
          sidebarCollapsed={sidebarCollapsed}
          mobileNavOpen={mobileNavOpen}
          onCloseMobileNav={() => setMobileNavOpen(false)}
          onToggleCollapse={toggleSidebarCollapsed}
        />

        {mobileNavOpen && (
          <button
            type="button"
            aria-label="Close navigation overlay"
            onClick={() => setMobileNavOpen(false)}
            className="absolute inset-0 z-20 bg-neutral-950/25 md:hidden dark:bg-black/60"
          />
        )}

        <main
          ref={mainRef}
          className="min-w-0 flex-1 overflow-y-auto overscroll-contain bg-white [scrollbar-gutter:stable] dark:bg-neutral-950"
        >
          {children}
        </main>
      </div>
    </div>
  );
}
