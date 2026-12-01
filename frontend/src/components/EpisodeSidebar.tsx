"use client";

import { Database, RefreshCw, Search } from "lucide-react";
import type { DatasetSummary, EpisodeSummary } from "@/types/ticklab";

interface EpisodeSidebarProps {
  datasets: DatasetSummary[];
  selectedDatasetId: string;
  episodes: EpisodeSummary[];
  selectedEpisodeId: string;
  searchQuery: string;
  isScanning: boolean;
  isLoadingEpisodes: boolean;
  onSelectDataset: (datasetId: string) => void;
  onRescan: () => void;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string) => void;
}

function formatDuration(seconds: number): string {
  return `${seconds.toFixed(2)}s`;
}

export function EpisodeSidebar({
  datasets,
  selectedDatasetId,
  episodes,
  selectedEpisodeId,
  searchQuery,
  isScanning,
  isLoadingEpisodes,
  onSelectDataset,
  onRescan,
  onSearchChange,
  onSelectEpisode,
}: EpisodeSidebarProps) {
  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-[#232d3b] bg-[#0f141b]">
      {/* Dataset selector + rescan */}
      <div className="border-b border-[#232d3b] p-3">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Database className="h-3.5 w-3.5 text-cyan-400" />
            Dataset
          </span>
          <button
            type="button"
            onClick={onRescan}
            disabled={isScanning}
            className="inline-flex items-center gap-1 rounded border border-[#2b3748] bg-[#161d27] px-2 py-0.5 text-[11px] font-medium text-slate-200 transition hover:border-cyan-500/60 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
            title="ローカルデータセットを再スキャン"
          >
            <RefreshCw className={`h-3 w-3 ${isScanning ? "animate-spin text-cyan-400" : ""}`} />
            {isScanning ? "スキャン中" : "再スキャン"}
          </button>
        </div>

        <select
          aria-label="Dataset selector"
          value={selectedDatasetId}
          onChange={(event) => onSelectDataset(event.target.value)}
          className="w-full rounded border border-[#2b3748] bg-[#090c10] px-2.5 py-1.5 text-xs font-medium text-slate-100 outline-none transition focus:border-cyan-400"
        >
          {datasets.length === 0 ? (
            <option value="">データセットなし</option>
          ) : (
            datasets.map((dataset) => (
              <option key={dataset.id} value={dataset.id}>
                {dataset.id} ({dataset.robot_type ?? "unknown"} · {dataset.total_episodes} ep)
              </option>
            ))
          )}
        </select>
      </div>

      {/* Episode search */}
      <div className="border-b border-[#232d3b] p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="エピソード番号・タスク検索..."
            className="w-full rounded border border-[#2b3748] bg-[#090c10] py-1.5 pl-8 pr-2.5 text-xs text-slate-100 placeholder-slate-500 outline-none transition focus:border-cyan-400"
          />
        </div>
        <div className="mt-2 flex items-center justify-between text-[11px] text-slate-400">
          <span>Episodes</span>
          <span className="font-mono-tech text-slate-300">{episodes.length}件</span>
        </div>
      </div>

      {/* Episode list */}
      <div className="flex-1 overflow-y-auto p-2">
        {isLoadingEpisodes ? (
          <div className="px-2 py-6 text-center text-xs text-slate-500">読み込み中...</div>
        ) : episodes.length === 0 ? (
          <div className="px-2 py-6 text-center text-xs text-slate-500">
            一致するエピソードがありません
          </div>
        ) : (
          <ul className="space-y-1">
            {episodes.map((ep) => {
              const isSelected = ep.id === selectedEpisodeId;
              return (
                <li key={ep.id}>
                  <button
                    type="button"
                    onClick={() => onSelectEpisode(ep.id)}
                    className={`w-full rounded border px-2.5 py-2 text-left transition ${
                      isSelected
                        ? "border-cyan-400/70 bg-cyan-500/10 text-slate-50 shadow-sm"
                        : "border-transparent bg-[#131922]/60 text-slate-300 hover:border-[#2b3748] hover:bg-[#161d27]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-tech text-xs font-semibold text-cyan-300">
                        EP {String(ep.episode_index).padStart(3, "0")}
                      </span>
                      <span className="font-mono-tech text-[11px] text-slate-400">
                        {formatDuration(ep.duration_s)} / {ep.length}f
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-slate-300">
                      {ep.task_summary}
                    </p>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
