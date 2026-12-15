import { Loader2, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";

interface DevModeCardProps {
  isBusy: boolean;
  isDevLoggingIn: boolean;
  onDevLogin: () => void;
}

export function DevModeCard({ isBusy, isDevLoggingIn, onDevLogin }: DevModeCardProps) {
  const { messages } = useLocale();

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-4 dark:border-amber-800/80 dark:bg-amber-950/40">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-amber-700 dark:text-amber-400" />
          <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
            {messages.auth.devModeTitle}
          </span>
        </div>
        <Badge
          variant="outline"
          className="border-amber-300 bg-amber-100 text-xs font-semibold text-amber-800 dark:border-amber-700 dark:bg-amber-950/80 dark:text-amber-300"
        >
          {messages.auth.devModeBadge}
        </Badge>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-amber-800 dark:text-amber-300/90">
        {messages.auth.devModeDescription}
      </p>
      <Button
        type="button"
        variant="outline"
        disabled={isBusy}
        onClick={onDevLogin}
        className="mt-3 h-8 w-full border-amber-300 bg-white text-xs font-medium text-amber-900 hover:bg-amber-100/70 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950/80"
      >
        {isDevLoggingIn ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{messages.auth.devModeLoggingIn}</span>
          </>
        ) : (
          <span>{messages.auth.devModeButton}</span>
        )}
      </Button>
    </div>
  );
}
