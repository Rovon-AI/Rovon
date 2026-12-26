import { X } from "lucide-react";
import { memo, useState } from "react";
import { CollaborationBanners } from "@/components/inspector/CollaborationBanners";
import { EditTab } from "@/components/inspector/EditTab";
import { OverviewTab } from "@/components/inspector/OverviewTab";
import { Button } from "@/components/ui/button";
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
  otherEditorsOnEpisode?: PresenceParticipant[];
  draftSyncRevision?: number;
  partialSyncRevision?: number;
  onDirtyStateChange?: (state: { isDirty: boolean; isTaskDirty: boolean; isTrimDirty: boolean }) => void;
  onRestoreEpisode: (episodeId: string) => void;
  onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => void;
  onResetTrim: (episodeId: string) => void;
  onOpenResetEpisode?: (episodeId: string) => void;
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
  otherEditorsOnEpisode = [],
  draftSyncRevision = 0,
  partialSyncRevision = 0,
  onDirtyStateChange,
  onRestoreEpisode,
  onTrimEpisode,
  onResetTrim,
  onOpenResetEpisode,
  onUpdateTask,
  onSplitEpisode,
  onReorderClips,
  onUnmergeClip,
  onClose,
  className = "",
}: InspectorPaneProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const clipsSignature = episode ? getClipsSignature(episode.clips) : "";

  return (
    <aside
      className={`flex h-full w-full flex-col border-l border-neutral-200 bg-white lg:w-80 lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-neutral-200 px-3 dark:border-neutral-800">
          <span className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">
            Inspector
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close inspector drawer"
            className="text-neutral-500 hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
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
        </div>

        {isLoading ? (
          <div className="flex flex-1 items-center justify-center text-xs text-neutral-500 dark:text-neutral-400">
            Loading inspector...
          </div>
        ) : !episode ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
            Select an episode to inspect metadata and edit clips
          </div>
        ) : (
          <>
            <CollaborationBanners otherEditorsOnEpisode={otherEditorsOnEpisode} />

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

            <TabsContent value="edit" keepMounted>
              <EditTab
                episode={episode}
                selectedSummary={selectedSummary}
                playbackStore={playbackStore}
                isMutating={isMutating}
                canEdit={canEdit}
                draftSyncRevision={draftSyncRevision}
                partialSyncRevision={partialSyncRevision}
                onDirtyStateChange={onDirtyStateChange}
                onTrimEpisode={onTrimEpisode}
                onResetTrim={onResetTrim}
                onOpenResetEpisode={onOpenResetEpisode}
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
