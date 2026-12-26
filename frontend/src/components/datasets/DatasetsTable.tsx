import { ArrowDown, ArrowUp, ArrowUpDown, Database, FolderInput, Loader2 } from "lucide-react";
import { DatasetTableRow } from "@/components/datasets/DatasetTableRow";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { DatasetSummary, PresenceParticipant } from "@/types/rovon";

export type DatasetSortColumn =
  | "name"
  | "robot_type"
  | "active_episodes"
  | "total_frames"
  | "fps"
  | "updated_at";
export type DatasetSortDirection = "asc" | "desc";

interface DatasetsTableProps {
  datasets: DatasetSummary[];
  filteredAndSorted: DatasetSummary[];
  presenceByDataset: Record<string, PresenceParticipant[]>;
  showPresenceViewers: boolean;
  isLoading: boolean;
  canImport: boolean;
  canDelete: boolean;
  deletingDatasetId: string | null;
  sortCol: DatasetSortColumn;
  sortDir: DatasetSortDirection;
  onSort: (column: DatasetSortColumn) => void;
  onOpenImport: () => void;
  onOpenStudio: (datasetId: string, teamId?: string) => void;
  onReset?: (dataset: DatasetSummary) => void;
  onDelete: (datasetId: string) => void;
}

export function DatasetsTable({
  datasets,
  filteredAndSorted,
  presenceByDataset,
  showPresenceViewers,
  isLoading,
  canImport,
  canDelete,
  deletingDatasetId,
  sortCol,
  sortDir,
  onSort,
  onOpenImport,
  onOpenStudio,
  onReset,
  onDelete,
}: DatasetsTableProps) {
  const { messages } = useLocale();
  const h = messages.home;

  const renderSortIcon = (column: DatasetSortColumn) => {
    if (sortCol !== column) {
      return <ArrowUpDown className="h-3 w-3 text-neutral-400 dark:text-neutral-600" strokeWidth={1.75} />;
    }
    return sortDir === "asc" ? (
      <ArrowUp className="h-3 w-3 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
    ) : (
      <ArrowDown className="h-3 w-3 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
    );
  };

  if (isLoading) {
    return (
      <div className="flex h-48 items-center justify-center gap-2 text-sm text-neutral-500 dark:text-neutral-400">
        <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
        <span>Loading...</span>
      </div>
    );
  }

  if (datasets.length === 0) {
    return (
      <div className="flex h-64 flex-col items-center justify-center px-6 text-center">
        <Database className="mb-3 h-6 w-6 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
        <p className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">{h.emptyTitle}</p>
        <p className="mt-1 max-w-md text-sm text-neutral-600 dark:text-neutral-400">{h.emptyDescription}</p>
        {canImport && (
          <Button
            type="button"
            size="sm"
            onClick={onOpenImport}
            className="mt-4 h-8 gap-1.5 rounded bg-[#0a4c95] px-3.5 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            <FolderInput className="h-4 w-4" strokeWidth={1.75} />
            <span>{h.importButton}</span>
          </Button>
        )}
      </div>
    );
  }

  if (filteredAndSorted.length === 0) {
    return (
      <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
        <p className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">{h.noMatchTitle}</p>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{h.noMatchDescription}</p>
      </div>
    );
  }

  return (
    <table className="w-full border-collapse text-left text-sm">
      <thead className="sticky top-0 z-10 border-b border-neutral-200 bg-neutral-50 text-xs font-medium text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
        <tr>
          <th className="px-6 py-3 sm:px-8">
            <button
              type="button"
              onClick={() => onSort("name")}
              className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colName}</span>
              {renderSortIcon("name")}
            </button>
          </th>
          <th className="px-4 py-3">
            <button
              type="button"
              onClick={() => onSort("robot_type")}
              className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colRobot}</span>
              {renderSortIcon("robot_type")}
            </button>
          </th>
          <th className="px-4 py-3 text-right">
            <button
              type="button"
              onClick={() => onSort("active_episodes")}
              className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colEpisodes}</span>
              {renderSortIcon("active_episodes")}
            </button>
          </th>
          <th className="px-4 py-3 text-right">
            <button
              type="button"
              onClick={() => onSort("total_frames")}
              className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colFrames}</span>
              {renderSortIcon("total_frames")}
            </button>
          </th>
          <th className="px-4 py-3 text-right">
            <button
              type="button"
              onClick={() => onSort("fps")}
              className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colFps}</span>
              {renderSortIcon("fps")}
            </button>
          </th>
          <th className="hidden px-4 py-3 lg:table-cell">{h.colCameras}</th>
          <th className="hidden px-4 py-3 xl:table-cell">
            <button
              type="button"
              onClick={() => onSort("updated_at")}
              className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
            >
              <span>{h.colUpdated}</span>
              {renderSortIcon("updated_at")}
            </button>
          </th>
          <th className="hidden px-4 py-3 md:table-cell">{h.colActive}</th>
          <th className="px-6 py-3 text-right sm:px-8">{h.colActions}</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-neutral-200 bg-white dark:divide-neutral-800 dark:bg-neutral-950">
        {filteredAndSorted.map((ds) => (
          <DatasetTableRow
            key={ds.id}
            dataset={ds}
            presence={presenceByDataset[ds.id] ?? []}
            showPresenceViewers={showPresenceViewers}
            canDelete={canDelete}
            isDeleting={deletingDatasetId === ds.id}
            onOpenStudio={onOpenStudio}
            onReset={onReset}
            onDelete={onDelete}
          />
        ))}
      </tbody>
    </table>
  );
}
