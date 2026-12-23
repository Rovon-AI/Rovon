import { ArrowRight, BookOpen, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";

export interface TutorialStepItem {
  step: string;
  title: string;
  desc: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface HomeTutorialSectionProps {
  tutorialSteps: TutorialStepItem[];
  onDismissForever: () => void;
}

export function HomeTutorialSection({
  tutorialSteps,
  onDismissForever,
}: HomeTutorialSectionProps) {
  const { messages } = useLocale();
  const hp = messages.homePage;

  return (
    <section className="overflow-hidden rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 bg-neutral-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900/80">
        <div className="flex items-center gap-2">
          <BookOpen className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
          <h2 className="text-sm font-semibold text-neutral-950 dark:text-neutral-50">
            {hp.tutorialTitle}
          </h2>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDismissForever}
          className="h-7 gap-1.5 rounded px-2 text-xs font-medium text-neutral-600 hover:bg-neutral-200/60 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>{hp.tutorialDismiss}</span>
        </Button>
      </div>

      <div className="grid grid-cols-1 divide-y divide-neutral-200 md:grid-cols-3 md:divide-x md:divide-y-0 dark:divide-neutral-800">
        {tutorialSteps.map((item) => (
          <div key={item.step} className="flex flex-col justify-between p-4">
            <div>
              <h3 className="flex items-baseline gap-2 text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                <span className="text-xs font-semibold text-[#0a4c95] tabular-nums dark:text-blue-400">
                  {item.step}
                </span>
                <span>{item.title}</span>
              </h3>
              <p className="mt-1.5 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">{item.desc}</p>
            </div>

            {item.onAction && (
              <div className="mt-3.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={item.onAction}
                  className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 hover:border-neutral-400 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:border-neutral-600 dark:hover:bg-neutral-800"
                >
                  <span>{item.actionLabel}</span>
                  <ArrowRight className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="border-t border-neutral-200 bg-neutral-50 px-4 py-2.5 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950/60 dark:text-neutral-400">
        {hp.tutorialFooter}
      </div>
    </section>
  );
}
