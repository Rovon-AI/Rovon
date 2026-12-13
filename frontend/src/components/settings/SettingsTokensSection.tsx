"use client";

import { KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";

export function SettingsTokensSection() {
  const { messages } = useLocale();
  const tk = messages.settings.tokens;
  const [notice, setNotice] = useState("");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {tk.title}
            </h2>
            <UnimplementedBadge />
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{tk.description}</p>
        </div>

        <Button
          type="button"
          size="sm"
          onClick={() => setNotice(tk.generateNotice)}
          className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
        >
          <Plus className="h-4 w-4" strokeWidth={1.75} />
          <span>{tk.generateButton}</span>
        </Button>
      </div>

      {notice && (
        <div className="rounded border border-neutral-300 bg-neutral-50 px-4 py-3 text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
          {notice}
        </div>
      )}

      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="px-5 py-3">{tk.colNote}</th>
              <th className="px-4 py-3">{tk.colScopes}</th>
              <th className="px-4 py-3">{tk.colLastUsed}</th>
              <th className="px-4 py-3">{tk.colExpiration}</th>
              <th className="px-5 py-3 text-right">{tk.colAction}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colSpan={5} className="px-6 py-12 text-center">
                <div className="mx-auto flex max-w-md flex-col items-center">
                  <KeyRound className="mb-3 h-6 w-6 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
                  <p className="text-base font-semibold text-neutral-950 dark:text-neutral-100">
                    {tk.emptyTitle}
                  </p>
                  <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                    {tk.emptyDesc}
                  </p>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
