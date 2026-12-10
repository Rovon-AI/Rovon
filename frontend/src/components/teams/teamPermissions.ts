import type {
  AssignableTeamRole,
  OverridablePermissionKey,
  TeamPermissions,
} from "@/types/ticklab";

export const OVERRIDABLE_PERMISSION_KEYS: readonly OverridablePermissionKey[] = [
  "can_edit",
  "can_import",
  "can_export",
  "can_delete_dataset",
  "can_move_dataset",
  "can_manage_members",
];

export const ASSIGNABLE_ROLES: readonly AssignableTeamRole[] = [
  "admin",
  "editor",
  "viewer",
  "custom",
];

export const ROLE_DEFAULT_FLAGS: Record<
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

export function extractOverridableFlags(
  permissions: TeamPermissions,
): Record<OverridablePermissionKey, boolean> {
  return {
    can_edit: Boolean(permissions.can_edit),
    can_import: Boolean(permissions.can_import),
    can_export: Boolean(permissions.can_export),
    can_delete_dataset: Boolean(permissions.can_delete_dataset),
    can_move_dataset: Boolean(permissions.can_move_dataset),
    can_manage_members: Boolean(permissions.can_manage_members),
  };
}

export function computePermissionOverrides(
  role: AssignableTeamRole,
  draft: Record<OverridablePermissionKey, boolean>,
): Partial<Record<OverridablePermissionKey, boolean>> | null {
  const defaults = ROLE_DEFAULT_FLAGS[role];
  const overrides: Partial<Record<OverridablePermissionKey, boolean>> = {};
  for (const key of OVERRIDABLE_PERMISSION_KEYS) {
    if (draft[key] !== defaults[key]) {
      overrides[key] = draft[key];
    }
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

export function formatIsoDate(iso: string): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10);
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
