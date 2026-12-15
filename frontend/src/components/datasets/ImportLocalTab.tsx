import { Copy, Link2, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import type { LocalImportMode } from "@/types/rovon";

function deriveDatasetIdFromPath(pathValue: string): string {
  const normalized = pathValue.trim().replace(/[\\/]+$/, "");
  if (!normalized) {
    return "";
  }
  const segments = normalized.split(/[\\/]/);
  return segments[segments.length - 1] ?? "";
}

interface ImportLocalTabProps {
  isImporting: boolean;
  localSourcePath: string;
  localMode: LocalImportMode;
  localDatasetName: string;
  onLocalSourcePathChange: (value: string) => void;
  onLocalModeChange: (mode: LocalImportMode) => void;
  onLocalDatasetNameChange: (value: string) => void;
}

export function ImportLocalTab({
  isImporting,
  localSourcePath,
  localMode,
  localDatasetName,
  onLocalSourcePathChange,
  onLocalModeChange,
  onLocalDatasetNameChange,
}: ImportLocalTabProps) {
  return (
    <div className="space-y-3.5 pt-3">
      <div className="space-y-1.5">
        <label
          htmlFor="rovon-import-local-path"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          ローカルフォルダパス
        </label>
        <Input
          id="rovon-import-local-path"
          type="text"
          value={localSourcePath}
          disabled={isImporting}
          onChange={(event) => onLocalSourcePathChange(event.target.value)}
          placeholder="/home/user/datasets/my_lerobot_dataset"
          className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
        />
      </div>

      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">取り込み方式</span>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={isImporting}
            onClick={() => onLocalModeChange("link")}
            className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
              localMode === "link"
                ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
            }`}
          >
            <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs font-semibold">リンク (symlink)</span>
              <span className="text-[11px] text-slate-500 dark:text-neutral-400">複製ゼロで即座に登録</span>
            </span>
          </button>

          <button
            type="button"
            disabled={isImporting}
            onClick={() => onLocalModeChange("copy")}
            className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
              localMode === "copy"
                ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
            }`}
          >
            <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs font-semibold">コピー (copy)</span>
              <span className="text-[11px] text-slate-500 dark:text-neutral-400">管理ディレクトリへ複製</span>
            </span>
          </button>
        </div>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="rovon-import-local-name"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          データセット ID（任意）
        </label>
        <Input
          id="rovon-import-local-name"
          type="text"
          value={localDatasetName}
          disabled={isImporting}
          onChange={(event) => onLocalDatasetNameChange(event.target.value)}
          placeholder={deriveDatasetIdFromPath(localSourcePath) || "省略時はフォルダ名を使用"}
          className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
        />
      </div>

      {isImporting && (
        <div className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50/60 p-3 text-xs font-medium text-blue-700 dark:border-blue-900/80 dark:bg-blue-950/40 dark:text-blue-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>ローカルフォルダを検証・登録しています...</span>
        </div>
      )}
    </div>
  );
}
