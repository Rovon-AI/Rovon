import { Download, FileJson, RotateCcw, Upload } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";
import { useLocale } from "@/lib/i18n";

export function DemoModeBanner() {
  const { messages } = useLocale();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [isError, setIsError] = useState<boolean>(false);

  if (import.meta.env?.VITE_DEMO_MODE !== "true") {
    return null;
  }

  const handleExport = async () => {
    setStatusMessage("");
    setIsError(false);
    try {
      if (import.meta.env?.VITE_DEMO_MODE !== "true") return;
      const { downloadDemoStateJson } = await import("@/demo/demoIo");
      await downloadDemoStateJson();
      setStatusMessage(messages.demo.exportedToast);
    } catch (err) {
      setIsError(true);
      setStatusMessage(err instanceof Error ? err.message : messages.demo.ioFailed);
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setStatusMessage("");
    setIsError(false);
    try {
      if (import.meta.env?.VITE_DEMO_MODE !== "true") return;
      const { importDemoStateJsonFile } = await import("@/demo/demoIo");
      await importDemoStateJsonFile(file);
      window.location.reload();
    } catch (err) {
      setIsError(true);
      setStatusMessage(err instanceof Error ? err.message : messages.demo.ioFailed);
    }
  };

  const handleReset = async () => {
    if (!window.confirm(messages.demo.resetConfirm)) {
      return;
    }
    if (import.meta.env?.VITE_DEMO_MODE !== "true") return;
    const { resetDemoState } = await import("@/demo/demoIo");
    resetDemoState();
    window.location.reload();
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-200/80 bg-amber-50/90 px-3 py-1 text-[11px] text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-100"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-200/70 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-amber-900 dark:bg-amber-900/70 dark:text-amber-100">
          <FileJson className="h-3 w-3" strokeWidth={1.75} />
          {messages.demo.badge}
        </span>
        <span className="truncate">{messages.demo.bannerText}</span>
        <a
          href="/ATTRIBUTION.md"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 underline decoration-amber-600/60 underline-offset-2 hover:text-amber-800 dark:hover:text-amber-50"
        >
          {messages.demo.licensesLink}
        </a>
        {statusMessage ? (
          <span
            className={
              isError
                ? "shrink-0 font-medium text-red-700 dark:text-red-300"
                : "shrink-0 font-medium text-emerald-700 dark:text-emerald-300"
            }
          >
            {statusMessage}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={handleFileChange}
        />
        <button
          type="button"
          onClick={handleExport}
          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white/80 px-1.5 py-0.5 font-medium text-amber-950 transition hover:bg-white dark:border-amber-800 dark:bg-amber-950/80 dark:text-amber-100 dark:hover:bg-amber-900/70"
        >
          <Download className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.exportJson}</span>
        </button>
        <button
          type="button"
          onClick={handleImportClick}
          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white/80 px-1.5 py-0.5 font-medium text-amber-950 transition hover:bg-white dark:border-amber-800 dark:bg-amber-950/80 dark:text-amber-100 dark:hover:bg-amber-900/70"
        >
          <Upload className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.importJson}</span>
        </button>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex items-center gap-1 rounded border border-amber-300 bg-white/80 px-1.5 py-0.5 font-medium text-amber-950 transition hover:bg-white dark:border-amber-800 dark:bg-amber-950/80 dark:text-amber-100 dark:hover:bg-amber-900/70"
        >
          <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.reset}</span>
        </button>
      </div>
    </div>
  );
}
