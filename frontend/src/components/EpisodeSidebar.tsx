"use client";

import { Search } from "lucide-react";
import type { EpisodeSummary } from "@/types/ticklab";

interface EpisodeSidebarProps {
  episodes: EpisodeSummary[];
  selectedEpisodeId: string;
  searchQuery: string;
  isLoadingEpisodes: boolean;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string) => void;
}

function formatEpisodeNumber(index: number): string {
  return `#${String(index).padStart(2, "0")}`;
}

function formatEpisodeCount(count: number): string {
  return `${count} ${count === 1 ? "episode" : "episodes"}`;
}

export function EpisodeSidebar({
  episodes,
  selectedEpisodeId,
  searchQuery,
  isLoadingEpisodes,
  onSearchChange,
  onSelectEpisode,
}: EpisodeSidebarProps) {
  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r border-slate-200 bg-white">
      <div className="border-b border-slate-200 p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search episodes..."
            className="h-8 w-full rounded-md border border-slate-200 bg-slate-50 pl-8 pr-2 text-xs text-slate-900 placeholder:text-slate-400 outline-none transition-colors focus:border-blue-500 focus:bg-white"
          />
        </div>
        <div className="mt-2 font-mono text-xs tabular-nums text-slate-400">
          {formatEpisodeCount(episodes.length)}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
        {isLoadingEpisodes ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            Loading...
          </div>
        ) : episodes.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No matching episodes
          </div>
        ) : (
          episodes.map((ep) => {
            const isSelected = ep.id === selectedEpisodeId;
            return (
              <button
                key={ep.id}
                type="button"
                onClick={() => onSelectEpisode(ep.id)}
                className={`w-full cursor-pointer border-l-2 px-4 py-3 text-left transition-colors ${
                  isSelected
                    ? "border-l-blue-600 bg-blue-50/80 text-blue-700"
                    : "border-l-transparent bg-white text-slate-900 hover:bg-slate-100"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-semibold tabular-nums">
                    {formatEpisodeNumber(ep.episode_index)}
                  </span>
                  <span
                    className={`font-mono text-xs tabular-nums ${
                      isSelected ? "text-blue-700" : "text-slate-400"
                    }`}
                  >
                    {ep.duration_s.toFixed(1)}s
                  </span>
                </div>
                <p
                  className={`mt-1 truncate text-xs ${
                    isSelected ? "text-blue-700" : "text-slate-600"
                  }`}
                >
                  {ep.task_summary}
                </p>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
