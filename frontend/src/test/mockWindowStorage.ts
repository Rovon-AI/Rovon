export interface MockWindowStorageHandle {
  storage: Storage;
  restore: () => void;
}

/**
 * Install a minimal in-memory `window.localStorage` shim on `globalThis` for Node-based
 * Vitest runs so pure storage modules can be tested without heavy DOM environments.
 */
export function installMockWindowStorage(): MockWindowStorageHandle {
  const store = new Map<string, string>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();

  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };

  const mockWindow = {
    localStorage: storage,
    addEventListener(type: string, listener: (event: unknown) => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string }) {
      const set = listeners.get(event.type);
      if (set) {
        set.forEach((listener) => listener(event));
      }
      return true;
    },
  };

  const hadWindow = "window" in globalThis;
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    value: mockWindow,
    configurable: true,
    writable: true,
  });

  return {
    storage,
    restore() {
      if (hadWindow) {
        Object.defineProperty(globalThis, "window", {
          value: previousWindow,
          configurable: true,
          writable: true,
        });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    },
  };
}
