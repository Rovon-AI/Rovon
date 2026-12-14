import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { fetchEpisodePreview, isAbortError } from "@/lib/api";
import { LruCache } from "@/lib/lruCache";
import type { ParquetPreviewResponse } from "@/types/rovon";

const PREVIEW_CACHE_CAPACITY = 64;
const previewCache = new LruCache<string, ParquetPreviewResponse>(PREVIEW_CACHE_CAPACITY);

export function ParquetSchemaAccordion({
  episodeId,
  clipsSignature,
  isOpen,
  onToggle,
}: {
  episodeId: string;
  clipsSignature: string;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const cacheKey = episodeId ? `${episodeId}:${clipsSignature}` : "";
  const [preview, setPreview] = useState<ParquetPreviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");

  useEffect(() => {
    if (!isOpen || !episodeId || !cacheKey) {
      return;
    }
    const cached = previewCache.get(cacheKey);
    if (cached) {
      setPreview(cached);
      setIsLoading(false);
      setErrorMessage("");
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);
    setErrorMessage("");
    fetchEpisodePreview(episodeId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          previewCache.set(cacheKey, res);
          setPreview(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load Parquet schema");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isOpen, episodeId, cacheKey]);

  const columns = preview?.parquet_columns ?? [];

  return (
    <div className="rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-slate-100 dark:hover:bg-neutral-800"
      >
        <span className="font-medium text-slate-900 dark:text-neutral-100">
          Parquet Schema
        </span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        )}
      </button>

      {isOpen && (
        <div className="border-t border-slate-100 bg-slate-50 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-950">
          {isLoading ? (
            <div className="flex items-center gap-2 py-2 text-xs text-slate-500 dark:text-neutral-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Loading schema...</span>
            </div>
          ) : errorMessage ? (
            <div className="text-xs text-rose-600 dark:text-rose-400">{errorMessage}</div>
          ) : (
            <div className="divide-y divide-slate-200/70 dark:divide-neutral-800">
              {columns.map((col) => (
                <div
                  key={col.name}
                  className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs"
                >
                  <span className="truncate font-medium text-slate-900 dark:text-neutral-100">
                    {col.name}
                  </span>
                  <span className="shrink-0 text-slate-500 dark:text-neutral-400">
                    {col.arrow_type}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
