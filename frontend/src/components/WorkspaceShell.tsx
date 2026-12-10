"use client";

import {
  BookOpen,
  ChevronDown,
  Database,
  Globe,
  Home,
  Loader2,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  User,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";
import { setHomeTutorialDismissed } from "@/lib/workspacePreferences";

const SIDEBAR_COLLAPSED_STORAGE_KEY = "ticklab.workspace.sidebar_collapsed.v1";

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname() || "/home";
  const { locale, setLocale, messages } = useLocale();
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
      router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    }
  }, [authStatus, pathname, router]);

  // Keep selected team in sync when navigating directly to /teams/[teamId].
  useEffect(() => {
    const match = /^\/teams\/([^/]+)/.exec(pathname);
    if (match && match[1] && teams.some((t) => t.id === match[1]) && match[1] !== selectedTeamId) {
      selectTeam(match[1]);
    }
  }, [pathname, selectTeam, selectedTeamId, teams]);

  if (authStatus !== "authenticated" || !authSession) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-zinc-400" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  const teamHref = selectedTeamId ? `/teams/${selectedTeamId}` : "/teams";
  const canEdit = activeTeam ? activeTeam.my_permissions.can_edit : true;

  const navItems: ReadonlyArray<{
    id: string;
    href?: string;
    label: string;
    icon: typeof Database;
    isActive: boolean;
    disabled?: boolean;
    badge?: string;
  }> = [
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
    {
      id: "settings",
      label: messages.nav.settings,
      icon: Settings,
      isActive: false,
      disabled: true,
      badge: messages.settingsPage.plannedBadge,
    },
  ];

  const handleShowTutorial = () => {
    setHomeTutorialDismissed(false);
    if (pathname !== "/home") {
      router.push("/home");
    }
  };

  const handleTeamChange = (nextTeamId: string) => {
    selectTeam(nextTeamId);
    if (pathname.startsWith("/teams/")) {
      router.push(`/teams/${nextTeamId}`);
    }
  };

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-zinc-50 text-zinc-900">
      {/* Top workspace header */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-white px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          {/* Mobile menu toggle */}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen((prev) => !prev)}
            aria-label="Toggle navigation"
            className="h-8 w-8 rounded-md text-zinc-600 hover:bg-zinc-100 md:hidden"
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
            className="hidden h-8 w-8 rounded-md text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 md:inline-flex"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>

          <Link
            href="/home"
            className="flex shrink-0 items-center rounded-md px-1.5 py-1 transition-colors duration-100 hover:bg-zinc-100"
          >
            <img
              src="/images/ticklab-logo.png"
              alt="TickLab"
              className="h-7 w-auto object-contain"
            />
          </Link>

          <span className="text-zinc-300">/</span>

          <div className="relative flex items-center">
            <select
              aria-label="Team selector"
              value={selectedTeamId}
              onChange={(event) => handleTeamChange(event.target.value)}
              className="h-8 max-w-[220px] cursor-pointer appearance-none rounded-md border border-zinc-200 bg-zinc-50 pr-8 pl-3 text-[13px] font-medium text-zinc-800 outline-none transition-colors duration-100 hover:bg-zinc-100 focus:border-blue-600 focus:bg-white"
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
              className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-zinc-400"
              strokeWidth={1.75}
            />
          </div>

          {!canEdit && (
            <Badge
              variant="outline"
              className="hidden h-6 rounded-md border-amber-200 bg-amber-50 px-2 text-xs font-medium text-amber-800 sm:inline-flex"
            >
              {messages.team.readOnlyBadge}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Language toggle */}
          <div className="hidden items-center rounded-md border border-zinc-200 bg-zinc-50 p-0.5 sm:flex">
            {SUPPORTED_LOCALES.map((item) => {
              const active = locale === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => setLocale(item.code)}
                  className={`rounded-sm px-2.5 py-1 text-xs font-medium transition-colors duration-100 ${
                    active
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200"
                      : "text-zinc-500 hover:text-zinc-800"
                  }`}
                >
                  {item.code.toUpperCase()}
                </button>
              );
            })}
          </div>

          {/* Account popover */}
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-2 rounded-md border-zinc-200 bg-white px-2.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-50"
                />
              }
            >
              <User className="h-4 w-4 text-zinc-500" strokeWidth={1.75} />
              <span className="max-w-[120px] truncate">{authSession.user.display_name}</span>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              sideOffset={6}
              className="w-64 rounded-lg border-zinc-200 p-3.5 shadow-md"
            >
              <div className="space-y-3">
                <div className="space-y-0.5 border-b border-zinc-100 pb-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-zinc-900">
                      {authSession.user.display_name}
                    </span>
                    {authSession.user.is_dev_account && (
                      <Badge
                        variant="outline"
                        className="rounded-md border-amber-200 bg-amber-50 px-1.5 py-0 text-[11px] text-amber-800"
                      >
                        {messages.account.devModeBadge}
                      </Badge>
                    )}
                  </div>
                  <div className="font-mono text-xs text-zinc-500">
                    @{authSession.user.username}
                  </div>
                </div>

                <div className="space-y-1.5 sm:hidden">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-500">
                    <Globe className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>{messages.account.languageLabel}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {SUPPORTED_LOCALES.map((item) => (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => setLocale(item.code)}
                        className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors duration-100 ${
                          locale === item.code
                            ? "border-blue-600 bg-blue-50 text-blue-700"
                            : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50"
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <button
                    type="button"
                    onClick={handleShowTutorial}
                    className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] font-medium text-zinc-700 transition-colors duration-100 hover:bg-zinc-100"
                  >
                    <BookOpen className="h-4 w-4 text-zinc-500" strokeWidth={1.75} />
                    <span>{messages.nav.showTutorial}</span>
                  </button>

                  <button
                    type="button"
                    disabled={isLoggingOut}
                    onClick={() => void logout()}
                    className="flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] font-medium text-rose-700 transition-colors duration-100 hover:bg-rose-50 disabled:opacity-50"
                  >
                    <LogOut className="h-4 w-4" strokeWidth={1.75} />
                    <span>
                      {isLoggingOut ? messages.account.loggingOut : messages.account.logout}
                    </span>
                  </button>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      {/* Main body: Collapsible left workspace sidebar + page viewport */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <aside
          className={`${
            mobileNavOpen ? "absolute inset-y-0 left-0 z-30 flex w-[256px] shadow-md" : "hidden"
          } shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 transition-[width] duration-150 md:static md:flex md:shadow-none ${
            sidebarCollapsed ? "md:w-[64px]" : "md:w-[252px]"
          }`}
        >
          {!sidebarCollapsed && (
            <div className="px-4 pt-4 pb-2 text-xs font-semibold tracking-wider text-zinc-500 uppercase">
              {messages.nav.workspaceLabel}
            </div>
          )}

          <nav
            aria-label="Workspace navigation"
            className={`flex flex-1 flex-col gap-1.5 ${
              sidebarCollapsed ? "px-2 py-3" : "px-3 py-2"
            }`}
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              if (item.disabled || !item.href) {
                return (
                  <div
                    key={item.id}
                    title={sidebarCollapsed ? `${item.label} (${item.badge ?? ""})` : undefined}
                    aria-disabled="true"
                    className={`flex h-10 cursor-not-allowed items-center rounded-md text-sm font-medium text-zinc-400 ${
                      sidebarCollapsed ? "justify-center px-0" : "justify-between px-3.5"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <Icon className="h-4 w-4 shrink-0 text-zinc-300" strokeWidth={1.75} />
                      {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                    </span>
                    {!sidebarCollapsed && item.badge && (
                      <span className="rounded-sm border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500">
                        {item.badge}
                      </span>
                    )}
                  </div>
                );
              }

              return (
                <Link
                  key={item.id}
                  href={item.href}
                  title={sidebarCollapsed ? item.label : undefined}
                  onClick={() => setMobileNavOpen(false)}
                  className={`relative flex h-10 items-center rounded-md text-sm font-medium transition-colors duration-100 ${
                    sidebarCollapsed ? "justify-center px-0" : "justify-between px-3.5"
                  } ${
                    item.isActive
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200"
                      : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
                  }`}
                >
                  {item.isActive && (
                    <span
                      className="absolute inset-y-2 left-0 w-0.5 rounded-r bg-blue-600"
                      aria-hidden="true"
                    />
                  )}
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        item.isActive ? "text-blue-600" : "text-zinc-400"
                      }`}
                      strokeWidth={1.75}
                    />
                    {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                  </span>
                </Link>
              );
            })}
          </nav>

          {activeTeam && !sidebarCollapsed && (
            <div className="border-t border-zinc-200 px-4 py-3.5">
              <div className="truncate text-[13px] font-semibold text-zinc-900">
                {activeTeam.name}
              </div>
              <div className="mt-1 flex items-center gap-2 font-mono text-xs text-zinc-500 tabular-nums">
                <span>{activeTeam.my_role}</span>
                <span>·</span>
                <span>{activeTeam.dataset_count} ds</span>
                <span>·</span>
                <span>{activeTeam.member_count} mem</span>
              </div>
            </div>
          )}

          <div className="hidden border-t border-zinc-200 p-2 md:block">
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title={sidebarCollapsed ? "Expand workspace sidebar" : "Collapse workspace sidebar"}
              className={`flex h-9 w-full items-center rounded-md text-xs font-medium text-zinc-500 transition-colors duration-100 hover:bg-zinc-100 hover:text-zinc-900 ${
                sidebarCollapsed ? "justify-center px-0" : "gap-2.5 px-2.5"
              }`}
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
              ) : (
                <>
                  <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
                  <span>{locale === "ja" ? "サイドバーを折りたたむ" : "Collapse sidebar"}</span>
                </>
              )}
            </button>
          </div>
        </aside>

        {mobileNavOpen && (
          <button
            type="button"
            aria-label="Close navigation overlay"
            onClick={() => setMobileNavOpen(false)}
            className="absolute inset-0 z-20 bg-zinc-900/20 md:hidden"
          />
        )}

        <main className="min-w-0 flex-1 overflow-y-auto bg-white">{children}</main>
      </div>
    </div>
  );
}
