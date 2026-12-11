"use client";

import {
  ArrowLeft,
  HardDrive,
  KeyRound,
  Loader2,
  MonitorSmartphone,
  Palette,
  PlayCircle,
  Shield,
  User,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import {
  SettingsSessionsSection,
  SettingsStorageSection,
} from "@/components/settings/SettingsAccessSections";
import { SettingsAccountSection } from "@/components/settings/SettingsAccountSection";
import { SettingsAppearanceSection } from "@/components/settings/SettingsAppearanceSection";
import { SettingsPlaybackSection } from "@/components/settings/SettingsPlaybackSection";
import { SettingsProfileSection } from "@/components/settings/SettingsProfileSection";
import { SettingsTokensSection } from "@/components/settings/SettingsTokensSection";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";

type SettingsSectionId =
  | "profile"
  | "account"
  | "appearance"
  | "playback"
  | "sessions"
  | "storage"
  | "tokens";

const VALID_SECTIONS = new Set<SettingsSectionId>([
  "profile",
  "account",
  "appearance",
  "playback",
  "sessions",
  "storage",
  "tokens",
]);

function parseSectionParam(raw: string | null | undefined): SettingsSectionId {
  if (raw && VALID_SECTIONS.has(raw as SettingsSectionId)) {
    return raw as SettingsSectionId;
  }
  return "profile";
}

function SettingsPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { locale, setLocale, messages } = useLocale();
  const { authStatus, authSession, teams, logout, isLoggingOut } = useAppSession();
  const isJa = locale === "ja";

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(() =>
    parseSectionParam(searchParams?.get("section")),
  );

  useEffect(() => {
    const param = searchParams?.get("section");
    if (param && VALID_SECTIONS.has(param as SettingsSectionId)) {
      setActiveSection(param as SettingsSectionId);
    }
  }, [searchParams]);

  useEffect(() => {
    if (authStatus === "unauthenticated") {
      router.replace("/login?next=%2Fsettings");
    }
  }, [authStatus, router]);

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

  const handleSelectSection = (section: SettingsSectionId) => {
    setActiveSection(section);
    router.replace(`/settings?section=${section}`, { scroll: false });
  };

  const initials = (authSession.user.display_name || authSession.user.username)
    .slice(0, 2)
    .toUpperCase();

  const generalItems: ReadonlyArray<{
    id: SettingsSectionId;
    label: string;
    icon: typeof User;
    unimplemented?: boolean;
  }> = [
    { id: "profile", label: isJa ? "プロフィール" : "Profile", icon: User, unimplemented: true },
    { id: "account", label: isJa ? "アカウント" : "Account", icon: Shield, unimplemented: true },
    { id: "appearance", label: isJa ? "外観・レイアウト" : "Appearance", icon: Palette },
    {
      id: "playback",
      label: isJa ? "再生・エディタ" : "Playback & Editor",
      icon: PlayCircle,
    },
  ];

  const accessItems: ReadonlyArray<{
    id: SettingsSectionId;
    label: string;
    icon: typeof User;
    unimplemented?: boolean;
  }> = [
    { id: "sessions", label: isJa ? "セッション" : "Sessions", icon: MonitorSmartphone },
    {
      id: "storage",
      label: isJa ? "ストレージとキャッシュ" : "Storage & Cache",
      icon: HardDrive,
      unimplemented: true,
    },
  ];

  const developerItems: ReadonlyArray<{
    id: SettingsSectionId;
    label: string;
    icon: typeof User;
    unimplemented?: boolean;
  }> = [
    {
      id: "tokens",
      label: isJa ? "個人用アクセストークン" : "Personal access tokens",
      icon: KeyRound,
      unimplemented: true,
    },
  ];

  const renderNavItem = (item: {
    id: SettingsSectionId;
    label: string;
    icon: typeof User;
    unimplemented?: boolean;
  }) => {
    const Icon = item.icon;
    const isActive = activeSection === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => handleSelectSection(item.id)}
        className={`relative flex h-9 w-full items-center justify-between gap-2 rounded px-3 text-left text-sm transition-colors duration-100 ${
          isActive
            ? "bg-neutral-100 font-semibold text-neutral-950 dark:bg-neutral-800 dark:text-neutral-50"
            : "font-medium text-neutral-600 hover:bg-neutral-100/70 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800/70 dark:hover:text-neutral-100"
        }`}
      >
        {isActive && (
          <span
            className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-[#0a4c95] dark:bg-blue-500"
            aria-hidden="true"
          />
        )}
        <span className="flex min-w-0 items-center gap-2.5">
          <Icon
            className={`h-4 w-4 shrink-0 ${
              isActive
                ? "text-[#0a4c95] dark:text-blue-400"
                : "text-neutral-500 dark:text-neutral-400"
            }`}
            strokeWidth={1.75}
          />
          <span className="truncate">{item.label}</span>
        </span>
        {item.unimplemented && <UnimplementedBadge compact />}
      </button>
    );
  };

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-white text-neutral-950 dark:bg-neutral-950 dark:text-neutral-50">
      {/* Top thin settings bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 bg-white px-5 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex items-center gap-3">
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
          <span className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {isJa ? "個人設定" : "Settings"}
          </span>
        </div>

        <div className="flex items-center gap-2.5">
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

          <Link href="/home">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <ArrowLeft className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{isJa ? "ワークスペースに戻る" : "Back to workspace"}</span>
            </Button>
          </Link>
        </div>
      </header>

      {/* Scrollable two-column GitHub-style Settings container */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-6xl px-5 py-6 sm:px-8 sm:py-8">
          {/* Identity header */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 pb-5 dark:border-neutral-800">
            <div className="flex items-center gap-3.5">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded border border-neutral-300 bg-neutral-100 font-mono text-base font-bold text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100">
                {initials}
              </div>
              <div>
                <div className="flex flex-wrap items-baseline gap-2">
                  <h1 className="text-2xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
                    {authSession.user.display_name}
                  </h1>
                  <span className="font-mono text-sm text-neutral-500 dark:text-neutral-400">
                    @{authSession.user.username}
                  </span>
                </div>
                <p className="text-sm text-neutral-600 dark:text-neutral-400">
                  {isJa
                    ? "個人アカウントとアプリケーション全体の設定（チーム固有の設定は各チームのページから変更します）"
                    : "Personal settings (team-specific settings live under each team's page)"}
                </p>
              </div>
            </div>
          </div>

          {/* Left category nav + Right form pane */}
          <div className="mt-6 flex flex-col gap-8 md:flex-row">
            <aside className="w-full shrink-0 md:w-64">
              <nav aria-label="Settings categories" className="space-y-4">
                <div className="space-y-0.5">{generalItems.map(renderNavItem)}</div>

                <div className="border-t border-neutral-200 pt-4 dark:border-neutral-800">
                  <div className="mb-1.5 px-3 text-[11px] font-bold tracking-wider text-neutral-500 uppercase dark:text-neutral-400">
                    Access
                  </div>
                  <div className="space-y-0.5">{accessItems.map(renderNavItem)}</div>
                </div>

                <div className="border-t border-neutral-200 pt-4 dark:border-neutral-800">
                  <div className="mb-1.5 px-3 text-[11px] font-bold tracking-wider text-neutral-500 uppercase dark:text-neutral-400">
                    Developer settings
                  </div>
                  <div className="space-y-0.5">{developerItems.map(renderNavItem)}</div>
                </div>
              </nav>
            </aside>

            <main className="min-w-0 flex-1 pb-12">
              {activeSection === "profile" && (
                <SettingsProfileSection authSession={authSession} />
              )}
              {activeSection === "account" && (
                <SettingsAccountSection authSession={authSession} teams={teams} />
              )}
              {activeSection === "appearance" && <SettingsAppearanceSection />}
              {activeSection === "playback" && <SettingsPlaybackSection />}
              {activeSection === "sessions" && (
                <SettingsSessionsSection
                  authSession={authSession}
                  isLoggingOut={isLoggingOut}
                  onLogout={logout}
                />
              )}
              {activeSection === "storage" && <SettingsStorageSection />}
              {activeSection === "tokens" && <SettingsTokensSection />}
            </main>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-dvh w-screen items-center justify-center bg-white text-neutral-500 dark:bg-neutral-950 dark:text-neutral-400">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
        </div>
      }
    >
      <SettingsPageContent />
    </Suspense>
  );
}
