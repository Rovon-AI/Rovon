import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Loader2,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { deleteHfToken, fetchHfTokenStatus, saveHfToken } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { HuggingFaceTokenStatus } from "@/types/rovon";

export function SettingsIntegrationsSection() {
  const { messages } = useLocale();
  const t = messages.settings.integrations;

  const [status, setStatus] = useState<HuggingFaceTokenStatus | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [tokenInput, setTokenInput] = useState<string>("");
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isRemoving, setIsRemoving] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [successMessage, setSuccessMessage] = useState<string>("");

  const loadStatus = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage("");
    try {
      const next = await fetchHfTokenStatus();
      setStatus(next);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t.hfLoadError);
    } finally {
      setIsLoading(false);
    }
  }, [t.hfLoadError]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setErrorMessage(t.hfTokenRequiredError);
      return;
    }
    setIsSaving(true);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const updated = await saveHfToken(trimmed);
      setStatus(updated);
      setTokenInput("");
      setSuccessMessage(t.hfSavedSuccess);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t.hfLoadError);
    } finally {
      setIsSaving(false);
    }
  };

  const handleRemove = async () => {
    setIsRemoving(true);
    setErrorMessage("");
    setSuccessMessage("");
    try {
      const updated = await deleteHfToken();
      setStatus(updated);
      setSuccessMessage(t.hfRemovedSuccess);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t.hfLoadError);
    } finally {
      setIsRemoving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
          {t.title}
        </h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{t.description}</p>
      </div>

      <section className="rounded border border-neutral-200 bg-white p-5 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded border border-neutral-200 bg-neutral-50 text-amber-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-amber-400">
              <KeyRound className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-neutral-950 dark:text-neutral-50">
                {t.hfTitle}
              </h3>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {t.hfDescription}
              </p>
            </div>
          </div>

          {!isLoading && status && (
            <Badge
              variant="outline"
              className={
                status.needs_reconfiguration
                  ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200"
                  : status.configured
                    ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200"
                    : "border-neutral-200 bg-neutral-50 text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
              }
            >
              {status.needs_reconfiguration
                ? t.hfStatusReconfigure
                : status.configured
                  ? t.hfStatusConnected
                  : t.hfStatusNotConfigured}
            </Badge>
          )}
        </div>

        {isLoading ? (
          <div className="mt-5 flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading...</span>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            {status && (status.configured || status.needs_reconfiguration) && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-neutral-200 bg-neutral-50 px-3.5 py-2.5 text-xs dark:border-neutral-800 dark:bg-neutral-950">
                <div className="flex flex-wrap items-center gap-4">
                  {status.hf_username && (
                    <div>
                      <span className="text-neutral-500 dark:text-neutral-400">
                        {t.hfUsernameLabel}:{" "}
                      </span>
                      <span className="font-mono font-semibold text-neutral-900 dark:text-neutral-100">
                        @{status.hf_username}
                      </span>
                    </div>
                  )}
                  {status.token_hint && (
                    <div>
                      <span className="text-neutral-500 dark:text-neutral-400">
                        {t.hfHintLabel}:{" "}
                      </span>
                      <span className="font-mono text-neutral-800 dark:text-neutral-200">
                        {status.token_hint}
                      </span>
                    </div>
                  )}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isRemoving || isSaving}
                  onClick={() => void handleRemove()}
                  className="h-7 gap-1.5 border-rose-200 bg-white px-2.5 text-xs text-rose-700 hover:bg-rose-50 dark:border-rose-900/70 dark:bg-neutral-900 dark:text-rose-300 dark:hover:bg-rose-950/50"
                >
                  {isRemoving ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Trash2 className="h-3 w-3" />
                  )}
                  <span>{isRemoving ? t.hfRemovingButton : t.hfRemoveButton}</span>
                </Button>
              </div>
            )}

            {status?.env_fallback_available && !status.configured && (
              <p className="text-xs text-neutral-600 dark:text-neutral-400">
                {t.hfStatusEnvFallback}
              </p>
            )}

            <form onSubmit={handleSave} className="space-y-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="rovon-hf-token-input"
                  className="block text-xs font-medium text-neutral-700 dark:text-neutral-300"
                >
                  {t.hfTokenLabel}
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="rovon-hf-token-input"
                    type="password"
                    autoComplete="off"
                    value={tokenInput}
                    disabled={isSaving || isRemoving}
                    onChange={(event) => setTokenInput(event.target.value)}
                    placeholder={t.hfTokenPlaceholder}
                    className="h-8 flex-1 border-neutral-200 bg-neutral-50 font-mono text-xs text-neutral-900 placeholder:text-neutral-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={isSaving || isRemoving || !tokenInput.trim()}
                    className="h-8 shrink-0 bg-[#0a4c95] px-3 text-xs text-white hover:bg-[#083c76] dark:bg-blue-600 dark:hover:bg-blue-500"
                  >
                    {isSaving ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>{t.hfSavingButton}</span>
                      </>
                    ) : (
                      <span>{t.hfSaveButton}</span>
                    )}
                  </Button>
                </div>
                <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                  {t.hfTokenHelp}
                </p>
              </div>
            </form>

            <div className="flex items-start gap-2 rounded border border-neutral-200 bg-neutral-50/70 px-3 py-2 text-[11px] text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950/60 dark:text-neutral-400">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>{t.hfEncryptionNote}</span>
            </div>

            {errorMessage && (
              <div className="flex items-start gap-2 rounded border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            {successMessage && (
              <div className="flex items-start gap-2 rounded border border-emerald-200 bg-emerald-50 p-2.5 text-xs text-emerald-800 dark:border-emerald-900/80 dark:bg-emerald-950/50 dark:text-emerald-300">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{successMessage}</span>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
