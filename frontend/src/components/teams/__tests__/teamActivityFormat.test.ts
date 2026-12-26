import { describe, expect, it } from "vitest";
import { EN_MESSAGES } from "@/lib/locales/en";
import { JA_MESSAGES } from "@/lib/locales/ja";
import type { TeamAuditLogEntry } from "@/types/rovon";
import {
  formatAuditActionLabel,
  formatAuditActorName,
  formatAuditDetails,
  formatAuditTimestamp,
} from "../teamActivityFormat";

function makeEntry(overrides: Partial<TeamAuditLogEntry> = {}): TeamAuditLogEntry {
  return {
    id: "log-1",
    team_id: "team-a",
    category: "dataset",
    action: "dataset.moved",
    actor: {
      user_id: "user-1",
      username: "alice",
      display_name: "Alice",
      avatar_url: null,
    },
    target_type: "dataset",
    target_id: "ds-1",
    target_name: "pick_place_01",
    details: {
      source_team_id: "team-a",
      source_team_name: "Alpha Lab",
      target_team_id: "team-b",
      target_team_name: "Beta Lab",
    },
    created_at: "2026-12-17T05:30:00Z",
    ...overrides,
  };
}

describe("teamActivityFormat", () => {
  it("formats actor name with display name and fallback", () => {
    expect(formatAuditActorName(makeEntry(), "Deleted user")).toBe("Alice (@alice)");
    expect(
      formatAuditActorName(
        makeEntry({
          actor: { user_id: null, username: null, display_name: null, avatar_url: null },
        }),
        "Deleted user",
      ),
    ).toBe("Deleted user");
  });

  it("formats dataset move details differently for source vs target team", () => {
    const entry = makeEntry();
    expect(formatAuditActionLabel(entry, EN_MESSAGES.teamsPage.activity)).toBe("Dataset moved");
    expect(formatAuditDetails(entry, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Moved to Beta Lab",
    );
    expect(formatAuditDetails(entry, "team-b", EN_MESSAGES.teamsPage.activity)).toBe(
      "Moved from Alpha Lab",
    );
    expect(formatAuditDetails(entry, "team-a", JA_MESSAGES.teamsPage.activity)).toBe(
      "Beta Lab へ移動",
    );
  });

  it("formats dataset delete details for file deletion vs DB unlink", () => {
    const withFiles = makeEntry({
      action: "dataset.deleted",
      details: { deleted_files: true, total_episodes: 12 },
    });
    const dbOnly = makeEntry({
      action: "dataset.deleted",
      details: { deleted_files: false, total_episodes: 4 },
    });
    expect(formatAuditActionLabel(withFiles, JA_MESSAGES.teamsPage.activity)).toBe(
      "データセット削除",
    );
    expect(formatAuditDetails(withFiles, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Files deleted (12 episodes)",
    );
    expect(formatAuditDetails(dbOnly, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Unlinked from team (4 episodes)",
    );
  });

  it("formats valid timestamps as YYYY-MM-DD HH:MM:SS and preserves invalid strings", () => {
    expect(formatAuditTimestamp("2026-12-17T05:30:00Z")).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    );
    expect(formatAuditTimestamp("not-a-date")).toBe("not-a-date");
  });

  it("formats member, invite, ban, and team setting audit entries", () => {
    const added = makeEntry({
      category: "member",
      action: "member.added",
      target_type: "user",
      details: { role: "editor" },
    });
    expect(formatAuditActionLabel(added, EN_MESSAGES.teamsPage.activity)).toBe("Member added");
    expect(formatAuditDetails(added, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Role: editor",
    );

    const inviteCreated = makeEntry({
      category: "member",
      action: "invite.created",
      target_type: "invite",
      details: { role: "viewer", max_uses: null },
    });
    expect(formatAuditActionLabel(inviteCreated, JA_MESSAGES.teamsPage.activity)).toBe(
      "招待リンク作成",
    );
    expect(formatAuditDetails(inviteCreated, "team-a", JA_MESSAGES.teamsPage.activity)).toBe(
      "ロール: viewer、上限: 無制限",
    );

    const banned = makeEntry({
      category: "member",
      action: "member.banned",
      target_type: "user",
      details: { reason: "Spam" },
    });
    expect(formatAuditDetails(banned, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Reason: Spam",
    );

    const policy = makeEntry({
      category: "team",
      action: "team.settings_updated",
      target_type: "team",
      details: { setting: "allow_invite_links", new_value: false },
    });
    expect(formatAuditDetails(policy, "team-a", EN_MESSAGES.teamsPage.activity)).toBe(
      "Switched to username-only mode",
    );
  });
});
