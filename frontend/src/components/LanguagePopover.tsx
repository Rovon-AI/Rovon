"use client";

import { Check, ChevronDown, Globe } from "lucide-react";
import { useState } from "react";
import { LanguageFlag } from "@/components/LanguageFlag";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { getLocaleMeta, SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";

/**
 * Globe-triggered popover language selector for pre-authentication screens.
 */
export function LanguagePopover() {
  const { locale, setLocale, messages } = useLocale();
  const [open, setOpen] = useState(false);
  const current = getLocaleMeta(locale);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={messages.auth.languageLabel}
            className="h-7 gap-1.5 rounded-md border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          />
        }
      >
        <Globe className="h-3.5 w-3.5 text-zinc-500 dark:text-neutral-400" strokeWidth={1.75} />
        <span className="font-mono text-xs font-semibold">{current.shortCode}</span>
        <ChevronDown
          className="h-3.5 w-3.5 text-zinc-400 dark:text-neutral-500"
          strokeWidth={1.75}
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-44 rounded-md border border-zinc-200 bg-white p-1.5 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="flex flex-col gap-0.5">
          {SUPPORTED_LOCALES.map((item) => {
            const active = item.code === locale;
            return (
              <button
                key={item.code}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setLocale(item.code);
                  setOpen(false);
                }}
                className={`flex h-8 w-full items-center justify-between gap-2 rounded px-2 text-left text-xs transition-colors duration-100 ${
                  active
                    ? "bg-blue-50/70 font-semibold text-[#0a4c95] dark:bg-blue-950/50 dark:text-blue-300"
                    : "font-medium text-zinc-700 hover:bg-zinc-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <LanguageFlag flag={item.flag} />
                  <span className="truncate">{item.nativeLabel}</span>
                </span>
                {active && (
                  <Check
                    className="h-3.5 w-3.5 shrink-0 text-[#0a4c95] dark:text-blue-400"
                    strokeWidth={2.25}
                  />
                )}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
