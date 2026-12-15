import { memo } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { EpisodeDeleteButton } from "@/components/studio/EpisodeDeleteButton";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { EpisodeSummary, PresenceParticipant } from "@/types/rovon";

export interface EpisodeRowProps {
  episode: EpisodeSummary;
  isSelected: boolean;
  isCheckedForMerge: boolean;
  isMutating: boolean;
  canEdit: boolean;
  confirmBeforeDelete: boolean;
  collaborators?: PresenceParticipant[];
  episodeAutoLock: boolean;
  onSelectEpisode: (episodeId: string) => void;
  onDeleteEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
}

function formatEpisodeNumber(index: number): string {
  return `#${String(index).padStart(2, "0")}`;
}

function EpisodeRowInner({
  episode,
  isSelected,
  isCheckedForMerge,
  isMutating,
  canEdit,
  confirmBeforeDelete,
  collaborators,
  episodeAutoLock,
  onSelectEpisode,
  onDeleteEpisode,
  onToggleMergeId,
}: EpisodeRowProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const lockHolder = episodeAutoLock
    ? collaborators?.find((participant) => participant.has_lock) ?? null
    : null;
  const mergeDisabled = isMutating || lockHolder !== null;
  const visibleCollabs = collaborators ? collaborators.slice(0, 2) : [];
  const extraCollabs = collaborators ? Math.max(0, collaborators.length - visibleCollabs.length) : 0;
  const collabTooltip = collaborators
    ? collaborators
        .map((p) => {
          const stateText = p.has_lock
            ? c.statusLocked
            : p.mode === "editing"
              ? c.statusEditing
              : c.statusViewing;
          return `${p.display_name} (@${p.username}) - ${stateText}`;
        })
        .join("\n")
    : undefined;

  const rowStyle = isSelected
    ? "border-l-blue-600 bg-blue-50/70 text-zinc-900 dark:border-l-blue-500 dark:bg-blue-950/50 dark:text-neutral-50"
    : episode.is_deleted
      ? "border-l-transparent bg-zinc-50 text-zinc-400 opacity-65 hover:bg-zinc-100 dark:bg-neutral-900/60 dark:text-neutral-500 dark:hover:bg-neutral-800/60"
      : "border-l-transparent bg-white text-zinc-900 hover:bg-zinc-50 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800/70";

  return (
    <div
      className={`group relative flex h-[56px] select-none items-stretch border-b border-l-2 border-b-zinc-100 transition-colors duration-100 dark:border-b-neutral-800/80 ${rowStyle}`}
    >
      {canEdit && (
        <div
          onClick={(event) => event.stopPropagation()}
          className="flex shrink-0 items-center pl-1.5"
        >
          <label
            title={
              lockHolder
                ? formatMessage(c.mergeLockedTooltip, {
                    name: lockHolder.display_name,
                    username: lockHolder.username,
                  })
                : "Select for merge"
            }
            className="flex cursor-pointer select-none items-center justify-center rounded p-1.5 hover:bg-zinc-200/50 dark:hover:bg-neutral-700/50"
          >
            <Checkbox
              checked={isCheckedForMerge}
              disabled={mergeDisabled}
              aria-label={`Select episode ${episode.episode_index} for merge`}
              onCheckedChange={() => onToggleMergeId(episode.id)}
              className="border-slate-400/80 group-hover:border-slate-500 dark:border-neutral-500 dark:group-hover:border-neutral-400"
            />
          </label>
        </div>
      )}

      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onSelectEpisode(episode.id);
        }}
        className={`flex h-full min-w-0 flex-1 cursor-pointer select-none flex-col justify-center py-2 ${
          canEdit ? "pl-1" : "pl-3"
        } text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500`}
      >
        <span className="flex items-center justify-between gap-1.5">
          <span className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden">
            <span
              className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                episode.is_deleted ? "line-through" : ""
              }`}
            >
              {formatEpisodeNumber(episode.episode_index)}
            </span>
            {episode.is_merged && (
              <Badge
                variant="outline"
                className="shrink-0 border-amber-200 bg-amber-50 px-1 py-0 text-[10px] text-amber-700 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-300"
              >
                Merged ×{episode.clip_count}
              </Badge>
            )}
            {episode.is_trimmed && (
              <Badge
                variant="outline"
                className="shrink-0 border-blue-200 bg-blue-50 px-1 py-0 text-[10px] text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300"
              >
                Trimmed
              </Badge>
            )}
            {episode.is_deleted && (
              <Badge
                variant="outline"
                className="shrink-0 border-slate-300 bg-white px-1 py-0 text-[10px] text-slate-500 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-400"
              >
                Deleted
              </Badge>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {visibleCollabs.length > 0 && (
              <span
                title={collabTooltip}
                className="flex shrink-0 items-center -space-x-1"
              >
                {visibleCollabs.map((participant) => (
                  <span
                    key={participant.actor_id}
                    className={`inline-flex rounded-full ring-1 ${
                      participant.has_lock
                        ? "ring-amber-500 dark:ring-amber-400"
                        : participant.mode === "editing"
                          ? "ring-blue-600 dark:ring-blue-400"
                          : "ring-zinc-300 dark:ring-neutral-600"
                    }`}
                  >
                    <UserAvatar
                      displayName={participant.display_name}
                      username={participant.username}
                      avatarUrl={participant.avatar_url}
                      size="xs"
                      className="h-4 w-4 text-[9px]"
                    />
                  </span>
                ))}
                {extraCollabs > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-zinc-200 bg-zinc-100 px-0.5 font-mono text-[9px] font-semibold text-zinc-700 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                    +{extraCollabs}
                  </span>
                )}
              </span>
            )}
            <span
              className={`shrink-0 font-mono text-xs tabular-nums ${
                isSelected
                  ? "text-blue-700 dark:text-blue-300"
                  : "text-slate-400 dark:text-neutral-500"
              }`}
            >
              {episode.duration_s.toFixed(1)}s
            </span>
          </span>
        </span>
        <span
          className={`mt-1 block truncate font-sans text-xs ${
            episode.is_deleted
              ? "text-slate-400 line-through dark:text-neutral-500"
              : isSelected
                ? "text-blue-700 dark:text-blue-300"
                : "text-slate-600 dark:text-neutral-400"
          }`}
        >
          {episode.task_summary}
        </span>
      </button>
      <div className="flex h-full w-8 shrink-0 items-center justify-center">
        {canEdit && !episode.is_deleted && !lockHolder && (
          <span className="invisible opacity-0 transition-opacity duration-150 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100">
            <EpisodeDeleteButton
              episodeIndex={episode.episode_index}
              confirmBeforeDelete={confirmBeforeDelete}
              disabled={isMutating}
              compact
              onDelete={() => onDeleteEpisode(episode.id)}
            />
          </span>
        )}
      </div>
    </div>
  );
}

export const EpisodeRow = memo(EpisodeRowInner);
EpisodeRow.displayName = "EpisodeRow";
