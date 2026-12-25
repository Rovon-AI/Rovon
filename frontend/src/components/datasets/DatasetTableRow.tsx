import { Camera, ExternalLink, RotateCcw, Trash2 } from "lucide-react";
import { HfRepoLinkBadge } from "@/components/datasets/HfRepoLinkBadge";
import { UserAvatar } from "@/components/UserAvatar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { filterVisibleParticipants } from "@/lib/collaboration";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { DatasetSummary, PresenceParticipant } from "@/types/rovon";

function formatShortTimestamp(iso: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

interface DatasetTableRowProps {
  dataset: DatasetSummary;
  presence: PresenceParticipant[];
  showPresenceViewers: boolean;
  canDelete: boolean;
  isDeleting: boolean;
  onOpenStudio: (datasetId: string, teamId?: string) => void;
  onReset?: (dataset: DatasetSummary) => void;
  onDelete: (datasetId: string) => void;
}

export function DatasetTableRow({
  dataset: ds,
  presence,
  showPresenceViewers,
  canDelete,
  isDeleting,
  onOpenStudio,
  onReset,
  onDelete,
}: DatasetTableRowProps) {
  const { messages } = useLocale();
  const h = messages.home;
  const displayName = ds.name || ds.id;

  const activeUsers = filterVisibleParticipants(presence, showPresenceViewers);
  const visibleUsers = activeUsers.slice(0, 3);
  const extraUsers = activeUsers.length - visibleUsers.length;
  const presenceTooltip = activeUsers
    .map((p) =>
      p.episode_index !== null
        ? `${p.display_name} (@${p.username}) · #${String(p.episode_index).padStart(2, "0")}`
        : `${p.display_name} (@${p.username})`,
    )
    .join("\n");

  return (
    <tr
      onClick={() => onOpenStudio(ds.id, ds.team_id)}
      className="group cursor-pointer transition-colors duration-100 hover:bg-neutral-50 dark:hover:bg-neutral-900/80"
    >
      <td className="px-6 py-3 sm:px-8">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-100 dark:group-hover:text-blue-400">
            {displayName}
          </span>
          <span className="text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
            {ds.codebase_version}
          </span>
          {ds.hf_repo_id && (
            <HfRepoLinkBadge repoId={ds.hf_repo_id} revision={ds.hf_revision} />
          )}
        </div>
      </td>
      <td className="px-4 py-3.5 text-[13px] text-neutral-700 dark:text-neutral-300">
        {ds.robot_type || "—"}
      </td>
      <td className="px-4 py-3.5 text-right text-sm font-semibold text-neutral-950 tabular-nums dark:text-neutral-100">
        <span>{ds.active_episodes.toLocaleString()}</span>
        {ds.deleted_episodes > 0 && (
          <span className="ml-1.5 text-xs font-normal text-neutral-500 dark:text-neutral-400">
            ({formatMessage(h.deletedTag, { count: ds.deleted_episodes })})
          </span>
        )}
      </td>
      <td className="px-4 py-3.5 text-right text-[13px] text-neutral-800 tabular-nums dark:text-neutral-300">
        {ds.total_frames.toLocaleString()}
      </td>
      <td className="px-4 py-3.5 text-right text-[13px] text-neutral-800 tabular-nums dark:text-neutral-300">
        {ds.fps}
      </td>
      <td className="hidden px-4 py-3.5 lg:table-cell">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-neutral-600 dark:text-neutral-400">
          {ds.cameras.length === 0 ? (
            <span className="text-neutral-400 dark:text-neutral-500">—</span>
          ) : (
            ds.cameras.slice(0, 3).map((cam) => (
              <span
                key={cam.key}
                className="inline-flex items-center gap-1"
              >
                <Camera className="h-3 w-3 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
                <span>{cam.label}</span>
              </span>
            ))
          )}
          {ds.cameras.length > 3 && (
            <span className="text-neutral-500 tabular-nums dark:text-neutral-400">
              +{ds.cameras.length - 3}
            </span>
          )}
        </div>
      </td>
      <td className="hidden px-4 py-3.5 text-[13px] text-neutral-600 tabular-nums xl:table-cell dark:text-neutral-400">
        {formatShortTimestamp(ds.updated_at)}
      </td>
      <td className="hidden px-4 py-3.5 md:table-cell">
        {activeUsers.length === 0 ? (
          <span className="font-mono text-xs text-neutral-400 dark:text-neutral-600">—</span>
        ) : (
          <div title={presenceTooltip} className="flex items-center -space-x-1.5">
            {visibleUsers.map((participant) => (
              <span
                key={participant.actor_id}
                className={`inline-flex rounded-full ring-2 ${
                  participant.mode === "editing"
                    ? "ring-blue-600 dark:ring-blue-400"
                    : "ring-white dark:ring-neutral-950"
                }`}
              >
                <UserAvatar
                  displayName={participant.display_name}
                  username={participant.username}
                  avatarUrl={participant.avatar_url}
                  size="xs"
                  className="h-5 w-5 text-[10px]"
                />
              </span>
            ))}
            {extraUsers > 0 && (
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-neutral-200 bg-neutral-100 px-1 font-mono text-[10px] font-semibold text-neutral-700 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                +{extraUsers}
              </span>
            )}
          </div>
        )}
      </td>
      <td
        className="px-6 py-3.5 text-right sm:px-8"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="inline-flex items-center justify-end gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenStudio(ds.id, ds.team_id)}
            className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:border-neutral-400 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:border-neutral-600 dark:hover:bg-neutral-800"
          >
            <span>{h.openStudio}</span>
            <ExternalLink className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
          </Button>

          {canDelete && onReset && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isDeleting}
              title={messages.studio.reset.datasetTrigger}
              aria-label={messages.studio.reset.datasetTrigger}
              onClick={() => onReset(ds)}
              className="h-7 w-7 rounded-md text-neutral-400 hover:bg-amber-50 hover:text-amber-700 dark:text-neutral-500 dark:hover:bg-amber-950/60 dark:hover:text-amber-300"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Button>
          )}

          {canDelete && (
            <AlertDialog>
              <AlertDialogTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    disabled={isDeleting}
                    aria-label={messages.team.deleteDatasetButton}
                    className="h-7 w-7 rounded-md text-neutral-400 hover:bg-rose-50 hover:text-rose-600 dark:text-neutral-500 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                  />
                }
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{messages.team.deleteDatasetConfirmTitle}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {formatMessage(messages.team.deleteDatasetConfirmBody, { id: displayName })}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{messages.team.cancel}</AlertDialogCancel>
                  <AlertDialogAction
                    onClick={() => onDelete(ds.id)}
                    className="bg-rose-600 text-white hover:bg-rose-700"
                  >
                    {messages.team.deleteDatasetButton}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </td>
    </tr>
  );
}
