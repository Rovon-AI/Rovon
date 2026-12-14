import { ArrowRight, Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError, RequestTimeoutError } from "@/lib/api";
import { translateAuthApiError, useLocale } from "@/lib/i18n";

interface ChangeUsernameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentUsername: string;
  nextUsername: string;
  isSubmitting: boolean;
  onConfirm: (currentPassword: string) => Promise<void>;
}

export function ChangeUsernameDialog({
  open,
  onOpenChange,
  currentUsername,
  nextUsername,
  isSubmitting,
  onConfirm,
}: ChangeUsernameDialogProps) {
  const { locale, messages } = useLocale();
  const d = messages.settings.changeUsernameDialog;

  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (!open) {
      setPassword("");
      setShowPassword(false);
      setErrorMessage("");
    }
  }, [open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (isSubmitting) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password.trim() || isSubmitting) {
      return;
    }
    setErrorMessage("");
    try {
      await onConfirm(password);
      onOpenChange(false);
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        setErrorMessage(d.timeoutError);
      } else if (error instanceof ApiError) {
        setErrorMessage(translateAuthApiError(error.message, locale));
      } else if (error instanceof Error && error.message) {
        setErrorMessage(translateAuthApiError(error.message, locale));
      } else {
        setErrorMessage(d.genericError);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent showCloseButton={!isSubmitting} className="sm:max-w-md">
        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
          <DialogHeader>
            <div className="flex items-center gap-2 text-[#0a4c95] dark:text-blue-400">
              <KeyRound className="h-5 w-5 shrink-0" strokeWidth={1.75} />
              <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                {d.title}
              </DialogTitle>
            </div>
            <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
              {d.description}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2.5 rounded-md border border-neutral-200 bg-neutral-50 p-3.5 text-xs dark:border-neutral-800 dark:bg-neutral-950">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-neutral-600 dark:text-neutral-400">
                {d.fromToLabel}
              </span>
              <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-neutral-950 dark:text-neutral-100">
                <span>@{currentUsername}</span>
                <ArrowRight className="h-3.5 w-3.5 text-neutral-400" strokeWidth={1.75} />
                <span className="text-[#0a4c95] dark:text-blue-400">@{nextUsername}</span>
              </span>
            </div>
            <ul className="list-disc space-y-1 pl-4 text-neutral-600 dark:text-neutral-400">
              <li>{d.noteSignInAndTeams}</li>
              <li>{d.noteKeepDisplayNameAndSessions}</li>
            </ul>
          </div>

          <div className="space-y-2">
            <label
              htmlFor="change-username-password"
              className="block text-xs font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {d.currentPasswordLabel}
            </label>
            <div className="relative">
              <Input
                id="change-username-password"
                type={showPassword ? "text" : "password"}
                value={password}
                disabled={isSubmitting}
                autoFocus
                autoComplete="current-password"
                placeholder={d.currentPasswordPlaceholder}
                onChange={(event) => {
                  setPassword(event.target.value);
                  if (errorMessage) {
                    setErrorMessage("");
                  }
                }}
                className="h-10 rounded border-neutral-300 bg-white pr-10 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
              <button
                type="button"
                tabIndex={-1}
                disabled={isSubmitting}
                onClick={() => setShowPassword((prev) => !prev)}
                aria-label={showPassword ? d.hidePasswordAria : d.showPasswordAria}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-neutral-400 hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" strokeWidth={1.75} />
                ) : (
                  <Eye className="h-4 w-4" strokeWidth={1.75} />
                )}
              </button>
            </div>
          </div>

          {errorMessage && (
            <p
              role="alert"
              className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
            >
              {errorMessage}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isSubmitting}
              onClick={() => handleOpenChange(false)}
              className="h-9 rounded border-neutral-300 bg-white px-3.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              {d.cancelButton}
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting || !password.trim()}
              className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-xs font-semibold text-white hover:bg-[#083c78] disabled:opacity-50 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />}
              <span>{isSubmitting ? d.submittingButton : d.confirmButton}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
