"use client";

import {
  BookOpen,
  ChevronDown,
  Cpu,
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
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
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
      <div className="flex h-dvh w-screen items-center justify-center bg-white text-neutral-600 dark:bg-neutral-950 dark:text-neutral-400">
        <div className="flex items-center gap-2.5 text-sm font-medium">
          <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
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
    unimplemented?: boolean;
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
      id: "robots",
      label: locale === "ja" ? "ロボット連携" : "Robots",
      icon: Cpu,
      isActive: false,
      disabled: true,
      unimplemented: true,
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
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-white text-neutral-950 dark:bg-neutral-950 dark:text-neutral-50">
      {/* Top workspace header */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 bg-white px-4 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex min-w-0 items-center gap-3">
          {/* Mobile menu toggle */}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen((prev) => !prev)}
            aria-label="Toggle navigation"
            className="h-9 w-9 rounded text-neutral-700 hover:bg-neutral-100 md:hidden dark:text-neutral-300 dark:hover:bg-neutral-800"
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
            className="hidden h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:inline-flex dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <PanelLeftClose className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>

          <Link
            href="/home"
            className="flex shrink-0 items-center rounded px-1 py-1 transition-colors duration-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <img
              src="/images/ticklab-wordmark.png"
              alt="TickLab"
              className="h-[22px] w-auto object-contain dark:invert dark:hue-rotate-180"
            />
          </Link>

          <span className="text-neutral-300 dark:text-neutral-700">/</span>

          <div className="relative flex items-center">
            <select
              aria-label="Team selector"
              value={selectedTeamId}
              onChange={(event) => handleTeamChange(event.target.value)}
              className="h-9 max-w-[240px] cursor-pointer appearance-none rounded border border-neutral-300 bg-white pr-8 pl-3 text-sm font-medium text-neutral-900 outline-none transition-colors duration-100 hover:border-neutral-400 focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:border-neutral-600 dark:focus:border-blue-500"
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
          {/* Language toggle */}
          <div className="hidden items-center rounded border border-neutral-300 bg-neutral-50 p-0.5 sm:flex dark:border-neutral-800 dark:bg-neutral-950">
            {SUPPORTED_LOCALES.map((item) => {
              const active = locale === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => setLocale(item.code)}
                  className={`rounded-xs px-2.5 py-1 text-xs font-semibold transition-colors duration-100 ${
                    active
                      ? "bg-white text-neutral-950 ring-1 ring-neutral-300 dark:bg-neutral-800 dark:text-neutral-50 dark:ring-neutral-700"
                      : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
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
                  className="h-9 gap-2 rounded border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800"
                />
              }
            >
              <User className="h-4 w-4 text-neutral-600 dark:text-neutral-400" strokeWidth={1.75} />
              <span className="max-w-[130px] truncate">{authSession.user.display_name}</span>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              sideOffset={6}
              className="w-64 rounded-md border-neutral-200 p-3.5 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
            >
              <div className="space-y-3">
                <div className="space-y-0.5 border-b border-neutral-200 pb-3 dark:border-neutral-800">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-50">
                      {authSession.user.display_name}
                    </span>
                    {authSession.user.is_dev_account && (
                      <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200">
                        {messages.account.devModeBadge}
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                    @{authSession.user.username}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                    {locale === "ja" ? "テーマ" : "Theme"}
                  </div>
                  <ThemeModeControl className="w-full" />
                </div>

                <div className="space-y-1.5 sm:hidden">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-neutral-500 dark:text-neutral-400">
                    <Globe className="h-3.5 w-3.5" strokeWidth={1.75} />
                    <span>{messages.account.languageLabel}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {SUPPORTED_LOCALES.map((item) => (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => setLocale(item.code)}
                        className={`rounded border px-2.5 py-1.5 text-xs font-semibold transition-colors duration-100 ${
                          locale === item.code
                            ? "border-[#0a4c95] bg-blue-50 text-[#0a4c95] dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-300"
                            : "border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1 border-t border-neutral-200 pt-2 dark:border-neutral-800">
                  <Link
                    href="/settings"
                    className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-neutral-800 transition-colors duration-100 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                  >
                    <Settings className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                    <span>{messages.nav.settings}</span>
                  </Link>

                  <button
                    type="button"
                    onClick={handleShowTutorial}
                    className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-neutral-800 transition-colors duration-100 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                  >
                    <BookOpen className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                    <span>{messages.nav.showTutorial}</span>
                  </button>

                  <button
                    type="button"
                    disabled={isLoggingOut}
                    onClick={() => void logout()}
                    className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-rose-700 transition-colors duration-100 hover:bg-rose-50 disabled:opacity-50 dark:text-rose-400 dark:hover:bg-rose-950/50"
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
            mobileNavOpen ? "absolute inset-y-0 left-0 z-30 flex w-[264px] shadow-md" : "hidden"
          } shrink-0 flex-col border-r border-neutral-200 bg-neutral-50 transition-[width] duration-150 md:static md:flex md:shadow-none dark:border-neutral-800 dark:bg-neutral-900 ${
            sidebarCollapsed ? "md:w-[64px]" : "md:w-[260px]"
          }`}
        >
          {!sidebarCollapsed && (
            <div className="px-4 pt-5 pb-2 text-[11px] font-bold tracking-widest text-neutral-500 uppercase dark:text-neutral-400">
              {messages.nav.workspaceLabel}
            </div>
          )}

          <nav
            aria-label="Workspace navigation"
            className={`flex flex-1 flex-col gap-1 ${
              sidebarCollapsed ? "px-2 py-3" : "px-3 py-1.5"
            }`}
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              if (item.disabled || !item.href) {
                return (
                  <div
                    key={item.id}
                    title={
                      sidebarCollapsed
                        ? `${item.label} (${locale === "ja" ? "未実装" : "Not implemented"})`
                        : undefined
                    }
                    aria-disabled="true"
                    className={`flex h-11 cursor-not-allowed items-center rounded text-[15px] font-medium text-neutral-400 dark:text-neutral-600 ${
                      sidebarCollapsed ? "justify-center px-0" : "justify-between px-3.5"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <Icon className="h-[18px] w-[18px] shrink-0 text-neutral-300 dark:text-neutral-600" strokeWidth={1.75} />
                      {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                    </span>
                    {!sidebarCollapsed && item.unimplemented && <UnimplementedBadge compact />}
                  </div>
                );
              }

              return (
                <Link
                  key={item.id}
                  href={item.href}
                  title={sidebarCollapsed ? item.label : undefined}
                  onClick={() => setMobileNavOpen(false)}
                  className={`relative flex h-11 items-center rounded text-[15px] transition-colors duration-100 ${
                    sidebarCollapsed ? "justify-center px-0" : "justify-between px-3.5"
                  } ${
                    item.isActive
                      ? "bg-white font-semibold text-neutral-950 ring-1 ring-neutral-200 dark:bg-neutral-800 dark:text-neutral-50 dark:ring-neutral-700"
                      : "font-medium text-neutral-600 hover:bg-neutral-200/60 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800/70 dark:hover:text-neutral-100"
                  }`}
                >
                  {item.isActive && (
                    <span
                      className="absolute inset-y-2 left-0 w-[3px] rounded-r bg-[#0a4c95] dark:bg-blue-500"
                      aria-hidden="true"
                    />
                  )}
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon
                      className={`h-[18px] w-[18px] shrink-0 ${
                        item.isActive
                          ? "text-[#0a4c95] dark:text-blue-400"
                          : "text-neutral-500 dark:text-neutral-400"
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
            <div className="border-t border-neutral-200 px-4 py-4 dark:border-neutral-800">
              <div className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {activeTeam.name}
              </div>
              <div className="mt-1 flex items-center gap-2 font-mono text-xs text-neutral-600 tabular-nums dark:text-neutral-400">
                <span className="font-semibold text-neutral-800 dark:text-neutral-200">{activeTeam.my_role}</span>
                <span className="text-neutral-300 dark:text-neutral-700">·</span>
                <span>{activeTeam.dataset_count} ds</span>
                <span className="text-neutral-300 dark:text-neutral-700">·</span>
                <span>{activeTeam.member_count} mem</span>
              </div>
            </div>
          )}

          <div className="hidden border-t border-neutral-200 p-2.5 md:block dark:border-neutral-800">
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title={sidebarCollapsed ? "Expand workspace sidebar" : "Collapse workspace sidebar"}
              className={`flex h-9 w-full items-center rounded text-[13px] font-medium text-neutral-600 transition-colors duration-100 hover:bg-neutral-200/70 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100 ${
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
            className="absolute inset-0 z-20 bg-neutral-950/25 md:hidden dark:bg-black/60"
          />
        )}

        <main className="min-w-0 flex-1 overflow-y-auto bg-white dark:bg-neutral-950">{children}</main>
      </div>
    </div>
  );
}
