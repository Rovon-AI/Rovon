import { X } from "lucide-react";
import { memo, useState } from "react";
import { CollaborationBanners } from "@/components/inspector/CollaborationBanners";
import { EditTab } from "@/components/inspector/EditTab";
import { OverviewTab } from "@/components/inspector/OverviewTab";
import { Button } from "@/components/ui/button";
import { EpisodeDeleteButton } from "@/components/studio/EpisodeDeleteButton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getClipsSignature } from "@/lib/clipPlayback";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { EpisodeDetail, EpisodeSummary, PresenceParticipant } from "@/types/rovon";

type InspectorTab = "overview" | "edit";

interface InspectorPaneProps {
  episode: EpisodeDetail | null;
  selectedSummary?: EpisodeSummary | null;
  playbackStore: PlaybackStore;
  isLoading: boolean;
  isMutating: boolean;
  canEdit?: boolean;
  hasBaseEditPermission?: boolean;
  confirmBeforeDelete: boolean;
  lockedByOther?: PresenceParticipant | null;
  otherEditorsOnEpisode?: PresenceParticipant[];
  isIdleReleased?: boolean;
  idleWarningSecondsLeft?: number | null;
  takenOverByOwnOtherTab?: boolean;
  canForceRelease?: boolean;
  episodeAutoLock?: boolean;
  remoteUpdatedNotice?: boolean;
  draftSyncRevision?: number;
  onContinueEditing?: () => void;
  onResumeEditing?: () => void;
  onForceReleaseLock?: (episodeId: string) => void;
  onApplyRemoteUpdate?: () => void;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
  onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => void;
  onResetTrim: (episodeId: string) => void;
  onUpdateTask: (episodeId: string, taskText: string) => void;
  onSplitEpisode: (episodeId: string, splitAtFrame: number) => void;
  onReorderClips: (episodeId: string, clipIndices: number[]) => void;
  onUnmergeClip: (episodeId: string, clipIndex: number) => void;
  onClose?: () => void;
  className?: string;
}

function InspectorPaneInner({
  episode,
  selectedSummary,
  playbackStore,
  isLoading,
  isMutating,
  canEdit = true,
  hasBaseEditPermission = true,
  confirmBeforeDelete,
  lockedByOther = null,
  otherEditorsOnEpisode = [],
  isIdleReleased = false,
  idleWarningSecondsLeft = null,
  takenOverByOwnOtherTab = false,
  canForceRelease = false,
  episodeAutoLock = false,
  remoteUpdatedNotice = false,
  draftSyncRevision = 0,
  onContinueEditing,
  onResumeEditing,
  onForceReleaseLock,
  onApplyRemoteUpdate,
  onDeleteEpisode,
  onRestoreEpisode,
  onTrimEpisode,
  onResetTrim,
  onUpdateTask,
  onSplitEpisode,
  onReorderClips,
  onUnmergeClip,
  onClose,
  className = "",
}: InspectorPaneProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const clipsSignature = episode ? getClipsSignature(episode.clips) : "";
  const liveEpisodeIndex = selectedSummary?.episode_index ?? episode?.episode_index ?? 0;
  const isDeleted = selectedSummary?.is_deleted ?? episode?.is_deleted ?? false;

  return (
    <aside
      className={`flex h-full w-full flex-col border-l border-slate-200 bg-white lg:w-80 lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-3 dark:border-neutral-800">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-neutral-400">
            Inspector
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close inspector drawer"
            className="text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as InspectorTab)}
      >
        <div className="flex items-center justify-between pr-3">
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="edit">Edit</TabsTrigger>
          </TabsList>
          {episode && !isDeleted && canEdit && !lockedByOther && (
            <EpisodeDeleteButton
              episodeIndex={liveEpisodeIndex}
              confirmBeforeDelete={confirmBeforeDelete}
              disabled={isMutating}
              onDelete={() => onDeleteEpisode(episode.id)}
            />
          )}
        </div>

        {isLoading ? (
          <div className="flex flex-1 items-center justify-center text-xs text-slate-500 dark:text-neutral-400">
            Loading inspector...
          </div>
        ) : !episode ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-500 dark:text-neutral-400">
            Select an episode to inspect metadata and edit clips
          </div>
        ) : (
          <>
            <CollaborationBanners
              episodeId={episode.id}
              liveEpisodeIndex={liveEpisodeIndex}
              lockedByOther={lockedByOther}
              otherEditorsOnEpisode={otherEditorsOnEpisode}
              isIdleReleased={isIdleReleased}
              idleWarningSecondsLeft={idleWarningSecondsLeft}
              takenOverByOwnOtherTab={takenOverByOwnOtherTab}
              canForceRelease={canForceRelease}
              hasBaseEditPermission={hasBaseEditPermission}
              episodeAutoLock={episodeAutoLock}
              onContinueEditing={onContinueEditing}
              onResumeEditing={onResumeEditing}
              onForceReleaseLock={onForceReleaseLock}
            />

            <TabsContent value="overview">
              <OverviewTab
                episode={episode}
                selectedSummary={selectedSummary}
                clipsSignature={clipsSignature}
                isMutating={isMutating}
                canEdit={canEdit}
                onRestoreEpisode={onRestoreEpisode}
              />
            </TabsContent>

            <TabsContent value="edit">
              <EditTab
                episode={episode}
                selectedSummary={selectedSummary}
                playbackStore={playbackStore}
                isMutating={isMutating}
                canEdit={canEdit}
                remoteUpdatedNotice={remoteUpdatedNotice}
                draftSyncRevision={draftSyncRevision}
                onApplyRemoteUpdate={onApplyRemoteUpdate}
                onTrimEpisode={onTrimEpisode}
                onResetTrim={onResetTrim}
                onUpdateTask={onUpdateTask}
                onSplitEpisode={onSplitEpisode}
                onReorderClips={onReorderClips}
                onUnmergeClip={onUnmergeClip}
              />
            </TabsContent>
          </>
        )}
      </Tabs>
    </aside>
  );
}

export const InspectorPane = memo(InspectorPaneInner);
InspectorPane.displayName = "InspectorPane";
