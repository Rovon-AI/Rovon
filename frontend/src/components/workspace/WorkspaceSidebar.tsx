import type { LucideIcon } from "lucide-react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Link } from "react-router";
import { useLocale } from "@/lib/i18n";
import type { TeamSummary } from "@/types/rovon";

export interface WorkspaceNavItem {
  id: string;
  href?: string;
  label: string;
  icon: LucideIcon;
  isActive: boolean;
  disabled?: boolean;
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
        mobileNavOpen ? "absolute inset-y-0 left-0 z-30 flex w-60" : "hidden"
      } shrink-0 flex-col border-r border-neutral-200 bg-neutral-50 transition-[width] duration-150 md:static md:flex dark:border-neutral-800 dark:bg-neutral-900 ${
        sidebarCollapsed ? "md:w-14" : "md:w-56"
      }`}
    >
      <nav
        aria-label="Workspace navigation"
        className={`flex flex-1 flex-col gap-1 ${
          sidebarCollapsed ? "px-2 py-2.5" : "px-2.5 py-2.5"
        }`}
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          if (item.disabled || !item.href) {
            return (
              <div
                key={item.id}
                title={sidebarCollapsed ? item.label : undefined}
                aria-disabled="true"
                className={`flex h-9 cursor-not-allowed items-center rounded text-sm font-medium text-neutral-400 dark:text-neutral-600 ${
                  sidebarCollapsed ? "justify-center px-0" : "justify-between px-3"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0 text-neutral-300 dark:text-neutral-600" strokeWidth={1.75} />
                  {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                </span>
              </div>
            );
          }

          return (
            <Link
              key={item.id}
              to={item.href}
              title={sidebarCollapsed ? item.label : undefined}
              onClick={onCloseMobileNav}
              className={`relative flex h-9 items-center rounded text-sm transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/35 dark:focus-visible:ring-blue-500/40 ${
                sidebarCollapsed ? "justify-center px-0" : "justify-between px-3"
              } ${
                item.isActive
                  ? "bg-white font-semibold text-neutral-950 ring-1 ring-neutral-200 dark:bg-neutral-800 dark:text-neutral-50 dark:ring-neutral-700"
                  : "font-medium text-neutral-600 hover:bg-neutral-200/60 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800/70 dark:hover:text-neutral-100"
              }`}
            >
              {item.isActive && (
                <span
                  className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-[#0a4c95] dark:bg-blue-500"
                  aria-hidden="true"
                />
              )}
              <span className="flex min-w-0 items-center gap-2.5">
                <Icon
                  className={`h-4 w-4 shrink-0 ${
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
        <div className="border-t border-neutral-200 px-3.5 py-3 dark:border-neutral-800">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-100">
              {activeTeam.name}
            </span>
            <span className="shrink-0 text-xs font-medium capitalize text-neutral-500 dark:text-neutral-400">
              {activeTeam.my_role}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-3 text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
            <span>{activeTeam.dataset_count} datasets</span>
            <span>{activeTeam.member_count} members</span>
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
