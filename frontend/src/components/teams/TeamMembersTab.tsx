"use client";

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
import { ASSIGNABLE_ROLES, formatIsoDate } from "@/components/teams/teamPermissions";
import { useLocale } from "@/lib/i18n";
import type {
  AssignableTeamRole,
  OverridablePermissionKey,
  TeamMemberSummary,
  TeamSummary,
} from "@/types/ticklab";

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
  const { locale, messages } = useLocale();
  const t = messages.team;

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
        <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3 text-xs text-zinc-600">
          {t.personalReadonlyNotice}
        </div>
      )}

      {/* Invitation & Direct Add Area */}
      {canManageMembers && (
        <div className="rounded-lg border border-zinc-200 bg-zinc-50/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900">{t.addMemberTitle}</h2>
              <p className="mt-0.5 text-xs text-zinc-500">
                {locale === "ja"
                  ? "既存の TickLab ユーザー名を指定してチームへ追加します。"
                  : "Add an existing TickLab user directly by username."}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setInviteNotice(
                  locale === "ja"
                    ? "招待リンク発行 API は次期フェーズで実装予定です。現在は左のフォームからユーザー名で直接追加できます。"
                    : "Invite link generation API is planned for a follow-up phase. Add existing users directly by username for now.",
                )
              }
              className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
            >
              <Link2 className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
              <span>{locale === "ja" ? "招待リンクを発行" : "Issue Invite Link"}</span>
            </Button>
          </div>

          <form onSubmit={(e) => void handleSubmitAdd(e)} className="mt-3 flex flex-wrap gap-2">
            <Input
              value={usernameInput}
              onChange={(event) => setUsernameInput(event.target.value)}
              placeholder={t.usernamePlaceholder}
              disabled={isBusy}
              className="h-9 min-w-[200px] flex-1 rounded-md border-zinc-200 bg-white text-[13px]"
            />
            <select
              aria-label="Member role"
              value={roleInput}
              disabled={isBusy}
              onChange={(event) => setRoleInput(event.target.value as AssignableTeamRole)}
              className="h-9 rounded-md border border-zinc-200 bg-white px-3 text-[13px] font-medium text-zinc-800 outline-none focus:border-blue-600"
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
              className="h-9 gap-1.5 rounded-md bg-blue-600 px-3.5 text-[13px] font-medium text-white hover:bg-blue-700"
            >
              {isBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
              ) : (
                <UserPlus className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
              <span>{t.addMemberButton}</span>
            </Button>
          </form>

          {inviteNotice && (
            <div className="mt-2.5 rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-600">
              {inviteNotice}
            </div>
          )}
        </div>
      )}

      {/* Member list table */}
      <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        <table className="w-full border-collapse text-left text-[13px]">
          <thead className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            <tr>
              <th className="px-4 py-2.5">
                {locale === "ja" ? "ユーザー" : "User"}
              </th>
              <th className="px-4 py-2.5">
                {locale === "ja" ? "ロール" : "Role"}
              </th>
              <th className="px-4 py-2.5">
                {locale === "ja" ? "参加日" : "Joined"}
              </th>
              <th className="px-4 py-2.5 text-right">
                {locale === "ja" ? "操作" : "Actions"}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {members.map((member) => {
              const isSelf = member.user_id === currentUserId;
              const isTargetOwner = member.role === "owner";
              const canEditRow =
                canManageMembers && !isTargetOwner && (isOwnerActor || member.role !== "admin");
              const overrideCount = Object.keys(member.custom_permissions ?? {}).length;

              return (
                <tr key={member.user_id} className="transition-colors duration-100 hover:bg-zinc-50/70">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-zinc-900">{member.display_name}</span>
                      <span className="font-mono text-xs text-zinc-500">@{member.username}</span>
                      {isSelf && (
                        <Badge
                          variant="outline"
                          className="h-5 rounded-md border-zinc-200 bg-zinc-50 px-1.5 text-[10px] font-medium text-zinc-600"
                        >
                          {locale === "ja" ? "あなた" : "You"}
                        </Badge>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3">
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
                          className="h-8 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-800 outline-none focus:border-blue-600"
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
                          className={`rounded-md px-2 py-0.5 text-xs font-medium ${
                            isTargetOwner
                              ? "border-blue-200 bg-blue-50 text-blue-700"
                              : "border-zinc-200 bg-zinc-50 text-zinc-700"
                          }`}
                        >
                          {roleLabel(member.role)}
                        </Badge>
                      )}

                      {overrideCount > 0 && (
                        <span className="rounded-sm border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 tabular-nums">
                          +{overrideCount} {locale === "ja" ? "上書き" : "overrides"}
                        </span>
                      )}
                    </div>
                  </td>

                  <td className="px-4 py-3 font-mono text-xs text-zinc-500 tabular-nums">
                    {formatIsoDate(member.joined_at)}
                  </td>

                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setDrawerMember(member)}
                        className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
                        <span>{locale === "ja" ? "権限詳細" : "Permissions"}</span>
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
                                className="h-8 w-8 rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
                              />
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>
                                {locale === "ja" ? "メンバーを削除しますか？" : "Remove member?"}
                              </AlertDialogTitle>
                              <AlertDialogDescription>
                                {locale === "ja"
                                  ? `${member.display_name} (@${member.username}) を「${team.name}」から削除します。削除後、このチームのデータセットにはアクセスできなくなります。`
                                  : `Remove ${member.display_name} (@${member.username}) from ${team.name}? They will immediately lose access to datasets in this team.`}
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
