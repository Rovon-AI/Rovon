import { RotateCcw } from "lucide-react";
import { memo, useState } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import { EpisodeDeleteButton } from "@/components/studio/EpisodeDeleteButton";
import { EpisodeThumbnailPreview } from "@/components/studio/EpisodeThumbnailPreview";
import { Button } from "@/components/ui/button";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { EpisodeSummary, PresenceParticipant } from "@/types/rovon";

export interface EpisodeSelectModifiers {
  shiftKey?: boolean;
  ctrlKey?: boolean;
}

export interface EpisodeRowProps {
  episode: EpisodeSummary;
  primaryCameraKey?: string | null;
  cacheVersion?: number;
  isSelected: boolean;
  isFocused?: boolean;
  isCheckedForMerge: boolean;
  isMutating: boolean;
  canEdit: boolean;
  collaborators?: PresenceParticipant[];
  onSelectEpisode: (episodeId: string, modifiers?: EpisodeSelectModifiers) => void;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
}

function formatEpisodeNumber(index: number): string {
  return `#${String(index).padStart(2, "0")}`;
}

function EpisodeRowInner({
  episode,
  primaryCameraKey = null,
  cacheVersion = 0,
  isSelected,
  isFocused = false,
  isCheckedForMerge,
  isMutating,
  canEdit,
  collaborators,
  onSelectEpisode,
  onDeleteEpisode,
  onRestoreEpisode,
  onToggleMergeId,
}: EpisodeRowProps) {
  const { messages } = useLocale();
  const bulkActions = messages.studio.bulkActions;
  const [isHovered, setIsHovered] = useState(false);
  const c = messages.studio.collaboration;
  const visibleCollabs = collaborators ? collaborators.slice(0, 2) : [];
  const extraCollabs = collaborators ? Math.max(0, collaborators.length - visibleCollabs.length) : 0;
  const collabTooltip = collaborators
    ? collaborators
        .map((p) => {
          const stateText = p.mode === "editing" ? c.statusEditing : c.statusViewing;
          return `${p.display_name} (@${p.username}) - ${stateText}`;
        })
        .join("\n")
    : undefined;

  const rowStyle = isSelected
    ? "border-l-[#0a4c95] bg-[#0a4c95]/8 text-neutral-950 dark:border-l-blue-500 dark:bg-blue-950/50 dark:text-neutral-50"
    : isCheckedForMerge
      ? "border-l-transparent bg-[#0a4c95]/5 text-neutral-950 hover:bg-[#0a4c95]/8 dark:bg-blue-950/25 dark:text-neutral-50 dark:hover:bg-blue-950/40"
      : episode.is_deleted
        ? "border-l-transparent bg-neutral-50 text-neutral-400 opacity-65 hover:bg-neutral-100 dark:bg-neutral-900/60 dark:text-neutral-500 dark:hover:bg-neutral-800/60"
        : "border-l-transparent bg-white text-neutral-950 hover:bg-neutral-50 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800/70";
  const focusRingStyle = isFocused
    ? "ring-1 ring-inset ring-[#0a4c95]/55 dark:ring-blue-400/60"
    : "";

  return (
    <div
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`group relative flex h-[56px] select-none items-stretch border-b border-l-2 border-b-neutral-100 transition-colors duration-100 dark:border-b-neutral-800/80 ${rowStyle} ${focusRingStyle}`}
    >
      <div className="flex shrink-0 items-center pl-2">
        <EpisodeThumbnailPreview
          episodeId={episode.id}
          episodeIndex={episode.episode_index}
          episodeVersion={episode.version}
          primaryCameraKey={primaryCameraKey}
          cacheVersion={cacheVersion}
          isHovered={isHovered}
          isDeleted={episode.is_deleted}
          canEdit={canEdit}
          isCheckedForMerge={isCheckedForMerge}
          isMutating={isMutating}
          onToggleMergeId={onToggleMergeId}
        />
      </div>

      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onSelectEpisode(episode.id, {
            shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey || event.metaKey,
          });
        }}
        className="flex h-full min-w-0 flex-1 cursor-pointer select-none flex-col justify-center py-2 pl-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0a4c95] dark:focus-visible:ring-blue-500"
      >
        <span className="flex items-center justify-between gap-1.5">
          <span className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-hidden">
            <span
              className={`shrink-0 text-xs font-semibold tabular-nums ${
                episode.is_deleted ? "line-through" : ""
              }`}
            >
              {formatEpisodeNumber(episode.episode_index)}
            </span>
            {episode.is_merged && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400" aria-hidden="true" />
                Merged ×{episode.clip_count}
              </span>
            )}
            {episode.is_trimmed && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[#0a4c95] dark:text-blue-400">
                <span className="h-1.5 w-1.5 rounded-full bg-[#0a4c95] dark:bg-blue-400" aria-hidden="true" />
                Trimmed
              </span>
            )}
            {episode.is_deleted && (
              <span className="shrink-0 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                Deleted
              </span>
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
                      participant.mode === "editing"
                        ? "ring-[#0a4c95] dark:ring-blue-400"
                        : "ring-neutral-300 dark:ring-neutral-600"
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
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-neutral-200 bg-neutral-100 px-0.5 font-mono text-[9px] font-semibold text-neutral-700 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                    +{extraCollabs}
                  </span>
                )}
              </span>
            )}
            <span
              className={`shrink-0 text-xs tabular-nums ${
                isSelected
                  ? "text-[#0a4c95] dark:text-blue-300"
                  : "text-neutral-500 dark:text-neutral-400"
              }`}
            >
              {episode.duration_s.toFixed(1)}s
            </span>
          </span>
        </span>
        <span
          className={`mt-1 block truncate font-sans text-[13px] ${
            episode.is_deleted
              ? "text-neutral-400 line-through dark:text-neutral-500"
              : isSelected
                ? "text-[#0a4c95] dark:text-blue-300"
                : "text-neutral-600 dark:text-neutral-400"
          }`}
        >
          {episode.task_summary}
        </span>
      </button>
      <div className="flex h-full w-9 shrink-0 items-center justify-center">
        {canEdit && (
          <span className="invisible opacity-0 transition-opacity duration-150 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100">
            {episode.is_deleted ? (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={isMutating}
                onClick={() => onRestoreEpisode(episode.id)}
                title={bulkActions.restoreEpisodeTooltip}
                aria-label={formatMessage(bulkActions.restoreEpisodeAria, {
                  index: episode.episode_index,
                })}
                className="inline-flex items-center justify-center rounded text-slate-600 hover:bg-[#0a4c95]/10 hover:text-[#0a4c95] focus-visible:text-[#0a4c95] dark:text-neutral-400 dark:hover:bg-blue-950/60 dark:hover:text-blue-400"
              >
                <RotateCcw className="h-4 w-4" />
              </Button>
            ) : (
              <EpisodeDeleteButton
                episodeIndex={episode.episode_index}
                disabled={isMutating}
                compact
                onDelete={() => onDeleteEpisode(episode.id)}
              />
            )}
          </span>
        )}
      </div>
    </div>
  );
}

export const EpisodeRow = memo(EpisodeRowInner);
EpisodeRow.displayName = "EpisodeRow";
