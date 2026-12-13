import { Link2, Loader2, SlidersHorizontal, Trash2, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MemberPermissionDrawer } from "@/components/teams/MemberPermissionDrawer";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { UserAvatar } from "@/components/UserAvatar";
import { ASSIGNABLE_ROLES, formatIsoDate } from "@/components/teams/teamPermissions";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  AssignableTeamRole,
  OverridablePermissionKey,
  TeamMemberSummary,
  TeamSummary,
} from "@/types/rovon";

interface TeamMembersTabProps {
  team: TeamSummary;
  members: TeamMemberSummary[];
  currentUserId: string;
  isBusy: boolean;
  onAddMember: (username: string, role: AssignableTeamRole) => Promise<void>;
  onUpdateMember: (
    userId: string,
    role: AssignableTeamRole,
    customPermissions: Partial<Record<OverridablePermissionKey, boolean>> | null,
  ) => Promise<void>;
  onRemoveMember: (userId: string) => Promise<void>;
}

export function TeamMembersTab({
  team,
  members,
  currentUserId,
  isBusy,
  onAddMember,
  onUpdateMember,
  onRemoveMember,
}: TeamMembersTabProps) {
  const { messages } = useLocale();
  const t = messages.team;
  const tm = messages.teamsPage.members;

  const [usernameInput, setUsernameInput] = useState("");
  const [roleInput, setRoleInput] = useState<AssignableTeamRole>("editor");
  const [inviteNotice, setInviteNotice] = useState("");
  const [drawerMember, setDrawerMember] = useState<TeamMemberSummary | null>(null);

  const canManageMembers = team.my_permissions.can_manage_members && !team.is_personal;
  const isOwnerActor = team.my_role === "owner";

  const roleLabel = (role: string): string => {
    switch (role) {
      case "owner":
        return t.roleOwner;
      case "admin":
        return t.roleAdmin;
      case "editor":
        return t.roleEditor;
      case "viewer":
        return t.roleViewer;
      default:
        return t.roleCustom;
    }
  };

  const handleSubmitAdd = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = usernameInput.trim();
    if (!cleaned || !canManageMembers) {
      return;
    }
    await onAddMember(cleaned, roleInput);
    setUsernameInput("");
  };

  const handleInlineRoleChange = async (member: TeamMemberSummary, nextRole: AssignableTeamRole) => {
    await onUpdateMember(member.user_id, nextRole, null);
  };

  return (
    <div className="space-y-5">
      {team.is_personal && (
        <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-xs text-zinc-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
          {t.personalReadonlyNotice}
        </div>
      )}

      {/* Invitation & Direct Add Area */}
      {canManageMembers && (
        <div className="rounded border border-neutral-200 bg-neutral-50 p-5 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">{t.addMemberTitle}</h2>
              <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
                {tm.addSubtitle}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setInviteNotice(tm.inviteNotice)}
              className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <Link2 className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{tm.issueInviteButton}</span>
              <UnimplementedBadge compact />
            </Button>
          </div>

          <form onSubmit={(e) => void handleSubmitAdd(e)} className="mt-4 flex flex-wrap gap-2.5">
            <Input
              value={usernameInput}
              onChange={(event) => setUsernameInput(event.target.value)}
              placeholder={t.usernamePlaceholder}
              disabled={isBusy}
              className="h-10 min-w-[220px] flex-1 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
            />
            <select
              aria-label="Member role"
              value={roleInput}
              disabled={isBusy}
              onChange={(event) => setRoleInput(event.target.value as AssignableTeamRole)}
              className="h-10 rounded border border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-900 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-blue-500"
            >
              {ASSIGNABLE_ROLES.filter((r) => isOwnerActor || r !== "admin").map((role) => (
                <option key={role} value={role}>
                  {roleLabel(role)}
                </option>
              ))}
            </select>
            <Button
              type="submit"
              size="sm"
              disabled={isBusy || !usernameInput.trim()}
              className="h-10 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
              ) : (
                <UserPlus className="h-4 w-4" strokeWidth={1.75} />
              )}
              <span>{t.addMemberButton}</span>
            </Button>
          </form>

          {inviteNotice && (
            <div className="mt-3 rounded border border-neutral-200 bg-white px-3.5 py-2.5 text-sm text-neutral-700 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-300">
              {inviteNotice}
            </div>
          )}
        </div>
      )}

      {/* Member list table */}
      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="px-5 py-3">{tm.colUser}</th>
              <th className="px-4 py-3">{tm.colRole}</th>
              <th className="px-4 py-3">{tm.colJoined}</th>
              <th className="px-5 py-3 text-right">{tm.colActions}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {members.map((member) => {
              const isSelf = member.user_id === currentUserId;
              const isTargetOwner = member.role === "owner";
              const canEditRow =
                canManageMembers && !isTargetOwner && (isOwnerActor || member.role !== "admin");
              const overrideCount = Object.keys(member.custom_permissions ?? {}).length;

              return (
                <tr key={member.user_id} className="transition-colors duration-100 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
                  <td className="px-5 py-3.5">
                    <div className="flex items-center gap-3">
                      <UserAvatar
                        displayName={member.display_name}
                        username={member.username}
                        avatarUrl={member.avatar_url}
                        size="sm"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[15px] font-semibold text-neutral-950 dark:text-neutral-100">
                            {member.display_name}
                          </span>
                          <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                            @{member.username}
                          </span>
                          {isSelf && (
                            <Badge
                              variant="outline"
                              className="h-5 rounded border-neutral-300 bg-neutral-50 px-1.5 text-[11px] font-semibold text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                            >
                              {tm.youBadge}
                            </Badge>
                          )}
                        </div>
                        {member.email && (
                          <div className="truncate text-xs text-neutral-500 dark:text-neutral-400">
                            {member.email}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>

                  <td className="px-4 py-3.5">
                    <div className="flex items-center gap-2">
                      {canEditRow ? (
                        <select
                          aria-label={`Role for ${member.username}`}
                          value={member.role}
                          disabled={isBusy}
                          onChange={(event) =>
                            void handleInlineRoleChange(
                              member,
                              event.target.value as AssignableTeamRole,
                            )
                          }
                          className="h-8 rounded border border-neutral-300 bg-white px-2.5 text-sm font-medium text-neutral-900 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-blue-500"
                        >
                          {ASSIGNABLE_ROLES.filter((r) => isOwnerActor || r !== "admin").map(
                            (role) => (
                              <option key={role} value={role}>
                                {roleLabel(role)}
                              </option>
                            ),
                          )}
                        </select>
                      ) : (
                        <Badge
                          variant="outline"
                          className={`rounded px-2.5 py-0.5 text-xs font-semibold ${
                            isTargetOwner
                              ? "border-blue-200 bg-blue-50 text-[#0a4c95] dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300"
                              : "border-neutral-300 bg-neutral-50 text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
                          }`}
                        >
                          {roleLabel(member.role)}
                        </Badge>
                      )}

                      {overrideCount > 0 && (
                        <span className="rounded border border-neutral-200 bg-neutral-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-neutral-600 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                          +{overrideCount} {tm.overridesSuffix}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3.5 font-mono text-[13px] text-neutral-600 tabular-nums dark:text-neutral-400">
                    {formatIsoDate(member.joined_at)}
                  </td>

                  <td className="px-5 py-3.5 text-right">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setDrawerMember(member)}
                        className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5 text-neutral-600 dark:text-neutral-400" strokeWidth={1.75} />
                        <span>{tm.permissionsButton}</span>
                      </Button>

                      {canEditRow && !isSelf && (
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
                                  displayName: member.display_name,
                                  username: member.username,
                                  teamName: team.name,
                                })}
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                              <AlertDialogAction
                                onClick={() => void onRemoveMember(member.user_id)}
                                className="bg-rose-600 text-white hover:bg-rose-700"
                              >
                                {t.removeMember}
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Slide-over drawer for 6 granular permission switches */}
      <MemberPermissionDrawer
        member={drawerMember}
        canManage={canManageMembers}
        isOwnerActor={isOwnerActor}
        isSaving={isBusy}
        onClose={() => setDrawerMember(null)}
        onSave={async (userId, role, overrides) => {
          await onUpdateMember(userId, role, overrides);
          setDrawerMember(null);
        }}
      />
    </div>
  );
}
