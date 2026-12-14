import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ROVON_SETTINGS,
  getClientSettingsSnapshot,
  parseStoredSettings,
  updateRovonSetting,
} from "@/lib/settings";
import { installMockWindowStorage, type MockWindowStorageHandle } from "@/test/mockWindowStorage";

describe("settings", () => {
  let mockWin: MockWindowStorageHandle;

  beforeEach(() => {
    mockWin = installMockWindowStorage();
  });

  afterEach(() => {
    mockWin.restore();
  });

  it("returns defaults for null, empty, or malformed stored JSON", () => {
    expect(parseStoredSettings(null)).toEqual(DEFAULT_ROVON_SETTINGS);
    expect(parseStoredSettings("")).toEqual(DEFAULT_ROVON_SETTINGS);
    expect(parseStoredSettings("{invalid")).toEqual(DEFAULT_ROVON_SETTINGS);
  });

  it("validates stored fields and falls back per invalid property", () => {
    const parsed = parseStoredSettings(
      JSON.stringify({
        showDeleted: false,
        confirmBeforeDelete: "yes", // invalid type -> fallback true
        autoPlay: false,
        defaultPlaybackRate: 1.5,
        frameSkipStep: 30,
        defaultTelemetryExpanded: false,
        themeMode: "dark",
      }),
    );

    expect(parsed).toEqual({
      showDeleted: false,
      confirmBeforeDelete: DEFAULT_ROVON_SETTINGS.confirmBeforeDelete,
      autoPlay: false,
      defaultPlaybackRate: 1.5,
      frameSkipStep: 30,
      defaultTelemetryExpanded: false,
      themeMode: "dark",
      showPresenceViewers: DEFAULT_ROVON_SETTINGS.showPresenceViewers,
      showConflictModal: DEFAULT_ROVON_SETTINGS.showConflictModal,
    });

    const withUnsupported = parseStoredSettings(
      JSON.stringify({
        defaultPlaybackRate: 3, // unsupported -> fallback 1
        frameSkipStep: 99, // unsupported -> fallback 10
        themeMode: "sepia", // unsupported -> fallback "system"
      }),
    );
    expect(withUnsupported.defaultPlaybackRate).toBe(DEFAULT_ROVON_SETTINGS.defaultPlaybackRate);
    expect(withUnsupported.frameSkipStep).toBe(DEFAULT_ROVON_SETTINGS.frameSkipStep);
    expect(withUnsupported.themeMode).toBe(DEFAULT_ROVON_SETTINGS.themeMode);
    expect(DEFAULT_ROVON_SETTINGS.themeMode).toBe("system");
  });

  it("persists updates to localStorage and preserves referential stability when unchanged", () => {
    // Reset to defaults via storage update.
    mockWin.storage.clear();
    const initial = getClientSettingsSnapshot();
    expect(initial).toEqual(DEFAULT_ROVON_SETTINGS);
    expect(getClientSettingsSnapshot()).toBe(initial);

    updateRovonSetting("defaultPlaybackRate", 2);
    updateRovonSetting("frameSkipStep", 15);
    updateRovonSetting("defaultTelemetryExpanded", false);
    updateRovonSetting("showPresenceViewers", false);
    updateRovonSetting("showConflictModal", false);

    const updated = getClientSettingsSnapshot();
    expect(updated.defaultPlaybackRate).toBe(2);
    expect(updated.frameSkipStep).toBe(15);
    expect(updated.defaultTelemetryExpanded).toBe(false);
    expect(updated.showPresenceViewers).toBe(false);
    expect(updated.showConflictModal).toBe(false);
    // Calling getClientSettingsSnapshot again returns the exact cached reference.
    expect(getClientSettingsSnapshot()).toBe(updated);

    // No-op update with identical value keeps the same snapshot reference.
    updateRovonSetting("defaultPlaybackRate", 2);
    expect(getClientSettingsSnapshot()).toBe(updated);

    const raw = mockWin.storage.getItem("rovon.workspace.settings.v1");
    expect(raw).not.toBeNull();
    expect(parseStoredSettings(raw)).toEqual(updated);
  });
});
