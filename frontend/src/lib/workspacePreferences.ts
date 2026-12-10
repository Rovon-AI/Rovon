"use client";

import { useCallback, useSyncExternalStore } from "react";

const TUTORIAL_DISMISSED_KEY = "ticklab.home.tutorial_dismissed.v1";
const RECENT_DATASETS_KEY_PREFIX = "ticklab.recent_datasets.v1";
const MAX_RECENT_PER_TEAM = 12;

interface RecentDatasetEntry {
  datasetId: string;
  teamId: string;
  openedAt: number;
}

const tutorialListeners = new Set<() => void>();
let cachedTutorialRaw: string | null | undefined;
let cachedTutorialDismissed = false;

export function getClientTutorialSnapshot(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    const raw = window.localStorage.getItem(TUTORIAL_DISMISSED_KEY);
    if (raw === cachedTutorialRaw) {
      return cachedTutorialDismissed;
    }
    cachedTutorialRaw = raw;
    cachedTutorialDismissed = raw === "1";
    return cachedTutorialDismissed;
  } catch {
    return false;
  }
}

function getServerTutorialSnapshot(): boolean {
  // Keep SSR and initial hydration identical before post-mount localStorage sync.
  return false;
}

function subscribeTutorial(onStoreChange: () => void): () => void {
  tutorialListeners.add(onStoreChange);
  if (typeof window === "undefined") {
    return () => {
      tutorialListeners.delete(onStoreChange);
    };
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === TUTORIAL_DISMISSED_KEY) {
      cachedTutorialRaw = undefined;
      onStoreChange();
    }
  };
  window.addEventListener("storage", handleStorage);
  return () => {
    tutorialListeners.delete(onStoreChange);
    window.removeEventListener("storage", handleStorage);
  };
}

export function setHomeTutorialDismissed(dismissed: boolean): void {
  const raw = dismissed ? "1" : "0";
  cachedTutorialRaw = raw;
  cachedTutorialDismissed = dismissed;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(TUTORIAL_DISMISSED_KEY, raw);
    } catch {
      // Ignore storage quota or private-mode exceptions.
    }
  }
  tutorialListeners.forEach((listener) => listener());
}

export function useHomeTutorialVisibility() {
  const isDismissed = useSyncExternalStore(
    subscribeTutorial,
    getClientTutorialSnapshot,
    getServerTutorialSnapshot,
  );

  const dismissForever = useCallback(() => {
    setHomeTutorialDismissed(true);
  }, []);

  const showAgain = useCallback(() => {
    setHomeTutorialDismissed(false);
  }, []);

  return {
    showTutorial: !isDismissed,
    isDismissed,
    dismissForever,
    showAgain,
  };
}

function getRecentStorageKey(userId: string): string {
  return `${RECENT_DATASETS_KEY_PREFIX}.${userId}`;
}

function readRecentEntries(userId: string): RecentDatasetEntry[] {
  if (typeof window === "undefined" || !userId) {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(getRecentStorageKey(userId));
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is RecentDatasetEntry =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof item.datasetId === "string" &&
        typeof item.teamId === "string" &&
        typeof item.openedAt === "number",
    );
  } catch {
    return [];
  }
}

export function recordRecentDataset(userId: string, teamId: string, datasetId: string): void {
  if (typeof window === "undefined" || !userId || !teamId || !datasetId) {
    return;
  }
  const existing = readRecentEntries(userId).filter(
    (entry) => !(entry.teamId === teamId && entry.datasetId === datasetId),
  );
  const next: RecentDatasetEntry[] = [
    { datasetId, teamId, openedAt: Date.now() },
    ...existing,
  ];

  // Cap entries per team so storage stays bounded across many teams.
  const countByTeam = new Map<string, number>();
  const trimmed: RecentDatasetEntry[] = [];
  for (const entry of next) {
    const count = countByTeam.get(entry.teamId) ?? 0;
    if (count >= MAX_RECENT_PER_TEAM) {
      continue;
    }
    countByTeam.set(entry.teamId, count + 1);
    trimmed.push(entry);
  }

  try {
    window.localStorage.setItem(getRecentStorageKey(userId), JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

export function getRecentDatasetIdsForTeam(userId: string, teamId: string): string[] {
  if (!userId || !teamId) {
    return [];
  }
  return readRecentEntries(userId)
    .filter((entry) => entry.teamId === teamId)
    .sort((a, b) => b.openedAt - a.openedAt)
    .map((entry) => entry.datasetId);
}
