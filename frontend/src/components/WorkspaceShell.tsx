"use client";

import {
  ChevronDown,
  Cpu,
  Database,
  Globe,
  Loader2,
  LogOut,
  Menu,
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

  useEffect(() => {
    if (authStatus === "unauthenticated") {
      router.replace(`/login?next=${encodeURIComponent(pathname)}`);
    }
  }, [authStatus, pathname, router]);

  // Keep selected team in sync when navigating directly to /teams/[teamId]
  useEffect(() => {
    const match = /^\/teams\/([^/]+)/.exec(pathname);
    if (match && match[1] && teams.some((t) => t.id === match[1]) && match[1] !== selectedTeamId) {
      selectTeam(match[1]);
    }
  }, [pathname, selectTeam, selectedTeamId, teams]);

  if (authStatus !== "authenticated" || !authSession) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-zinc-400" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  const teamHref = selectedTeamId ? `/teams/${selectedTeamId}` : "/teams";
  const canEdit = activeTeam ? activeTeam.my_permissions.can_edit : true;

  const navItems = [
    {
      href: "/home",
      label: messages.nav.datasets,
      icon: Database,
      isActive: pathname === "/home" || pathname.startsWith("/datasets/"),
    },
    {
      href: teamHref,
      label: messages.nav.team,
      icon: Users,
      isActive: pathname === "/teams" || pathname.startsWith("/teams/"),
    },
    {
      href: "/ingest",
      label: messages.nav.ingest,
      icon: Cpu,
      isActive: pathname === "/ingest" || pathname.startsWith("/ingest/"),
      badge: "Preview",
    },
    {
      href: "/settings",
      label: messages.nav.settings,
      icon: Settings,
      isActive: pathname === "/settings" || pathname.startsWith("/settings/"),
    },
  ];

  const handleTeamChange = (nextTeamId: string) => {
    selectTeam(nextTeamId);
    if (pathname.startsWith("/teams/")) {
      router.push(`/teams/${nextTeamId}`);
    }
  };

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-zinc-50 text-zinc-900">
      {/* Compact top workspace bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen((prev) => !prev)}
            aria-label="Toggle navigation"
            className="h-7 w-7 text-zinc-600 hover:bg-zinc-100 md:hidden"
          >
            {mobileNavOpen ? (
              <X className="h-4 w-4" strokeWidth={1.75} />
            ) : (
              <Menu className="h-4 w-4" strokeWidth={1.75} />
            )}
          </Button>

          <Link
            href="/home"
            className="flex items-center gap-2 rounded-md px-1.5 py-1 text-sm font-semibold tracking-tight text-zinc-900 transition-colors duration-100 hover:bg-zinc-100"
          >
            <span className="inline-block h-2 w-2 rounded-xs bg-blue-600" aria-hidden="true" />
            <span>TickLab</span>
          </Link>

          <span className="text-zinc-300">/</span>

          <div className="relative flex items-center">
            <select
              aria-label="Team selector"
              value={selectedTeamId}
              onChange={(event) => handleTeamChange(event.target.value)}
              className="h-7 max-w-[200px] cursor-pointer appearance-none rounded-md border border-zinc-200 bg-zinc-50 pr-7 pl-2.5 text-xs font-medium text-zinc-800 outline-none transition-colors duration-100 hover:bg-zinc-100 focus:border-blue-600 focus:bg-white"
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
              className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-zinc-400"
              strokeWidth={1.75}
            />
          </div>

          {!canEdit && (
            <Badge
              variant="outline"
              className="hidden h-5 rounded-md border-amber-200 bg-amber-50 px-1.5 text-[11px] font-medium text-amber-800 sm:inline-flex"
            >
              {messages.team.readOnlyBadge}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Language toggle */}
          <div className="hidden items-center rounded-md border border-zinc-200 bg-zinc-50 p-0.5 sm:flex">
            {SUPPORTED_LOCALES.map((item) => {
              const active = locale === item.code;
              return (
                <button
                  key={item.code}
                  type="button"
                  onClick={() => setLocale(item.code)}
                  className={`rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors duration-100 ${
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
                  className="h-7 gap-1.5 rounded-md border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
                />
              }
            >
              <User className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
              <span className="max-w-[110px] truncate">{authSession.user.display_name}</span>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              sideOffset={6}
              className="w-60 rounded-lg border-zinc-200 p-3 shadow-md"
            >
              <div className="space-y-3">
                <div className="space-y-0.5 border-b border-zinc-100 pb-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-zinc-900">
                      {authSession.user.display_name}
                    </span>
                    {authSession.user.is_dev_account && (
                      <Badge
                        variant="outline"
                        className="rounded-md border-amber-200 bg-amber-50 px-1.5 py-0 text-[10px] text-amber-800"
                      >
                        {messages.account.devModeBadge}
                      </Badge>
                    )}
                  </div>
                  <div className="font-mono text-[11px] text-zinc-500">
                    @{authSession.user.username}
                  </div>
                </div>

                <div className="space-y-1 sm:hidden">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-500">
                    <Globe className="h-3 w-3" strokeWidth={1.75} />
                    <span>{messages.account.languageLabel}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {SUPPORTED_LOCALES.map((item) => (
                      <button
                        key={item.code}
                        type="button"
                        onClick={() => setLocale(item.code)}
                        className={`rounded-md border px-2 py-1 text-xs font-medium transition-colors duration-100 ${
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
                  <Link
                    href="/settings"
                    className="flex h-7 items-center gap-2 rounded-md px-2 text-xs text-zinc-700 transition-colors duration-100 hover:bg-zinc-100"
                  >
                    <Settings className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
                    <span>{messages.nav.settings}</span>
                  </Link>
                  <button
                    type="button"
                    disabled={isLoggingOut}
                    onClick={() => void logout()}
                    className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-xs text-rose-700 transition-colors duration-100 hover:bg-rose-50 disabled:opacity-50"
                  >
                    <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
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

      {/* Main body: Left sidebar nav + page viewport */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <aside
          className={`${
            mobileNavOpen ? "absolute inset-y-0 left-0 z-30 flex shadow-md" : "hidden"
          } w-[220px] shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 md:static md:flex md:shadow-none`}
        >
          <div className="px-3 pt-3 pb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            {messages.nav.workspaceLabel}
          </div>

          <nav aria-label="Workspace navigation" className="flex flex-1 flex-col gap-0.5 px-2 py-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileNavOpen(false)}
                  className={`relative flex h-8 items-center justify-between rounded-md px-2.5 text-[13px] font-medium transition-colors duration-100 ${
                    item.isActive
                      ? "bg-white text-zinc-900 ring-1 ring-zinc-200"
                      : "text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
                  }`}
                >
                  {item.isActive && (
                    <span
                      className="absolute inset-y-1.5 left-0 w-0.5 rounded-r bg-blue-600"
                      aria-hidden="true"
                    />
                  )}
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        item.isActive ? "text-blue-600" : "text-zinc-400"
                      }`}
                      strokeWidth={1.75}
                    />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge && (
                    <span className="rounded-sm border border-zinc-200 bg-zinc-100 px-1.5 py-0 text-[10px] font-medium text-zinc-500">
                      {item.badge}
                    </span>
                  )}
                </Link>
              );
            })}
          </nav>

          {activeTeam && (
            <div className="border-t border-zinc-200 px-3 py-2.5">
              <div className="truncate text-xs font-medium text-zinc-800">{activeTeam.name}</div>
              <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-zinc-500 tabular-nums">
                <span>{activeTeam.my_role}</span>
                <span>·</span>
                <span>{activeTeam.dataset_count} ds</span>
                <span>·</span>
                <span>{activeTeam.member_count} mem</span>
              </div>
            </div>
          )}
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
