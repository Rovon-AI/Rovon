import { Download, RotateCcw, Upload } from "lucide-react";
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
      className="flex h-8 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 bg-neutral-50/80 px-3 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400"
    >
      <div className="flex min-w-0 items-center gap-3">
        <span className="shrink-0 font-medium text-neutral-900 dark:text-neutral-100">
          {messages.demo.badge}
        </span>
        <a
          href="/ATTRIBUTION.md"
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 text-neutral-500 underline-offset-2 transition-colors hover:text-neutral-900 hover:underline dark:text-neutral-400 dark:hover:text-neutral-100"
        >
          {messages.demo.licensesLink}
        </a>
        {statusMessage ? (
          <span
            className={
              isError
                ? "truncate font-medium text-rose-600 dark:text-rose-400"
                : "truncate font-medium text-emerald-700 dark:text-emerald-400"
            }
          >
            {statusMessage}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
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
          className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <Download className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.exportJson}</span>
        </button>
        <button
          type="button"
          onClick={handleImportClick}
          className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <Upload className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.importJson}</span>
        </button>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs font-medium text-neutral-600 transition-colors hover:bg-neutral-200/70 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
          <span>{messages.demo.reset}</span>
        </button>
      </div>
    </div>
  );
}
