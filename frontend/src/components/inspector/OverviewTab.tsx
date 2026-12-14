import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import { useLocale } from "@/lib/i18n";
import type { AxisGroupInfo, EpisodeDetail, EpisodeSummary } from "@/types/rovon";
import { EpisodeLifecycleSection } from "./EpisodeLifecycleSection";
import { ParquetSchemaAccordion } from "./ParquetSchemaAccordion";

function AxisAccordion({
  label,
  info,
  isOpen,
  onToggle,
}: {
  label: string;
  info: AxisGroupInfo;
  isOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-slate-100 dark:hover:bg-neutral-800"
      >
        <span className="font-mono font-medium tabular-nums text-slate-900 dark:text-neutral-100">
          {label} ({info.dimension} dims)
        </span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        )}
      </button>

      {isOpen && (
        <div className="border-t border-slate-100 bg-slate-50 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-950">
          <ul className="space-y-1 font-mono text-xs tabular-nums text-slate-600 dark:text-neutral-400">
            {info.axis_names.map((axisName, idx) => (
              <li key={`${info.feature_key}:${idx}:${axisName}`} className="truncate">
                <span className="text-slate-400 dark:text-neutral-500">[{idx}]</span>{" "}
                <span className="text-slate-900 dark:text-neutral-100">{axisName}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function formatShortUpdatedAt(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${m}/${d} ${hh}:${mm}`;
}

export function OverviewTab({
  episode,
  selectedSummary,
  clipsSignature,
  isMutating,
  canEdit,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  episode: EpisodeDetail;
  selectedSummary?: EpisodeSummary | null;
  clipsSignature: string;
  isMutating: boolean;
  canEdit: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const [openState, setOpenState] = useState<boolean>(false);
  const [openAction, setOpenAction] = useState<boolean>(false);
  const [openSchema, setOpenSchema] = useState<boolean>(false);

  const liveId = selectedSummary?.id ?? episode.id;
  const liveEpisodeIndex = selectedSummary?.episode_index ?? episode.episode_index;
  const liveIsDeleted = selectedSummary?.is_deleted ?? episode.is_deleted;
  const liveTaskSummary = selectedSummary?.task_summary ?? episode.task_summary;
  const liveLength = selectedSummary?.length ?? episode.length;
  const liveDurationS = selectedSummary?.duration_s ?? episode.duration_s;
  const updatedByUser = selectedSummary?.updated_by_user ?? episode.updated_by_user ?? null;
  const updatedAtLabel = formatShortUpdatedAt(selectedSummary?.updated_at ?? episode.updated_at);

  return (
    <div className="flex-1 space-y-5 overflow-y-auto p-4">
      <EpisodeLifecycleSection
        targetId={liveId}
        episodeIndex={liveEpisodeIndex}
        isDeleted={liveIsDeleted}
        isMutating={isMutating || !canEdit}
        confirmBeforeDelete={confirmBeforeDelete}
        onDeleteEpisode={onDeleteEpisode}
        onRestoreEpisode={onRestoreEpisode}
      />

      <section>
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Task
        </h3>
        <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-800 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
          {liveTaskSummary}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Metadata
        </h3>
        <div className="grid grid-cols-2 gap-3 rounded-md border border-slate-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-950">
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Robot</div>
            <div className="mt-0.5 font-mono text-xs font-medium text-slate-900 dark:text-neutral-100">
              {episode.robot_type ?? "unknown"}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">FPS</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {episode.fps} Hz
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Frames</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {liveLength}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Duration</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {liveDurationS.toFixed(2)}s
            </div>
          </div>
          <div className="col-span-2 border-t border-slate-100 pt-2.5 dark:border-neutral-800">
            <div className="text-xs text-slate-500 dark:text-neutral-400">{c.updatedByLabel}</div>
            {updatedByUser ? (
              <div className="mt-1 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <UserAvatar
                    displayName={updatedByUser.display_name}
                    username={updatedByUser.username}
                    avatarUrl={updatedByUser.avatar_url}
                    size="xs"
                    className="h-4 w-4 text-[9px]"
                  />
                  <span className="truncate text-xs font-medium text-slate-900 dark:text-neutral-100">
                    {updatedByUser.display_name}
                  </span>
                  <span className="truncate font-mono text-[11px] text-slate-500 dark:text-neutral-400">
                    @{updatedByUser.username}
                  </span>
                </div>
                {updatedAtLabel && (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-neutral-500">
                    {updatedAtLabel}
                  </span>
                )}
              </div>
            ) : (
              <div className="mt-0.5 font-mono text-xs text-slate-500 dark:text-neutral-400">
                {c.updatedByNone}
              </div>
            )}
          </div>
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Cameras
        </h3>
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white px-3 py-1 dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
          {episode.cameras.map((cam) => (
            <div
              key={cam.camera_key}
              className="flex items-center justify-between gap-2 py-1.5 text-xs"
            >
              <span title={cam.camera_key} className="truncate text-slate-700 dark:text-neutral-200">
                {cam.label || cam.camera_key}
              </span>
              <span className="shrink-0 font-mono tabular-nums text-slate-500 dark:text-neutral-400">
                {cam.width && cam.height ? `${cam.width}×${cam.height}` : "—"}
              </span>
            </div>
          ))}
        </div>
      </section>

      {(episode.state_info || episode.action_info) && (
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
            State &amp; Action
          </h3>
          <div className="space-y-2">
            {episode.state_info && (
              <AxisAccordion
                label="observation.state"
                info={episode.state_info}
                isOpen={openState}
                onToggle={() => setOpenState((prev) => !prev)}
              />
            )}
            {episode.action_info && (
              <AxisAccordion
                label="action"
                info={episode.action_info}
                isOpen={openAction}
                onToggle={() => setOpenAction((prev) => !prev)}
              />
            )}
          </div>
        </section>
      )}

      <section>
        <ParquetSchemaAccordion
          episodeId={episode.id}
          clipsSignature={clipsSignature}
          isOpen={openSchema}
          onToggle={() => setOpenSchema((prev) => !prev)}
        />
      </section>
    </div>
  );
}
