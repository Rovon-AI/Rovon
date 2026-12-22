import { Copy, Loader2 } from "lucide-react";
import { Input } from "@/components/ui/input";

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
  localDatasetName: string;
  onLocalSourcePathChange: (value: string) => void;
  onLocalDatasetNameChange: (value: string) => void;
}

export function ImportLocalTab({
  isImporting,
  localSourcePath,
  localDatasetName,
  onLocalSourcePathChange,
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

      <div className="flex items-start gap-2 rounded-md border border-slate-200 bg-slate-50/80 p-2.5 text-[11px] text-slate-600 dark:border-neutral-800 dark:bg-neutral-950/70 dark:text-neutral-400">
        <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-neutral-400" />
        <span>
          管理ディレクトリへコピーして取り込みます。LeRobot v2.1 の場合は自動で v3.0 形式へ無劣化変換して保存します。
        </span>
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
