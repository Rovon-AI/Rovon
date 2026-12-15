import type { LucideIcon } from "lucide-react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Link } from "react-router";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { useLocale } from "@/lib/i18n";
import type { TeamSummary } from "@/types/rovon";

export interface WorkspaceNavItem {
  id: string;
  href?: string;
  label: string;
  icon: LucideIcon;
  isActive: boolean;
  disabled?: boolean;
  unimplemented?: boolean;
}

interface WorkspaceSidebarProps {
  navItems: ReadonlyArray<WorkspaceNavItem>;
  activeTeam: TeamSummary | null;
  sidebarCollapsed: boolean;
  mobileNavOpen: boolean;
  onCloseMobileNav: () => void;
  onToggleCollapse: () => void;
}

export function WorkspaceSidebar({
  navItems,
  activeTeam,
  sidebarCollapsed,
  mobileNavOpen,
  onCloseMobileNav,
  onToggleCollapse,
}: WorkspaceSidebarProps) {
  const { messages } = useLocale();
  return (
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
                    ? `${item.label} (${messages.common.unimplemented})`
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
              to={item.href}
              title={sidebarCollapsed ? item.label : undefined}
              onClick={onCloseMobileNav}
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
          onClick={onToggleCollapse}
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
              <span>{messages.workspace.collapseSidebar}</span>
            </>
          )}
        </button>
      </div>
    </aside>
  );
}
