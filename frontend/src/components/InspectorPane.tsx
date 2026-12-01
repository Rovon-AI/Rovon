"use client";

import { ChevronDown, ChevronRight, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  AxisGroupInfo,
  EpisodeDetail,
  ParquetCellValue,
  ParquetColumnInfo,
} from "@/types/ticklab";

type InspectorTab = "overview" | "data";

const MAX_ARRAY_PREVIEW_ITEMS = 4;

interface InspectorPaneProps {
  episode: EpisodeDetail | null;
  isLoading: boolean;
  isMutating: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}

function formatCellValue(value: ParquetCellValue): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_PREVIEW_ITEMS)
      .map((item) => (typeof item === "number" ? item.toFixed(2) : String(item)));
    const suffix = value.length > MAX_ARRAY_PREVIEW_ITEMS ? ", ..." : "";
    return `[${items.join(", ")}${suffix}]`;
  }
  return String(value);
}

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
    <div className="rounded-md border border-slate-200 bg-white">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-slate-100"
      >
        <span className="font-mono font-medium tabular-nums text-slate-900">
          {label} ({info.dimension} dims)
        </span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
        )}
      </button>

      {isOpen && (
        <div className="border-t border-slate-100 bg-slate-50 px-3 py-2">
          <ul className="space-y-1 font-mono text-xs tabular-nums text-slate-600">
            {info.axis_names.map((axisName, idx) => (
              <li key={`${info.feature_key}:${idx}:${axisName}`} className="truncate">
                <span className="text-slate-400">[{idx}]</span>{" "}
                <span className="text-slate-900">{axisName}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function EpisodeLifecycleSection({
  episode,
  isMutating,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  episode: EpisodeDetail;
  isMutating: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  if (episode.is_deleted) {
    return (
      <section className="rounded-md border border-slate-200 bg-slate-50 p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <Badge variant="outline" className="border-slate-300 bg-white text-slate-600">
            Marked as Deleted
          </Badge>
          <span className="text-xs text-slate-500">Excluded from export</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={isMutating}
          onClick={() => onRestoreEpisode(episode.id)}
          className="h-8 w-full border-slate-200 bg-white text-xs font-medium text-blue-700 hover:bg-blue-50"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Restore (Undo)</span>
        </Button>
      </section>
    );
  }

  if (!confirmBeforeDelete) {
    return (
      <section>
        <Button
          variant="outline"
          size="sm"
          disabled={isMutating}
          onClick={() => onDeleteEpisode(episode.id)}
          className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </Button>
      </section>
    );
  }

  return (
    <section>
      <AlertDialog>
        <AlertDialogTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              disabled={isMutating}
              className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700"
            />
          }
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </AlertDialogTrigger>
        <AlertDialogContent className="border border-slate-200 bg-white">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-semibold text-slate-900">
              Delete Episode #{episode.episode_index}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs leading-relaxed text-slate-500">
              This performs a non-destructive logical deletion. Source Parquet and MP4 files
              remain untouched on disk, and you can restore this episode at any time via
              Undo. Deleted episodes are excluded when exporting a clean ZIP.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="border-t border-slate-100 bg-slate-50">
            <AlertDialogCancel className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onDeleteEpisode(episode.id)}
              className="bg-rose-600 text-xs text-white hover:bg-rose-700"
            >
              Mark as Deleted
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function OverviewTab({
  episode,
  isMutating,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  episode: EpisodeDetail;
  isMutating: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  const [openState, setOpenState] = useState<boolean>(false);
  const [openAction, setOpenAction] = useState<boolean>(false);

  return (
    <div className="flex-1 space-y-5 overflow-y-auto p-4">
      <EpisodeLifecycleSection
        episode={episode}
        isMutating={isMutating}
        confirmBeforeDelete={confirmBeforeDelete}
        onDeleteEpisode={onDeleteEpisode}
        onRestoreEpisode={onRestoreEpisode}
      />

      <section>
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
          Task
        </h3>
        <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-800">
          {episode.task_summary}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          Metadata
        </h3>
        <div className="grid grid-cols-2 gap-3 rounded-md border border-slate-200 bg-white p-3">
          <div>
            <div className="text-xs text-slate-500">Robot</div>
            <div className="mt-0.5 font-mono text-xs font-medium text-slate-900">
              {episode.robot_type ?? "unknown"}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">FPS</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900">
              {episode.fps} Hz
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Frames</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900">
              {episode.length}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Duration</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900">
              {episode.duration_s.toFixed(2)}s
            </div>
          </div>
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          Cameras
        </h3>
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white px-3 py-1">
          {episode.cameras.map((cam) => (
            <div
              key={cam.camera_key}
              className="flex items-center justify-between gap-2 py-1.5 text-xs"
            >
              <span title={cam.camera_key} className="truncate text-slate-700">
                {cam.label || cam.camera_key}
              </span>
              <span className="shrink-0 font-mono tabular-nums text-slate-500">
                {cam.width && cam.height ? `${cam.width}×${cam.height}` : "—"}
              </span>
            </div>
          ))}
        </div>
      </section>

      {(episode.state_info || episode.action_info) && (
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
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
    </div>
  );
}

function DataTab({
  columns,
  rows,
}: {
  columns: ParquetColumnInfo[];
  rows: Record<string, ParquetCellValue>[];
}) {
  return (
    <div className="flex-1 space-y-5 overflow-y-auto p-4">
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          Parquet Columns
        </h3>
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white px-3 py-1">
          {columns.map((col) => (
            <div
              key={col.name}
              className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs"
            >
              <span className="truncate font-medium text-slate-900">{col.name}</span>
              <span className="shrink-0 text-slate-500">{col.arrow_type}</span>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
          Preview (Top 10 Rows)
        </h3>
        {rows.length === 0 ? (
          <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-500">
            No preview rows available
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left font-mono text-xs tabular-nums">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <tr>
                  {columns.map((col) => (
                    <th
                      key={col.name}
                      className="whitespace-nowrap px-2.5 py-1.5 font-semibold"
                    >
                      {col.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row, rowIdx) => (
                  <tr key={rowIdx} className="hover:bg-slate-100">
                    {columns.map((col) => (
                      <td
                        key={`${rowIdx}:${col.name}`}
                        className="whitespace-nowrap px-2.5 py-1.5 text-slate-700"
                      >
                        {formatCellValue(row[col.name] ?? null)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export function InspectorPane({
  episode,
  isLoading,
  isMutating,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: InspectorPaneProps) {
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-slate-200 bg-white">
      <div className="flex h-10 shrink-0 items-center gap-6 border-b border-slate-200 px-4">
        <button
          type="button"
          onClick={() => setActiveTab("overview")}
          className={`flex h-full items-center border-b-2 text-xs font-medium transition-colors ${
            activeTab === "overview"
              ? "border-blue-600 text-blue-600"
              : "border-transparent text-slate-500 hover:text-slate-900"
          }`}
        >
          Overview
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("data")}
          className={`flex h-full items-center border-b-2 text-xs font-medium transition-colors ${
            activeTab === "data"
              ? "border-blue-600 text-blue-600"
              : "border-transparent text-slate-500 hover:text-slate-900"
          }`}
        >
          Data
        </button>
      </div>

      {isLoading ? (
        <div className="flex flex-1 items-center justify-center text-xs text-slate-500">
          Loading inspector...
        </div>
      ) : !episode ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-500">
          Select an episode to inspect metadata and Parquet rows
        </div>
      ) : activeTab === "overview" ? (
        <OverviewTab
          episode={episode}
          isMutating={isMutating}
          confirmBeforeDelete={confirmBeforeDelete}
          onDeleteEpisode={onDeleteEpisode}
          onRestoreEpisode={onRestoreEpisode}
        />
      ) : (
        <DataTab columns={episode.parquet_columns} rows={episode.preview_rows} />
      )}
    </aside>
  );
}
