import { Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { formatMessage, useLocale } from "@/lib/i18n";

interface RemoveMemberDialogProps {
  displayName: string;
  username: string;
  teamName: string;
  isBusy: boolean;
  onConfirm: () => void;
}

export function RemoveMemberDialog({
  displayName,
  username,
  teamName,
  isBusy,
  onConfirm,
}: RemoveMemberDialogProps) {
  const { messages } = useLocale();
  const t = messages.team;
  const tm = messages.teamsPage.members;

  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={isBusy}
            aria-label={t.removeMember}
            className="h-8 w-8 rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:text-neutral-500 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
          />
        }
      >
        <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{tm.removeConfirmTitle}</AlertDialogTitle>
          <AlertDialogDescription>
            {formatMessage(tm.removeConfirmBody, {
              displayName,
              username,
              teamName,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="bg-rose-600 text-white hover:bg-rose-700"
          >
            {t.removeMember}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
