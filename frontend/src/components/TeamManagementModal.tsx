"use client";

import {
  AlertCircle,
  ArrowRightLeft,
  Crown,
  Loader2,
  LogOut,
  Plus,
  Shield,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  addTeamMember,
  createTeam,
  deleteDataset,
  deleteTeam,
  fetchTeamDetail,
  isAbortError,
  moveDatasetToTeam,
  removeTeamMember,
  transferTeamOwnership,
  updateTeam,
  updateTeamMember,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  AssignableTeamRole,
  DatasetSummary,
  OverridablePermissionKey,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamPermissions,
  TeamRole,
  TeamSummary,
} from "@/types/ticklab";

type ModalTab = "members" | "datasets" | "settings";

const OVERRIDABLE_KEYS: readonly OverridablePermissionKey[] = [
  "can_edit",
  "can_import",
  "can_export",
  "can_delete_dataset",
  "can_move_dataset",
  "can_manage_members",
];

const ROLE_DEFAULT_FLAGS: Record<
  AssignableTeamRole,
  Record<OverridablePermissionKey, boolean>
> = {
  admin: {
    can_edit: true,
    can_import: true,
    can_export: true,
    can_delete_dataset: true,
    can_move_dataset: true,
    can_manage_members: true,
  },
  editor: {
    can_edit: true,
    can_import: true,
    can_export: true,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
  },
  viewer: {
    can_edit: false,
    can_import: false,
    can_export: false,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
  },
  custom: {
    can_edit: false,
    can_import: false,
    can_export: false,
    can_delete_dataset: false,
    can_move_dataset: false,
    can_manage_members: false,
  },
};

function computeOverrides(
  role: AssignableTeamRole,
  draft: Record<OverridablePermissionKey, boolean>,
): Partial<Record<OverridablePermissionKey, boolean>> | null {
  const defaults = ROLE_DEFAULT_FLAGS[role];
  const overrides: Partial<Record<OverridablePermissionKey, boolean>> = {};
  for (const key of OVERRIDABLE_KEYS) {
    if (draft[key] !== defaults[key]) {
      overrides[key] = draft[key];
    }
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

function buildFlagDraft(
  role: AssignableTeamRole,
  custom?: Partial<Record<OverridablePermissionKey, boolean>>,
): Record<OverridablePermissionKey, boolean> {
  const base = { ...ROLE_DEFAULT_FLAGS[role] };
  if (custom) {
    for (const key of OVERRIDABLE_KEYS) {
      if (typeof custom[key] === "boolean") {
        base[key] = custom[key] as boolean;
      }
    }
  }
  return base;
}

interface TeamManagementModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  teams: TeamSummary[];
  selectedTeamId: string;
  datasets: DatasetSummary[];
  currentUserId: string;
  onWorkspaceRefresh: (nextTeamId?: string) => Promise<void> | void;
}

export function TeamManagementModal({
  open,
  onOpenChange,
  teams,
  selectedTeamId,
  datasets,
  currentUserId,
  onWorkspaceRefresh,
}: TeamManagementModalProps) {
  const { messages } = useLocale();
  const t = messages.team;

  const [activeTab, setActiveTab] = useState<ModalTab>("members");
  const [teamDetail, setTeamDetail] = useState<TeamDetailResponse | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");

  // Add member form
  const [newUsername, setNewUsername] = useState<string>("");
  const [newRole, setNewRole] = useState<AssignableTeamRole>("viewer");
  const [showNewCustomPerms, setShowNewCustomPerms] = useState<boolean>(false);
  const [newPermDraft, setNewPermDraft] = useState<Record<OverridablePermissionKey, boolean>>(
    () => buildFlagDraft("viewer"),
  );

  // Inline member edit state
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editRole, setEditRole] = useState<AssignableTeamRole>("viewer");
  const [editPermDraft, setEditPermDraft] = useState<Record<OverridablePermissionKey, boolean>>(
    () => buildFlagDraft("viewer"),
  );

  // Create & rename team state
  const [newTeamName, setNewTeamName] = useState<string>("");
  const [renameTeamName, setRenameTeamName] = useState<string>("");

  // Dataset move target map
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});

  const activeTeam = useMemo(
    () => teams.find((item) => item.id === selectedTeamId) ?? teamDetail?.team ?? null,
    [teams, selectedTeamId, teamDetail],
  );

  const myPermissions: TeamPermissions | null = activeTeam?.my_permissions ?? null;
  const myRole: TeamRole = activeTeam?.my_role ?? "viewer";
  const canManageMembers = Boolean(myPermissions?.can_manage_members);
  const canManageTeam = Boolean(myPermissions?.can_manage_team);
  const canMoveDataset = Boolean(myPermissions?.can_move_dataset);
  const canDeleteDataset = Boolean(myPermissions?.can_delete_dataset);

  const permissionLabels: Record<OverridablePermissionKey, string> = useMemo(
    () => ({
      can_edit: t.permEdit,
      can_import: t.permImport,
      can_export: t.permExport,
      can_delete_dataset: t.permDeleteDataset,
      can_move_dataset: t.permMoveDataset,
      can_manage_members: t.permManageMembers,
    }),
    [t],
  );

  const roleLabel = useCallback(
    (role: TeamRole): string => {
      switch (role) {
        case "owner":
          return t.roleOwner;
        case "admin":
          return t.roleAdmin;
        case "editor":
          return t.roleEditor;
        case "custom":
          return t.roleCustom;
        default:
          return t.roleViewer;
      }
    },
    [t],
  );

  const loadDetail = useCallback(
    async (signal?: AbortSignal) => {
      if (!selectedTeamId) {
        setTeamDetail(null);
        return;
      }
      setIsLoadingDetail(true);
      try {
        const detail = await fetchTeamDetail(selectedTeamId, signal);
        setTeamDetail(detail);
        setRenameTeamName(detail.team.name);
        setErrorMessage("");
      } catch (error) {
        if (isAbortError(error)) {
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setIsLoadingDetail(false);
      }
    },
    [selectedTeamId],
  );

  useEffect(() => {
    if (!open) {
      setErrorMessage("");
      setEditingUserId(null);
      return;
    }
    const controller = new AbortController();
    void loadDetail(controller.signal);
    return () => controller.abort();
  }, [open, loadDetail]);

  const importableDestinationTeams = useMemo(
    () => teams.filter((item) => item.id !== selectedTeamId && item.my_permissions.can_import),
    [teams, selectedTeamId],
  );

  useEffect(() => {
    const defaultTarget = importableDestinationTeams[0]?.id ?? "";
    setMoveTargets((prev) => {
      const next: Record<string, string> = {};
      for (const ds of datasets) {
        const currentChoice = prev[ds.id];
        const stillValid = importableDestinationTeams.some((item) => item.id === currentChoice);
        next[ds.id] = stillValid ? currentChoice : defaultTarget;
      }
      return next;
    });
  }, [datasets, importableDestinationTeams]);

  const handleNewRoleChange = (nextRole: AssignableTeamRole) => {
    setNewRole(nextRole);
    setNewPermDraft(buildFlagDraft(nextRole));
    if (nextRole === "custom") {
      setShowNewCustomPerms(true);
    }
  };

  const handleStartEditMember = (member: TeamMemberSummary) => {
    const role: AssignableTeamRole = member.role === "owner" ? "admin" : member.role;
    setEditingUserId(member.user_id);
    setEditRole(role);
    setEditPermDraft(buildFlagDraft(role, member.custom_permissions));
    setErrorMessage("");
  };

  const handleAddMember = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedTeamId || !newUsername.trim()) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      const custom = showNewCustomPerms ? computeOverrides(newRole, newPermDraft) : null;
      await addTeamMember(selectedTeamId, {
        username: newUsername.trim(),
        role: newRole,
        custom_permissions: custom,
      });
      setNewUsername("");
      setNewRole("viewer");
      setShowNewCustomPerms(false);
      setNewPermDraft(buildFlagDraft("viewer"));
      await loadDetail();
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleSaveMemberEdit = async (userId: string) => {
    if (!selectedTeamId) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      await updateTeamMember(selectedTeamId, userId, {
        role: editRole,
        custom_permissions: computeOverrides(editRole, editPermDraft),
      });
      setEditingUserId(null);
      await loadDetail();
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleRemoveMember = async (userId: string, isSelf: boolean) => {
    if (!selectedTeamId) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      await removeTeamMember(selectedTeamId, userId);
      if (isSelf) {
        await onWorkspaceRefresh();
        onOpenChange(false);
      } else {
        await loadDetail();
        await onWorkspaceRefresh(selectedTeamId);
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleTransferOwnership = async (targetUserId: string) => {
    if (!selectedTeamId) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      const updated = await transferTeamOwnership(selectedTeamId, targetUserId);
      setTeamDetail(updated);
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleCreateTeam = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newTeamName.trim()) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      const created = await createTeam(newTeamName.trim());
      setNewTeamName("");
      await onWorkspaceRefresh(created.id);
      setActiveTab("members");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleRenameTeam = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedTeamId || !renameTeamName.trim()) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      await updateTeam(selectedTeamId, renameTeamName.trim());
      await loadDetail();
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteTeam = async () => {
    if (!selectedTeamId) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      await deleteTeam(selectedTeamId);
      await onWorkspaceRefresh();
      onOpenChange(false);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleMoveDataset = async (datasetId: string) => {
    const targetTeamId = moveTargets[datasetId];
    if (!targetTeamId) {
      return;
    }
    setIsBusy(true);
    setErrorMessage("");
    try {
      await moveDatasetToTeam(datasetId, targetTeamId);
      await loadDetail();
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const handleDeleteDataset = async (datasetId: string) => {
    setIsBusy(true);
    setErrorMessage("");
    try {
      await deleteDataset(datasetId, true);
      await loadDetail();
      await onWorkspaceRefresh(selectedTeamId);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsBusy(false);
    }
  };

  const isSystemTeam = Boolean(activeTeam?.is_personal || activeTeam?.is_default);

  const canAssignFlag = useCallback(
    (key: OverridablePermissionKey): boolean => {
      if (myRole === "owner") {
        return true;
      }
      return Boolean(myPermissions?.[key]);
    },
    [myRole, myPermissions],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[86vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-slate-900">
            <Users className="h-4 w-4 text-blue-600" />
            <span>{t.modalTitle}</span>
            {activeTeam && (
              <Badge variant="outline" className="border-slate-200 bg-slate-50 text-xs font-medium">
                {activeTeam.name}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription>{t.modalDescription}</DialogDescription>
        </DialogHeader>

        {errorMessage && (
          <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        )}

        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as ModalTab)}>
          <TabsList className="w-full justify-start">
            <TabsTrigger value="members">{t.tabMembers}</TabsTrigger>
            <TabsTrigger value="datasets">{t.tabDatasets}</TabsTrigger>
            <TabsTrigger value="settings">{t.tabSettings}</TabsTrigger>
          </TabsList>

          <TabsContent value="members" className="space-y-4 pt-2">
            {activeTeam?.is_personal && (
              <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                {t.personalReadonlyNotice}
              </div>
            )}

            {canManageMembers && activeTeam && !activeTeam.is_personal && (
              <form
                onSubmit={(e) => void handleAddMember(e)}
                className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3"
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                  <UserPlus className="h-3.5 w-3.5 text-blue-600" />
                  <span>{t.addMemberTitle}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    placeholder={t.usernamePlaceholder}
                    disabled={isBusy}
                    className="h-8 min-w-[160px] flex-1 bg-white text-xs"
                  />
                  <select
                    aria-label="New member role"
                    value={newRole}
                    onChange={(e) => handleNewRoleChange(e.target.value as AssignableTeamRole)}
                    disabled={isBusy}
                    className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs text-slate-800"
                  >
                    {(myRole === "owner" || myRole === "admin") && (
                      <option value="admin">{t.roleAdmin}</option>
                    )}
                    <option value="editor">{t.roleEditor}</option>
                    <option value="viewer">{t.roleViewer}</option>
                    <option value="custom">{t.roleCustom}</option>
                  </select>
                  <Button type="submit" size="sm" disabled={isBusy || !newUsername.trim()} className="h-8 text-xs">
                    {isBusy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                    {isBusy ? t.addingMember : t.addMemberButton}
                  </Button>
                </div>

                <div className="flex items-center justify-between pt-0.5">
                  <button
                    type="button"
                    onClick={() => setShowNewCustomPerms((prev) => !prev)}
                    className="text-xs font-medium text-blue-600 hover:underline"
                  >
                    {t.customPermissionsLabel}
                  </button>
                </div>

                {showNewCustomPerms && (
                  <div className="grid grid-cols-2 gap-2 rounded-md border border-slate-200 bg-white p-2.5">
                    {OVERRIDABLE_KEYS.map((key) => (
                      <label
                        key={key}
                        className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700"
                      >
                        <span className="truncate">{permissionLabels[key]}</span>
                        <Switch
                          checked={newPermDraft[key]}
                          disabled={isBusy || !canAssignFlag(key)}
                          onCheckedChange={(checked) =>
                            setNewPermDraft((prev) => ({ ...prev, [key]: checked }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                )}
              </form>
            )}

            <div className="space-y-2">
              {isLoadingDetail ? (
                <div className="flex items-center justify-center py-6 text-xs text-slate-500">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Loading...
                </div>
              ) : (
                (teamDetail?.members ?? []).map((member) => {
                  const isSelf = member.user_id === currentUserId;
                  const isEditing = editingUserId === member.user_id;
                  const canModifyTarget =
                    canManageMembers &&
                    !activeTeam?.is_personal &&
                    member.role !== "owner" &&
                    (myRole === "owner" || member.role !== "admin");
                  const canTransferToTarget =
                    canManageTeam && !activeTeam?.is_personal && !isSelf && member.role !== "owner";
                  const canLeaveSelf = isSelf && !activeTeam?.is_personal && member.role !== "owner";

                  return (
                    <div
                      key={member.user_id}
                      className="rounded-lg border border-slate-200 bg-white p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-slate-900">
                              {member.display_name}
                            </span>
                            <span className="font-mono text-xs text-slate-500">
                              @{member.username}
                            </span>
                            <Badge variant="outline" className="border-slate-200 bg-slate-50 text-xs">
                              {member.role === "owner" && <Crown className="mr-1 h-3 w-3 text-amber-600" />}
                              {member.role === "admin" && <Shield className="mr-1 h-3 w-3 text-blue-600" />}
                              {roleLabel(member.role)}
                            </Badge>
                          </div>
                          {Object.keys(member.custom_permissions).length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {OVERRIDABLE_KEYS.filter(
                                (key) => member.custom_permissions[key] !== undefined,
                              ).map((key) => (
                                <Badge
                                  key={key}
                                  variant="outline"
                                  className="border-blue-200 bg-blue-50 text-[11px] text-blue-700"
                                >
                                  {permissionLabels[key]}: {member.custom_permissions[key] ? "ON" : "OFF"}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          {canModifyTarget && !isEditing && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleStartEditMember(member)}
                              disabled={isBusy}
                              className="h-7 text-xs"
                            >
                              {t.editMember}
                            </Button>
                          )}

                          {canTransferToTarget && (
                            <AlertDialog>
                              <AlertDialogTrigger
                                render={
                                  <Button variant="outline" size="sm" disabled={isBusy} className="h-7 text-xs" />
                                }
                              >
                                <Crown className="mr-1 h-3 w-3 text-amber-600" />
                                {t.transferOwnership}
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>{t.transferConfirmTitle}</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    {formatMessage(t.transferConfirmBody, { username: member.username })}
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                                  <AlertDialogAction onClick={() => void handleTransferOwnership(member.user_id)}>
                                    {t.confirm}
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          )}

                          {canModifyTarget && !isSelf && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => void handleRemoveMember(member.user_id, false)}
                              disabled={isBusy}
                              className="h-7 border-rose-200 text-xs text-rose-700 hover:bg-rose-50"
                            >
                              {t.removeMember}
                            </Button>
                          )}

                          {canLeaveSelf && (
                            <AlertDialog>
                              <AlertDialogTrigger
                                render={
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={isBusy}
                                    className="h-7 border-rose-200 text-xs text-rose-700 hover:bg-rose-50"
                                  />
                                }
                              >
                                <LogOut className="mr-1 h-3 w-3" />
                                {t.leaveTeam}
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle>{t.leaveTeamConfirmTitle}</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    {formatMessage(t.leaveTeamConfirmBody, {
                                      name: activeTeam?.name ?? "",
                                    })}
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                                  <AlertDialogAction
                                    onClick={() => void handleRemoveMember(member.user_id, true)}
                                  >
                                    {t.confirm}
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          )}
                        </div>
                      </div>

                      {isEditing && (
                        <div className="mt-3 space-y-2.5 border-t border-slate-100 pt-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <select
                              aria-label="Edit member role"
                              value={editRole}
                              onChange={(e) => {
                                const next = e.target.value as AssignableTeamRole;
                                setEditRole(next);
                                setEditPermDraft(buildFlagDraft(next));
                              }}
                              disabled={isBusy}
                              className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs"
                            >
                              {(myRole === "owner" || myRole === "admin") && (
                                <option value="admin">{t.roleAdmin}</option>
                              )}
                              <option value="editor">{t.roleEditor}</option>
                              <option value="viewer">{t.roleViewer}</option>
                              <option value="custom">{t.roleCustom}</option>
                            </select>

                            <div className="flex items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setEditingUserId(null)}
                                disabled={isBusy}
                                className="h-7 text-xs"
                              >
                                {t.cancelEdit}
                              </Button>
                              <Button
                                size="sm"
                                onClick={() => void handleSaveMemberEdit(member.user_id)}
                                disabled={isBusy}
                                className="h-7 text-xs"
                              >
                                {t.savePermissions}
                              </Button>
                            </div>
                          </div>

                          <div className="grid grid-cols-2 gap-2 rounded-md border border-slate-200 bg-slate-50 p-2.5">
                            {OVERRIDABLE_KEYS.map((key) => (
                              <label
                                key={key}
                                className="flex cursor-pointer items-center justify-between gap-2 text-xs text-slate-700"
                              >
                                <span className="truncate">{permissionLabels[key]}</span>
                                <Switch
                                  checked={editPermDraft[key]}
                                  disabled={isBusy || !canAssignFlag(key)}
                                  onCheckedChange={(checked) =>
                                    setEditPermDraft((prev) => ({ ...prev, [key]: checked }))
                                  }
                                />
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </TabsContent>

          <TabsContent value="datasets" className="space-y-2.5 pt-2">
            {datasets.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500">
                {t.noDatasets}
              </div>
            ) : (
              datasets.map((ds) => (
                <div
                  key={ds.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white p-3"
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-900">
                      {ds.name || ds.id}
                    </div>
                    <div className="text-xs text-slate-500">
                      {ds.active_episodes} episodes · {ds.total_frames} frames · {ds.fps} fps
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {canMoveDataset && importableDestinationTeams.length > 0 && (
                      <div className="flex items-center gap-1">
                        <select
                          aria-label={`${t.moveDatasetLabel} (${ds.name || ds.id})`}
                          value={moveTargets[ds.id] ?? ""}
                          onChange={(e) =>
                            setMoveTargets((prev) => ({ ...prev, [ds.id]: e.target.value }))
                          }
                          disabled={isBusy}
                          className="h-7 max-w-[150px] rounded-md border border-slate-200 bg-white px-2 text-xs"
                        >
                          {importableDestinationTeams.map((targetTeam) => (
                            <option key={targetTeam.id} value={targetTeam.id}>
                              {targetTeam.name}
                            </option>
                          ))}
                        </select>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void handleMoveDataset(ds.id)}
                          disabled={isBusy || !moveTargets[ds.id]}
                          className="h-7 text-xs"
                        >
                          <ArrowRightLeft className="mr-1 h-3 w-3" />
                          {t.moveButton}
                        </Button>
                      </div>
                    )}

                    {canDeleteDataset && (
                      <AlertDialog>
                        <AlertDialogTrigger
                          render={
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={isBusy}
                              className="h-7 border-rose-200 text-xs text-rose-700 hover:bg-rose-50"
                            />
                          }
                        >
                          <Trash2 className="mr-1 h-3 w-3" />
                          {t.deleteDatasetButton}
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{t.deleteDatasetConfirmTitle}</AlertDialogTitle>
                            <AlertDialogDescription>
                              {formatMessage(t.deleteDatasetConfirmBody, { id: ds.name || ds.id })}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => void handleDeleteDataset(ds.id)}
                              className="bg-rose-600 text-white hover:bg-rose-700"
                            >
                              {t.deleteDatasetButton}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    )}
                  </div>
                </div>
              ))
            )}
          </TabsContent>

          <TabsContent value="settings" className="space-y-4 pt-2">
            <form
              onSubmit={(e) => void handleCreateTeam(e)}
              className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3"
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <Plus className="h-3.5 w-3.5 text-blue-600" />
                <span>{t.createTeamTitle}</span>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  value={newTeamName}
                  onChange={(e) => setNewTeamName(e.target.value)}
                  placeholder={t.createTeamPlaceholder}
                  disabled={isBusy}
                  className="h-8 flex-1 bg-white text-xs"
                />
                <Button type="submit" size="sm" disabled={isBusy || !newTeamName.trim()} className="h-8 text-xs">
                  {isBusy ? t.creatingTeam : t.createTeamButton}
                </Button>
              </div>
            </form>

            {canManageTeam && activeTeam && !isSystemTeam && (
              <>
                <form
                  onSubmit={(e) => void handleRenameTeam(e)}
                  className="space-y-2 rounded-lg border border-slate-200 bg-white p-3"
                >
                  <div className="text-xs font-semibold text-slate-800">{t.renameTeamTitle}</div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={renameTeamName}
                      onChange={(e) => setRenameTeamName(e.target.value)}
                      disabled={isBusy}
                      className="h-8 flex-1 text-xs"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={isBusy || !renameTeamName.trim() || renameTeamName.trim() === activeTeam.name}
                      className="h-8 text-xs"
                    >
                      {t.renameTeamButton}
                    </Button>
                  </div>
                </form>

                <div className="space-y-2 rounded-lg border border-rose-200 bg-rose-50/50 p-3">
                  <div className="text-xs font-semibold text-rose-800">{t.deleteTeamTitle}</div>
                  <p className="text-xs text-rose-700">{t.deleteTeamDescription}</p>
                  <AlertDialog>
                    <AlertDialogTrigger
                      render={
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={isBusy}
                          className="h-8 border-rose-300 bg-white text-xs text-rose-700 hover:bg-rose-100"
                        />
                      }
                    >
                      <Trash2 className="mr-1 h-3.5 w-3.5" />
                      {t.deleteTeamButton}
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{t.deleteTeamConfirmTitle}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {formatMessage(t.deleteTeamConfirmBody, { name: activeTeam.name })}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => void handleDeleteTeam()}
                          className="bg-rose-600 text-white hover:bg-rose-700"
                        >
                          {t.deleteTeamButton}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              </>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
