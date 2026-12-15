import { ArrowLeft, Database } from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";

export function StudioNotFoundView() {
  const { messages } = useLocale();

  return (
    <div className="flex h-dvh w-full flex-col items-center justify-center bg-zinc-50 px-6 text-center text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <Database className="h-5 w-5 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
      </div>
      <h1 className="text-base font-semibold text-zinc-900 dark:text-neutral-100">
        {messages.studio.datasetNotFoundTitle}
      </h1>
      <p className="mt-1 max-w-sm text-xs text-zinc-500 dark:text-neutral-400">
        {messages.studio.datasetNotFoundDescription}
      </p>
      <Link to="/datasets" className="mt-5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>{messages.studio.returnHome}</span>
        </Button>
      </Link>
    </div>
  );
}
