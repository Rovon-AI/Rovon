"use client";

import { Cpu, Layers, Table2 } from "lucide-react";
import type {
  AxisGroupInfo,
  EpisodeDetail,
  ParquetCellValue,
  ParquetColumnInfo,
} from "@/types/ticklab";

const MAX_INLINE_ARRAY_ITEMS = 4;

interface InspectorPaneProps {
  episode: EpisodeDetail | null;
  isLoading: boolean;
}

function formatCellValue(value: ParquetCellValue): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(4);
  }
  if (Array.isArray(value)) {
    const preview = value
      .slice(0, MAX_INLINE_ARRAY_ITEMS)
      .map((item) => (typeof item === "number" ? item.toFixed(2) : String(item)))
      .join(", ");
    const suffix = value.length > MAX_INLINE_ARRAY_ITEMS ? `, … (${value.length})` : "";
    return `[${preview}${suffix}]`;
  }
  return String(value);
}

function AxisSection({ title, info }: { title: string; info: AxisGroupInfo | null }) {
  if (!info) {
    return null;
  }
  return (
    <div className="rounded border border-[#232d3b] bg-[#0b0f15] p-2.5">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="font-mono-tech text-[11px] font-semibold text-cyan-300">{title}</span>
        <span className="font-mono-tech text-[10px] text-slate-400">
          {info.dimension}D · {info.dtype}
        </span>
      </div>
      <div className="flex flex-wrap gap-1">
        {info.axis_names.map((axisName, idx) => (
          <span
            key={`${info.feature_key}:${idx}:${axisName}`}
            className="rounded border border-[#263141] bg-[#131922] px-1.5 py-0.5 font-mono-tech text-[10px] text-slate-200"
          >
            {idx}:{axisName}
          </span>
        ))}
      </div>
    </div>
  );
}

function SchemaAndPreviewSection({
  columns,
  rows,
}: {
  columns: ParquetColumnInfo[];
  rows: Record<string, ParquetCellValue>[];
}) {
  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
        <Table2 className="h-3.5 w-3.5 text-cyan-400" />
        Parquet Schema & Preview (Top 10 Rows)
      </div>

      <div className="flex flex-wrap gap-1">
        {columns.map((col) => (
          <span
            key={col.name}
            className="rounded border border-[#263141] bg-[#0b0f15] px-1.5 py-0.5 font-mono-tech text-[10px] text-slate-300"
          >
            <span className="text-slate-100">{col.name}</span>
            <span className="text-slate-500"> ({col.arrow_type})</span>
          </span>
        ))}
      </div>

      {rows.length === 0 ? (
        <div className="rounded border border-[#232d3b] bg-[#0b0f15] p-3 text-xs text-slate-500">
          プレビュー行がありません
        </div>
      ) : (
        <div className="max-h-72 overflow-auto rounded border border-[#232d3b] bg-[#090c10]">
          <table className="w-full border-collapse text-left font-mono-tech text-[10px]">
            <thead className="sticky top-0 bg-[#131a24] text-slate-300">
              <tr>
                {columns.map((col) => (
                  <th
                    key={col.name}
                    className="whitespace-nowrap border-b border-[#232d3b] px-2 py-1.5 font-semibold"
                  >
                    {col.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="border-b border-[#18202c] hover:bg-[#131922]">
                  {columns.map((col) => (
                    <td
                      key={`${rowIdx}:${col.name}`}
                      className="whitespace-nowrap px-2 py-1 text-slate-300"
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
    </div>
  );
}

export function InspectorPane({ episode, isLoading }: InspectorPaneProps) {
  if (isLoading) {
    return (
      <aside className="flex h-full w-96 shrink-0 items-center justify-center border-l border-[#232d3b] bg-[#0f141b] text-xs text-slate-500">
        インスペクタを読み込み中...
      </aside>
    );
  }

  if (!episode) {
    return (
      <aside className="flex h-full w-96 shrink-0 items-center justify-center border-l border-[#232d3b] bg-[#0f141b] p-4 text-center text-xs text-slate-500">
        エピソードを選択するとメタデータとParquetプレビューが表示されます
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-96 shrink-0 flex-col overflow-y-auto border-l border-[#232d3b] bg-[#0f141b] p-3.5">
      <div className="space-y-4">
        {/* Core metadata */}
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Cpu className="h-3.5 w-3.5 text-cyan-400" />
            Episode Metadata
          </div>
          <div className="grid grid-cols-2 gap-2 rounded border border-[#232d3b] bg-[#0b0f15] p-2.5 text-xs">
            <div>
              <div className="text-[10px] text-slate-500">Robot Type</div>
              <div className="font-mono-tech font-semibold text-slate-100">
                {episode.robot_type ?? "unknown"}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">FPS</div>
              <div className="font-mono-tech font-semibold text-slate-100">{episode.fps} Hz</div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">Frames / Duration</div>
              <div className="font-mono-tech font-semibold text-cyan-300">
                {episode.length}f ({episode.duration_s.toFixed(2)}s)
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">Global Range</div>
              <div className="font-mono-tech text-slate-200">
                {episode.dataset_from_index}..{episode.dataset_to_index - 1}
              </div>
            </div>
          </div>

          <div className="mt-2 rounded border border-[#232d3b] bg-[#0b0f15] p-2.5">
            <div className="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
              Task Instruction
            </div>
            <p className="text-xs leading-relaxed text-slate-100">{episode.task_summary}</p>
          </div>
        </div>

        {/* Camera resolutions */}
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            <Layers className="h-3.5 w-3.5 text-cyan-400" />
            Cameras & Modalities
          </div>
          <div className="space-y-2">
            <div className="rounded border border-[#232d3b] bg-[#0b0f15] p-2.5">
              <div className="mb-1.5 text-[11px] font-semibold text-slate-300">
                Cameras ({episode.cameras.length})
              </div>
              <ul className="space-y-1 font-mono-tech text-[11px]">
                {episode.cameras.map((cam) => (
                  <li key={cam.camera_key} className="flex items-center justify-between gap-2">
                    <span className="truncate text-slate-200">{cam.camera_key}</span>
                    <span className="shrink-0 text-slate-400">
                      {cam.width ?? "?"}×{cam.height ?? "?"} ({cam.codec ?? "h264"})
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <AxisSection title="observation.state" info={episode.state_info} />
            <AxisSection title="action" info={episode.action_info} />
          </div>
        </div>

        {/* Parquet schema & preview */}
        <SchemaAndPreviewSection
          columns={episode.parquet_columns}
          rows={episode.preview_rows}
        />
      </div>
    </aside>
  );
}
