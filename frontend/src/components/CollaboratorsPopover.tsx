import { Ellipsis, Lock, Users } from "lucide-react";
import { memo } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import { Badge } from "@/components/ui/badge";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { sortParticipants } from "@/lib/collaboration";
import { useLocale } from "@/lib/i18n";
import type { PresenceParticipant } from "@/types/rovon";

interface CollaboratorsPopoverProps {
  participants: PresenceParticipant[];
  selfUserId: string;
  selfScopedActorId: string | null;
  episodeAutoLock: boolean;
  showViewers: boolean;
  onToggleShowViewers: (checked: boolean) => void;
  onSelectEpisode: (episodeId: string) => void;
}

function CollaboratorsPopoverInner({
  participants,
  selfUserId,
  selfScopedActorId,
  episodeAutoLock,
  showViewers,
  onToggleShowViewers,
  onSelectEpisode,
}: CollaboratorsPopoverProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;

  const otherParticipants = participants.filter(
    (participant) => !selfScopedActorId || participant.actor_id !== selfScopedActorId,
  );
  const displayRoster = participants.length > 0 ? participants : [];
  const uniqueRemoteParticipants = new Map<string, PresenceParticipant>();
  for (const participant of sortParticipants(
    otherParticipants.filter((entry) => entry.user_id !== selfUserId),
  )) {
    if (!uniqueRemoteParticipants.has(participant.user_id)) {
      uniqueRemoteParticipants.set(participant.user_id, participant);
    }
  }
  const avatarParticipants = [...uniqueRemoteParticipants.values()];
  const avatarStack = avatarParticipants.slice(0, 3);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={c.popoverTitle}
            title={c.popoverTitle}
            className="flex h-8 shrink-0 items-center justify-center rounded-full p-0 outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95] dark:focus-visible:ring-blue-500"
          />
        }
      >
        {avatarStack.length > 0 ? (
          <span className="flex items-center -space-x-1.5">
            {avatarStack.map((participant, index) => {
              const avatarVisibility =
                index === 0
                  ? "inline-flex"
                  : index === 1
                    ? "hidden sm:inline-flex"
                    : "hidden lg:inline-flex";
              const overflowVisibility =
                index === 0
                  ? "sm:hidden"
                  : index === 1
                    ? "hidden sm:flex lg:hidden"
                    : "hidden lg:flex";
              const hasOverflowAtBreakpoint =
                index === 0
                  ? avatarParticipants.length > 1
                  : index === 1
                    ? avatarParticipants.length > 2
                    : avatarParticipants.length > 3;

              return (
                <span
                  key={participant.actor_id}
                  title={participant.display_name}
                  className={`relative rounded-full ring-2 ${avatarVisibility} ${
                    participant.has_lock
                      ? "ring-amber-500 dark:ring-amber-400"
                      : participant.mode === "editing"
                        ? "ring-blue-600 dark:ring-blue-400"
                        : "ring-white dark:ring-neutral-900"
                  }`}
                >
                  <UserAvatar
                    displayName={participant.display_name}
                    username={participant.username}
                    avatarUrl={participant.avatar_url}
                    size="xs"
                    className="h-6 w-6 text-[10px]"
                  />
                  {hasOverflowAtBreakpoint && (
                    <span
                      aria-hidden="true"
                      className={`absolute inset-0 z-10 items-center justify-center rounded-full bg-neutral-900/75 text-white ring-2 ring-white dark:bg-neutral-950/80 dark:ring-neutral-900 ${overflowVisibility}`}
                    >
                      <Ellipsis className="h-4 w-4" strokeWidth={2} />
                    </span>
                  )}
                </span>
              );
            })}
          </span>
        ) : (
          <Users className="h-3.5 w-3.5 text-zinc-500 dark:text-neutral-400" strokeWidth={1.75} />
        )}
      </PopoverTrigger>

      <PopoverContent
        align="end"
        className="w-[min(92vw,22rem)] rounded-md border border-zinc-200 bg-white p-0 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <PopoverHeader className="flex flex-row items-center justify-between gap-2 border-b border-zinc-100 px-3 py-2.5 dark:border-neutral-800">
          <PopoverTitle className="text-xs font-semibold tracking-wider text-zinc-500 uppercase dark:text-neutral-400">
            {c.popoverTitle}
          </PopoverTitle>
          <Badge
            variant="outline"
            className={`rounded px-1.5 py-0 text-[10px] font-medium ${
              episodeAutoLock
                ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200"
                : "border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
            }`}
          >
            {episodeAutoLock ? c.modeAutoLockBadge : c.modeSoftBadge}
          </Badge>
        </PopoverHeader>

        <div className="max-h-64 divide-y divide-zinc-100 overflow-y-auto dark:divide-neutral-800">
          {otherParticipants.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-zinc-500 dark:text-neutral-400">
              {c.noOtherCollaborators}
            </div>
          ) : (
            displayRoster.map((participant) => {
              const isSelf =
                selfScopedActorId !== null && participant.actor_id === selfScopedActorId;
              const statusLabel = participant.has_lock
                ? c.statusLocked
                : participant.mode === "editing"
                  ? c.statusEditing
                  : c.statusViewing;

              return (
                <div
                  key={participant.actor_id}
                  className="flex items-center justify-between gap-2 px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <UserAvatar
                      displayName={participant.display_name}
                      username={participant.username}
                      avatarUrl={participant.avatar_url}
                      size="sm"
                      className="h-7 w-7 text-[11px]"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 truncate text-xs font-semibold text-zinc-900 dark:text-neutral-100">
                        <span className="truncate">{participant.display_name}</span>
                        {isSelf && (
                          <span className="shrink-0 text-[11px] font-normal text-zinc-500 dark:text-neutral-400">
                            {c.youSuffix}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-neutral-400">
                        <span className="truncate font-mono">@{participant.username}</span>
                        <span>·</span>
                        <span
                          className={`inline-flex items-center gap-0.5 font-medium ${
                            participant.has_lock
                              ? "text-amber-700 dark:text-amber-300"
                              : participant.mode === "editing"
                                ? "text-[#0a4c95] dark:text-blue-400"
                                : "text-zinc-500 dark:text-neutral-400"
                          }`}
                        >
                          {participant.has_lock && (
                            <Lock className="h-2.5 w-2.5" strokeWidth={2} />
                          )}
                          <span>{statusLabel}</span>
                        </span>
                      </div>
                    </div>
                  </div>

                  {participant.episode_id && participant.episode_index !== null ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (participant.episode_id) {
                          onSelectEpisode(participant.episode_id);
                        }
                      }}
                      className="shrink-0 rounded border border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] font-semibold text-zinc-800 tabular-nums transition-colors duration-100 hover:border-[#0a4c95] hover:bg-blue-50 hover:text-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:border-blue-500 dark:hover:bg-blue-950/60 dark:hover:text-blue-300"
                    >
                      #{String(participant.episode_index).padStart(2, "0")}
                    </button>
                  ) : (
                    <span className="shrink-0 text-[11px] text-zinc-400 dark:text-neutral-500">
                      {c.unselectedEpisode}
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="border-t border-zinc-100 bg-zinc-50/70 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-950/60">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-zinc-700 dark:text-neutral-300">
            <span>{c.showViewersLabel}</span>
            <Switch checked={showViewers} onCheckedChange={onToggleShowViewers} />
          </label>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export const CollaboratorsPopover = memo(CollaboratorsPopoverInner);
CollaboratorsPopover.displayName = "CollaboratorsPopover";
