import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETTINGS_STORAGE_KEY } from "@/lib/settings";
import {
  applyResolvedThemeToDocument,
  getSystemPrefersDark,
  resolveThemeMode,
  subscribeSystemColorScheme,
  SYSTEM_DARK_MEDIA_QUERY,
  THEME_INIT_SCRIPT,
} from "@/lib/theme";
import { installMockWindowStorage, type MockWindowStorageHandle } from "@/test/mockWindowStorage";

class FakeClassList {
  private readonly classes = new Set<string>();

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.classes.has(token)) {
        this.classes.delete(token);
        return false;
      }
      this.classes.add(token);
      return true;
    }
    if (force) {
      this.classes.add(token);
      return true;
    }
    this.classes.delete(token);
    return false;
  }

  contains(token: string): boolean {
    return this.classes.has(token);
  }
}

interface FakeDocument {
  documentElement: {
    classList: FakeClassList;
    dataset: Record<string, string>;
    style: { colorScheme: string };
  };
}

function createFakeDocument(): FakeDocument {
  return {
    documentElement: {
      classList: new FakeClassList(),
      dataset: {},
      style: { colorScheme: "" },
    },
  };
}

function installMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<() => void>();

  const matchMedia = (query: string) => ({
    media: query,
    get matches() {
      return query === SYSTEM_DARK_MEDIA_QUERY ? matches : false;
    },
    addEventListener: (_type: string, listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: () => void) => {
      listeners.delete(listener);
    },
  });

  Object.defineProperty(globalThis.window, "matchMedia", {
    value: matchMedia,
    configurable: true,
    writable: true,
  });

  return {
    setMatches(next: boolean) {
      matches = next;
      listeners.forEach((listener) => listener());
    },
    listenerCount: () => listeners.size,
  };
}

describe("theme", () => {
  let mockWin: MockWindowStorageHandle;

  beforeEach(() => {
    mockWin = installMockWindowStorage();
  });

  afterEach(() => {
    mockWin.restore();
  });

  it("resolves explicit and system theme modes deterministically", () => {
    expect(resolveThemeMode("light", false)).toBe("light");
    expect(resolveThemeMode("light", true)).toBe("light");
    expect(resolveThemeMode("dark", false)).toBe("dark");
    expect(resolveThemeMode("dark", true)).toBe("dark");
    expect(resolveThemeMode("system", false)).toBe("light");
    expect(resolveThemeMode("system", true)).toBe("dark");
  });

  it("applies dark class, data-theme attribute, and color-scheme to documentElement", () => {
    const fakeDoc = createFakeDocument();

    applyResolvedThemeToDocument("dark", fakeDoc as unknown as Document);
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(true);
    expect(fakeDoc.documentElement.dataset.theme).toBe("dark");
    expect(fakeDoc.documentElement.style.colorScheme).toBe("dark");

    applyResolvedThemeToDocument("light", fakeDoc as unknown as Document);
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(false);
    expect(fakeDoc.documentElement.dataset.theme).toBe("light");
    expect(fakeDoc.documentElement.style.colorScheme).toBe("light");
  });

  it("subscribes to OS prefers-color-scheme media query changes and cleans up", () => {
    const media = installMockMatchMedia(false);
    expect(getSystemPrefersDark()).toBe(false);

    let notifications = 0;
    const unsubscribe = subscribeSystemColorScheme(() => {
      notifications += 1;
    });
    expect(media.listenerCount()).toBe(1);

    media.setMatches(true);
    expect(notifications).toBe(1);
    expect(getSystemPrefersDark()).toBe(true);

    unsubscribe();
    expect(media.listenerCount()).toBe(0);

    media.setMatches(false);
    expect(notifications).toBe(1);
  });

  it("runs pre-paint THEME_INIT_SCRIPT accurately for system, dark, light, and corrupt storage", () => {
    const media = installMockMatchMedia(true);
    const fakeDoc = createFakeDocument();
    const runInitScript = new Function("window", "document", THEME_INIT_SCRIPT);

    // 1) No stored setting -> defaults to "system", follows dark OS.
    mockWin.storage.clear();
    runInitScript(globalThis.window, fakeDoc);
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(true);
    expect(fakeDoc.documentElement.dataset.theme).toBe("dark");

    // 2) Explicit "light" overrides dark OS.
    mockWin.storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ themeMode: "light" }));
    runInitScript(globalThis.window, fakeDoc);
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(false);
    expect(fakeDoc.documentElement.dataset.theme).toBe("light");

    // 3) Explicit "dark" overrides light OS.
    media.setMatches(false);
    mockWin.storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ themeMode: "dark" }));
    runInitScript(globalThis.window, fakeDoc);
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(true);
    expect(fakeDoc.documentElement.dataset.theme).toBe("dark");

    // 4) Corrupt JSON falls back to "system" safely without throwing.
    mockWin.storage.setItem(SETTINGS_STORAGE_KEY, "{broken-json");
    expect(() => runInitScript(globalThis.window, fakeDoc)).not.toThrow();
    expect(fakeDoc.documentElement.classList.contains("dark")).toBe(false);
    expect(fakeDoc.documentElement.dataset.theme).toBe("light");
  });
});
