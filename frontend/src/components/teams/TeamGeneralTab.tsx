import { Loader2, Plus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { TeamDangerZoneCard } from "@/components/teams/TeamDangerZoneCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useLocale } from "@/lib/i18n";
import type { TeamMemberSummary, TeamSummary } from "@/types/rovon";

interface TeamGeneralTabProps {
  team: TeamSummary;
  members: TeamMemberSummary[];
  datasetCount: number;
  currentUserId: string;
  isBusy: boolean;
  onRenameTeam: (newName: string) => Promise<void>;
  onUpdateAutoLock: (enabled: boolean) => Promise<void>;
  onCreateTeam: (name: string) => Promise<void>;
  onTransferOwnership: (targetUserId: string) => Promise<void>;
  onLeaveTeam: () => Promise<void>;
  onDeleteTeam: () => Promise<void>;
}

export function TeamGeneralTab({
  team,
  members,
  datasetCount,
  currentUserId,
  isBusy,
  onRenameTeam,
  onUpdateAutoLock,
  onCreateTeam,
  onTransferOwnership,
  onLeaveTeam,
  onDeleteTeam,
}: TeamGeneralTabProps) {
  const { messages } = useLocale();
  const t = messages.team;
  const tg = messages.teamsPage.general;

  const [renameInput, setRenameInput] = useState(team.name);
  const [newTeamInput, setNewTeamInput] = useState("");

  const isSystemTeam = team.is_personal || team.is_default;
  const canManageTeam = team.my_permissions.can_manage_team && !isSystemTeam;

  useEffect(() => {
    setRenameInput(team.name);
  }, [team.id, team.name]);

  const handleRenameSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = renameInput.trim();
    if (!cleaned || cleaned === team.name || !canManageTeam) {
      return;
    }
    await onRenameTeam(cleaned);
  };

  const handleCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = newTeamInput.trim();
    if (!cleaned) {
      return;
    }
    await onCreateTeam(cleaned);
    setNewTeamInput("");
  };

  return (
    <div className="max-w-3xl space-y-6">
      {/* Rename team */}
      <section className="rounded border border-neutral-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900">
        <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">{t.renameTeamTitle}</h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
          {isSystemTeam ? tg.renameSystemDesc : tg.renameSharedDesc}
        </p>

        <form onSubmit={(e) => void handleRenameSubmit(e)} className="mt-4 flex flex-wrap gap-2.5">
          <Input
            value={renameInput}
            onChange={(event) => setRenameInput(event.target.value)}
            disabled={isBusy || !canManageTeam}
            maxLength={80}
            className="h-10 max-w-sm flex-1 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
          />
          <Button
            type="submit"
            size="sm"
            disabled={
              isBusy ||
              !canManageTeam ||
              !renameInput.trim() ||
              renameInput.trim() === team.name
            }
            className="h-10 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            {isBusy && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" strokeWidth={1.75} />}
            <span>{t.renameTeamButton}</span>
          </Button>
        </form>
      </section>

      {/* Collaboration / Episode Auto-Lock (strictly hidden on Personal teams) */}
      {!team.is_personal && (
        <section className="rounded border border-neutral-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
              {tg.autoLockTitle}
            </h2>
            <Badge
              variant="outline"
              className={`rounded px-2 py-0.5 text-xs font-medium ${
                team.episode_auto_lock
                  ? "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200"
                  : "border-neutral-200 bg-neutral-50 text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
              }`}
            >
              {team.episode_auto_lock ? tg.autoLockEnabledBadge : tg.autoLockDisabledBadge}
            </Badge>
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {tg.autoLockDesc}
          </p>

          <label className="mt-4 flex cursor-pointer items-center justify-between gap-4 rounded border border-neutral-200 bg-neutral-50/60 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-950/50">
            <span className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
              {tg.autoLockToggleLabel}
            </span>
            <Switch
              checked={Boolean(team.episode_auto_lock)}
              disabled={isBusy || !team.my_permissions.can_manage_members}
              onCheckedChange={(checked) => void onUpdateAutoLock(checked)}
            />
          </label>
          {!team.my_permissions.can_manage_members && (
            <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">
              {tg.autoLockPermissionHint}
            </p>
          )}
        </section>
      )}

      {/* Create a new shared team */}
      <section className="rounded border border-neutral-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900">
        <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">{t.createTeamTitle}</h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
          {tg.createTeamDesc}
        </p>

        <form onSubmit={(e) => void handleCreateSubmit(e)} className="mt-4 flex flex-wrap gap-2.5">
          <Input
            value={newTeamInput}
            onChange={(event) => setNewTeamInput(event.target.value)}
            placeholder={t.createTeamPlaceholder}
            disabled={isBusy}
            maxLength={80}
            className="h-10 max-w-sm flex-1 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={isBusy || !newTeamInput.trim()}
            className="h-10 gap-1.5 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:bg-neutral-800"
          >
            <Plus className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
            <span>{isBusy ? t.creatingTeam : t.createTeamButton}</span>
          </Button>
        </form>
      </section>

      <TeamDangerZoneCard
        team={team}
        members={members}
        datasetCount={datasetCount}
        currentUserId={currentUserId}
        isBusy={isBusy}
        onTransferOwnership={onTransferOwnership}
        onLeaveTeam={onLeaveTeam}
        onDeleteTeam={onDeleteTeam}
      />
    </div>
  );
}
