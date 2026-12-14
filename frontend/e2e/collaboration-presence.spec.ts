import { expect, test } from "@playwright/test";
import { installMockRovonApi, MOCK_USERS } from "./helpers/mockRovonApi";
import type { PresenceParticipant } from "../src/types/rovon";

function makeRemoteParticipant(
  overrides: Partial<PresenceParticipant> = {},
): PresenceParticipant {
  return {
    actor_id: "user-bob:remote-tab",
    user_id: MOCK_USERS.bob01.id,
    username: MOCK_USERS.bob01.username,
    display_name: MOCK_USERS.bob01.display_name,
    avatar_url: null,
    dataset_id: "ds-shared",
    episode_id: "ds-shared-ep-0",
    episode_index: 0,
    can_edit: true,
    mode: "editing",
    has_lock: false,
    acquired_at: "2026-12-14T12:00:00Z",
    last_heartbeat_at: "2026-12-14T12:00:00Z",
    expires_at: "2026-12-14T12:01:00Z",
    ...overrides,
  };
}

test.describe("Collaboration presence, team auto-lock, and conflict resolution", () => {
  test("shows team auto-lock only on shared teams, dataset active avatars, and Studio presence", async ({
    page,
  }) => {
    await installMockRovonApi(page, {
      initialPresence: [
        makeRemoteParticipant({
          dataset_id: "ds-shared",
          episode_id: "ds-shared-ep-1",
          episode_index: 1,
          can_edit: false,
          mode: "viewing",
        }),
      ],
    });

    // Personal team hides Auto-Lock section in General tab.
    await page.goto("/teams/team-personal-alice");
    await page.getByRole("tab", { name: "General" }).click();
    await expect(page.getByText("エピソード自動ロック")).toHaveCount(0);

    // Shared team shows Auto-Lock toggle and persists ON.
    await page.goto("/teams/team-shared-lab");
    await page.getByRole("tab", { name: "General" }).click();
    await expect(page.getByText("エピソード自動ロック")).toBeVisible();
    const autoLockSwitch = page.getByRole("switch").first();
    await expect(autoLockSwitch).toHaveAttribute("aria-checked", "false");
    await autoLockSwitch.click();
    await expect(page.getByText("自動ロック ON")).toBeVisible();

    // Datasets list for shared team shows active collaborator avatar.
    await page.goto("/datasets");
    await page.getByLabel("Team selector").selectOption("team-shared-lab");
    const sharedDatasetRow = page.locator("tbody tr", { hasText: "shared_lab_eval" });
    await expect(sharedDatasetRow).toBeVisible();
    await expect(sharedDatasetRow.getByText("BO")).toBeVisible();

    await page.goto("/datasets/ds-shared");

    // Header collaborators popover opens, shows Bob, and jumps to episode #01 on click.
    const collabTrigger = page.getByRole("button", { name: "アクティブなメンバー" });
    await expect(collabTrigger).toBeVisible();
    await collabTrigger.click();
    await expect(page.getByText("Bob Viewer")).toBeVisible();
    await expect(page.getByText("@bob01")).toBeVisible();
    await page.getByRole("button", { name: "#01", exact: true }).click();
    await expect(page.getByText("Episode #1")).toBeVisible();

    // Edit task and verify Updated by displays in Inspector Overview.
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("tab", { name: "Edit" }).click();
    const taskInput = page.getByPlaceholder("Enter task instruction...");
    await taskInput.fill("Updated shared task text");
    await page.getByRole("button", { name: "Save Task" }).click();
    await page.getByRole("tab", { name: "Overview" }).click();
    await expect(page.getByText("最終更新者")).toBeVisible();
    await expect(page.getByText("Alice Owner").first()).toBeVisible();
  });

  test("enforces auto-lock with Admin force-release and opens 409 conflict diff modal in soft mode", async ({
    page,
  }) => {
    // Part A: Auto-Lock ON -> Bob holds lock on ep-0 -> Alice sees lock banner and force-unlocks.
    await installMockRovonApi(page, {
      initialAutoLockTeamIds: ["team-shared-lab"],
      initialPresence: [
        makeRemoteParticipant({
          dataset_id: "ds-shared",
          episode_id: "ds-shared-ep-0",
          episode_index: 0,
          can_edit: true,
          mode: "editing",
          has_lock: true,
        }),
      ],
    });

    await page.goto("/datasets/ds-shared");
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await expect(page.getByText(/Bob Viewer \(@bob01\) が編集中/)).toBeVisible();
    await page.getByRole("button", { name: "強制解除" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "強制解除" }).click();
    await expect(page.getByText(/Bob Viewer \(@bob01\) が編集中/)).toHaveCount(0);

    // Part B: Soft Mode -> 409 Conflict opens diff modal and supports Overwrite with mine.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await installMockRovonApi(page, {
      simulateTaskConflictOnFirstSave: {
        episodeId: "ds-shared-ep-0",
        serverTask: "Remote server task",
        updatedByUser: {
          user_id: MOCK_USERS.bob01.id,
          username: MOCK_USERS.bob01.username,
          display_name: MOCK_USERS.bob01.display_name,
          avatar_url: null,
        },
      },
    });

    await page.goto("/datasets/ds-shared");
    await page.getByRole("button", { name: "Toggle right panel" }).click();
    await page.getByRole("tab", { name: "Edit" }).click();
    const taskInput = page.getByPlaceholder("Enter task instruction...");
    await taskInput.fill("My local conflicting task");
    await page.getByRole("button", { name: "Save Task" }).click();

    const conflictDialog = page.getByRole("alertdialog");
    await expect(conflictDialog).toBeVisible();
    await expect(conflictDialog.getByText("編集の競合を検知しました")).toBeVisible();
    await expect(conflictDialog.getByText("My local conflicting task")).toBeVisible();
    await expect(conflictDialog.getByText("Remote server task")).toBeVisible();

    await conflictDialog.getByRole("button", { name: "自分の変更で上書き" }).click();
    await expect(conflictDialog).toHaveCount(0);
    await expect(taskInput).toHaveValue("My local conflicting task");
  });
});
