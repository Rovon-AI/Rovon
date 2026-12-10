import { describe, expect, it } from "vitest";
import {
  computePermissionOverrides,
  extractOverridableFlags,
  formatIsoDate,
  OVERRIDABLE_PERMISSION_KEYS,
  ROLE_DEFAULT_FLAGS,
} from "@/components/teams/teamPermissions";
import type { OverridablePermissionKey, TeamPermissions } from "@/types/ticklab";

describe("teamPermissions", () => {
  it("extracts only the 6 overridable permission flags as booleans", () => {
    const perms: TeamPermissions = {
      can_view: true,
      can_edit: true,
      can_import: false,
      can_export: true,
      can_delete_dataset: false,
      can_move_dataset: true,
      can_manage_members: false,
      can_manage_team: true,
    };

    const extracted = extractOverridableFlags(perms);
    expect(Object.keys(extracted).sort()).toEqual([...OVERRIDABLE_PERMISSION_KEYS].sort());
    expect(extracted).toEqual({
      can_edit: true,
      can_import: false,
      can_export: true,
      can_delete_dataset: false,
      can_move_dataset: true,
      can_manage_members: false,
    });
  });

  it("returns null when draft matches role defaults", () => {
    expect(computePermissionOverrides("admin", { ...ROLE_DEFAULT_FLAGS.admin })).toBeNull();
    expect(computePermissionOverrides("editor", { ...ROLE_DEFAULT_FLAGS.editor })).toBeNull();
    expect(computePermissionOverrides("viewer", { ...ROLE_DEFAULT_FLAGS.viewer })).toBeNull();
    expect(computePermissionOverrides("custom", { ...ROLE_DEFAULT_FLAGS.custom })).toBeNull();
  });

  it("computes minimal diffs for elevated and restricted permission overrides", () => {
    // Viewer granted export + edit overrides.
    const viewerDraft: Record<OverridablePermissionKey, boolean> = {
      ...ROLE_DEFAULT_FLAGS.viewer,
      can_edit: true,
      can_export: true,
    };
    expect(computePermissionOverrides("viewer", viewerDraft)).toEqual({
      can_edit: true,
      can_export: true,
    });

    // Admin stripped of delete & manage_members.
    const adminDraft: Record<OverridablePermissionKey, boolean> = {
      ...ROLE_DEFAULT_FLAGS.admin,
      can_delete_dataset: false,
      can_manage_members: false,
    };
    expect(computePermissionOverrides("admin", adminDraft)).toEqual({
      can_delete_dataset: false,
      can_manage_members: false,
    });

    // Custom role with all 6 flags enabled reports all 6 overrides.
    const allTrue: Record<OverridablePermissionKey, boolean> = {
      can_edit: true,
      can_import: true,
      can_export: true,
      can_delete_dataset: true,
      can_move_dataset: true,
      can_manage_members: true,
    };
    expect(computePermissionOverrides("custom", allTrue)).toEqual(allTrue);
  });

  it("formats ISO timestamps safely", () => {
    expect(formatIsoDate("")).toBe("—");
    expect(formatIsoDate("not-a-date-string-value")).toBe("not-a-date");
    expect(formatIsoDate("2026-05-15T00:00:00Z")).toMatch(/^2026-05-1[45]$/);
  });
});
