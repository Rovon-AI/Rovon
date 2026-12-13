import { Camera, Loader2, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { AvatarCropDialog } from "@/components/settings/AvatarCropDialog";
import { UserAvatar } from "@/components/UserAvatar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  deleteProfileAvatar,
  updateProfile,
  uploadProfileAvatar,
} from "@/lib/api";
import {
  ALLOWED_AVATAR_MIME_TYPES,
  AVATAR_MAX_FILE_BYTES,
} from "@/lib/avatarCrop";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/rovon";

interface SettingsProfileSectionProps {
  authSession: AuthSession;
}

export function SettingsProfileSection({ authSession }: SettingsProfileSectionProps) {
  const { messages } = useLocale();
  const { updateAuthSession } = useAppSession();
  const p = messages.settings.profile;

  const [displayName, setDisplayName] = useState(authSession.user.display_name);
  const [email, setEmail] = useState(authSession.user.email ?? "");
  const [showEmailToTeam, setShowEmailToTeam] = useState(
    Boolean(authSession.user.email && authSession.user.show_email_to_team),
  );

  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [isUpdatingAvatar, setIsUpdatingAvatar] = useState(false);
  const [successMessage, setSuccessMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  const [cropFile, setCropFile] = useState<File | null>(null);
  const [isCropDialogOpen, setIsCropDialogOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDisplayName(authSession.user.display_name);
    setEmail(authSession.user.email ?? "");
    setShowEmailToTeam(Boolean(authSession.user.email && authSession.user.show_email_to_team));
  }, [
    authSession.user.display_name,
    authSession.user.email,
    authSession.user.show_email_to_team,
  ]);

  const trimmedEmail = email.trim();
  const hasEmail = trimmedEmail.length > 0;

  const handleEmailChange = (nextValue: string) => {
    setEmail(nextValue);
    if (!nextValue.trim()) {
      setShowEmailToTeam(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSuccessMessage("");
    setErrorMessage("");

    const cleanedDisplayName = displayName.trim();
    if (!cleanedDisplayName) {
      setErrorMessage(p.displayNameRequiredError);
      return;
    }

    setIsSavingProfile(true);
    try {
      const updated = await updateProfile({
        display_name: cleanedDisplayName,
        email: trimmedEmail || null,
        show_email_to_team: hasEmail ? showEmailToTeam : false,
      });
      updateAuthSession(updated);
      setSuccessMessage(p.savedSuccess);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleSelectAvatarFile = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!selected) {
      return;
    }

    setSuccessMessage("");
    setErrorMessage("");

    if (!ALLOWED_AVATAR_MIME_TYPES.has(selected.type)) {
      setErrorMessage(p.invalidFileTypeError);
      return;
    }
    if (selected.size > AVATAR_MAX_FILE_BYTES) {
      setErrorMessage(p.fileTooLargeError);
      return;
    }

    setCropFile(selected);
    setIsCropDialogOpen(true);
  };

  const handleConfirmCroppedAvatar = async (blob: Blob) => {
    setIsUpdatingAvatar(true);
    setSuccessMessage("");
    setErrorMessage("");
    try {
      const ext = blob.type === "image/png" ? "png" : "webp";
      const updated = await uploadProfileAvatar(blob, `avatar.${ext}`);
      updateAuthSession(updated);
      setIsCropDialogOpen(false);
      setCropFile(null);
      setSuccessMessage(p.avatarSavedSuccess);
    } finally {
      setIsUpdatingAvatar(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setIsUpdatingAvatar(true);
    setSuccessMessage("");
    setErrorMessage("");
    try {
      const updated = await deleteProfileAvatar();
      updateAuthSession(updated);
      setSuccessMessage(p.avatarRemovedSuccess);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsUpdatingAvatar(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
          {p.title}
        </h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{p.description}</p>
      </div>

      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_240px]"
      >
        <div className="space-y-5">
          <div className="space-y-1.5">
            <label
              htmlFor="settings-display-name"
              className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {p.displayNameLabel}
            </label>
            <Input
              id="settings-display-name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              maxLength={64}
              disabled={isSavingProfile}
              className="h-10 max-w-md rounded border-neutral-300 bg-white text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <p className="text-xs text-neutral-500 dark:text-neutral-400">{p.displayNameHint}</p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="settings-email"
              className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {p.emailLabel}
            </label>
            <Input
              id="settings-email"
              type="email"
              value={email}
              onChange={(event) => handleEmailChange(event.target.value)}
              maxLength={254}
              disabled={isSavingProfile}
              placeholder="you@example.com"
              className="h-10 max-w-md rounded border-neutral-300 bg-white text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <p className="text-xs text-neutral-500 dark:text-neutral-400">{p.emailHint}</p>
          </div>

          <div className="max-w-md rounded border border-neutral-200 bg-neutral-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
            <label className="flex cursor-pointer items-start justify-between gap-4">
              <div className="min-w-0">
                <span className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                  {p.showEmailToTeamLabel}
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                  {p.showEmailToTeamHint}
                </span>
              </div>
              <Switch
                aria-label={p.showEmailToTeamLabel}
                checked={hasEmail && showEmailToTeam}
                disabled={!hasEmail || isSavingProfile}
                onCheckedChange={(checked) => setShowEmailToTeam(Boolean(checked))}
                className="mt-0.5 shrink-0"
              />
            </label>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="max-w-md rounded border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
            >
              {errorMessage}
            </div>
          )}

          {successMessage && (
            <div
              role="status"
              className="max-w-md rounded border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-800 dark:border-emerald-900/80 dark:bg-emerald-950/50 dark:text-emerald-300"
            >
              {successMessage}
            </div>
          )}

          <div className="pt-1">
            <Button
              type="submit"
              size="sm"
              disabled={isSavingProfile}
              className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isSavingProfile && (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
              )}
              <span>{isSavingProfile ? p.savingButton : p.submitButton}</span>
            </Button>
          </div>
        </div>

        {/* Circular avatar column */}
        <div className="space-y-3">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {p.avatarLabel}
          </div>
          <div className="flex flex-col items-start gap-3">
            <UserAvatar
              displayName={authSession.user.display_name}
              username={authSession.user.username}
              avatarUrl={authSession.user.avatar_url}
              size="xl"
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleSelectAvatarFile}
              className="hidden"
              aria-label={p.changeAvatarButton}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isUpdatingAvatar}
                onClick={() => fileInputRef.current?.click()}
                className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
              >
                <Camera className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                <span>{p.changeAvatarButton}</span>
              </Button>

              {authSession.user.avatar_url && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isUpdatingAvatar}
                  onClick={() => void handleRemoveAvatar()}
                  className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/50"
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{p.removeAvatarButton}</span>
                </Button>
              )}
            </div>
            <p className="text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
              {p.avatarHint}
            </p>
          </div>
        </div>
      </form>

      <AvatarCropDialog
        open={isCropDialogOpen}
        file={cropFile}
        isSaving={isUpdatingAvatar}
        onOpenChange={(nextOpen) => {
          setIsCropDialogOpen(nextOpen);
          if (!nextOpen) {
            setCropFile(null);
          }
        }}
        onConfirm={handleConfirmCroppedAvatar}
      />
    </div>
  );
}
