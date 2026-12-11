"use client";

import { Loader2, Shield, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  ASSIGNABLE_ROLES,
  computePermissionOverrides,
  extractOverridableFlags,
  OVERRIDABLE_PERMISSION_KEYS,
  ROLE_DEFAULT_FLAGS,
} from "@/components/teams/teamPermissions";
import { useLocale } from "@/lib/i18n";
import type {
  AssignableTeamRole,
  OverridablePermissionKey,
  TeamMemberSummary,
} from "@/types/ticklab";

interface MemberPermissionDrawerProps {
  member: TeamMemberSummary | null;
  canManage: boolean;
  isOwnerActor: boolean;
  isSaving: boolean;
  onClose: () => void;
  onSave: (
    userId: string,
    role: AssignableTeamRole,
    customPermissions: Partial<Record<OverridablePermissionKey, boolean>> | null,
  ) => Promise<void>;
}

export function MemberPermissionDrawer({
  member,
  canManage,
  isOwnerActor,
  isSaving,
  onClose,
  onSave,
}: MemberPermissionDrawerProps) {
  const { locale, messages } = useLocale();
  const t = messages.team;

  const [roleDraft, setRoleDraft] = useState<AssignableTeamRole>("viewer");
  const [flagsDraft, setFlagsDraft] = useState<Record<OverridablePermissionKey, boolean>>(
    ROLE_DEFAULT_FLAGS.viewer,
  );

  useEffect(() => {
    if (!member) {
      return;
    }
    const baseRole: AssignableTeamRole = member.role === "owner" ? "admin" : member.role;
    setRoleDraft(baseRole);
    setFlagsDraft(extractOverridableFlags(member.effective_permissions));
  }, [member]);

  useEffect(() => {
    if (!member) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [member, onClose]);

  if (!member) {
    return null;
  }

  const isTargetOwner = member.role === "owner";
  const canEditTarget =
    canManage && !isTargetOwner && (isOwnerActor || member.role !== "admin");

  const permLabels: Record<OverridablePermissionKey, { title: string; desc: string }> =
    locale === "ja"
      ? {
          can_edit: {
            title: t.permEdit,
            desc: "エピソードの Trim・Split・Merge・Task 変更・削除を実行できます。",
          },
          can_import: {
            title: t.permImport,
            desc: "ZIP アップロード・ローカルインポート・再スキャンを実行できます。",
          },
          can_export: {
            title: t.permExport,
            desc: "キュレーション済みデータセットの ZIP エクスポートを実行できます。",
          },
          can_delete_dataset: {
            title: t.permDeleteDataset,
            desc: "チームに所属するデータセットを安全削除できます。",
          },
          can_move_dataset: {
            title: t.permMoveDataset,
            desc: "権限のある他チームへデータセットを移動できます。",
          },
          can_manage_members: {
            title: t.permManageMembers,
            desc: "メンバーの追加・ロール変更・個別権限設定・削除を行えます。",
          },
        }
      : {
          can_edit: {
            title: t.permEdit,
            desc: "Trim, split, merge, edit task text, and soft-delete episodes.",
          },
          can_import: {
            title: t.permImport,
            desc: "Import datasets via ZIP or local path and trigger rescans.",
          },
          can_export: {
            title: t.permExport,
            desc: "Start and download curated ZIP exports.",
          },
          can_delete_dataset: {
            title: t.permDeleteDataset,
            desc: "Safely delete datasets from this team workspace.",
          },
          can_move_dataset: {
            title: t.permMoveDataset,
            desc: "Move datasets into another team with import access.",
          },
          can_manage_members: {
            title: t.permManageMembers,
            desc: "Add members, update roles, edit permission overrides, and remove members.",
          },
        };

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

  const handleRoleChange = (nextRole: AssignableTeamRole) => {
    setRoleDraft(nextRole);
    if (nextRole !== "custom") {
      setFlagsDraft({ ...ROLE_DEFAULT_FLAGS[nextRole] });
    }
  };

  const handleSubmit = async () => {
    if (!canEditTarget) {
      return;
    }
    const overrides = computePermissionOverrides(roleDraft, flagsDraft);
    await onSave(member.user_id, roleDraft, overrides);
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="Close permission drawer"
        onClick={onClose}
        className="fixed inset-0 bg-zinc-900/25 dark:bg-black/60"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label={locale === "ja" ? "メンバー権限詳細" : "Member permission details"}
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-zinc-200 bg-white shadow-lg dark:border-neutral-800 dark:bg-neutral-900"
      >
        {/* Drawer header */}
        <div className="flex items-start justify-between gap-3 border-b border-neutral-200 px-6 py-4 dark:border-neutral-800">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                {locale === "ja" ? "個別権限の設定" : "Permission Details"}
              </h2>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                {member.display_name}
              </span>
              <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400">@{member.username}</span>
              <Badge
                variant="outline"
                className="rounded border-neutral-300 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200"
              >
                {roleLabel(member.role)}
              </Badge>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Close"
            className="h-8 w-8 rounded-md text-zinc-500 hover:bg-zinc-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </Button>
        </div>

        {/* Drawer body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {isTargetOwner ? (
            <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3.5 text-xs leading-relaxed text-zinc-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              {locale === "ja"
                ? "チームオーナーはすべての権限を常時保持します。権限を変更するには一般設定タブからオーナー権限を移譲してください。"
                : "The team owner always retains all permissions. Transfer ownership in General settings to change this member's permissions."}
            </div>
          ) : (
            <div className="space-y-1.5">
              <label
                htmlFor="drawer-base-role"
                className="block text-xs font-medium text-zinc-700 dark:text-neutral-300"
              >
                {locale === "ja" ? "ベースロール" : "Base Role"}
              </label>
              <select
                id="drawer-base-role"
                value={roleDraft}
                disabled={!canEditTarget || isSaving}
                onChange={(event) => handleRoleChange(event.target.value as AssignableTeamRole)}
                className="h-9 w-full rounded-md border border-zinc-200 bg-white px-3 text-sm text-zinc-900 outline-none focus:border-blue-600 disabled:bg-zinc-50 disabled:text-zinc-400 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-blue-500 dark:disabled:bg-neutral-900 dark:disabled:text-neutral-500"
              >
                {ASSIGNABLE_ROLES.filter((role) => isOwnerActor || role !== "admin").map(
                  (role) => (
                    <option key={role} value={role}>
                      {roleLabel(role)}
                    </option>
                  ),
                )}
              </select>
            </div>
          )}

          <div className="space-y-2.5">
            <div className="text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-neutral-400">
              {t.customPermissionsLabel}
            </div>
            <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
              {OVERRIDABLE_PERMISSION_KEYS.map((key) => {
                const checked = isTargetOwner ? true : flagsDraft[key];
                const info = permLabels[key];
                return (
                  <label
                    key={key}
                    className={`flex items-start justify-between gap-4 px-4 py-3.5 ${
                      canEditTarget ? "cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-900" : "opacity-75"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">{info.title}</div>
                      <p className="mt-0.5 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">{info.desc}</p>
                    </div>
                    <Switch
                      checked={checked}
                      disabled={!canEditTarget || isSaving}
                      onCheckedChange={(val) =>
                        setFlagsDraft((prev) => ({ ...prev, [key]: Boolean(val) }))
                      }
                      className="mt-0.5 shrink-0"
                    />
                  </label>
                );
              })}
            </div>
          </div>
        </div>

        {/* Drawer footer */}
        <div className="flex items-center justify-end gap-2 border-t border-neutral-200 bg-neutral-50 px-6 py-3.5 dark:border-neutral-800 dark:bg-neutral-950">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={isSaving}
            className="h-9 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            {t.cancel}
          </Button>
          {canEditTarget && (
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={() => void handleSubmit()}
              className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />}
              <span>{t.savePermissions}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
