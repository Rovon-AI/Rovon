import { describe, expect, it } from "vitest";
import { LruCache } from "@/lib/lruCache";

describe("LruCache", () => {
  it("rejects non-positive or non-integer capacities", () => {
    expect(() => new LruCache(0)).toThrow(RangeError);
    expect(() => new LruCache(-2)).toThrow(RangeError);
    expect(() => new LruCache(1.5)).toThrow(RangeError);
  });

  it("evicts the least-recently-used entry when capacity is exceeded", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.size).toBe(2);
    expect(cache.keys()).toEqual(["a", "b"]);

    // Touch "a" via get so "b" becomes least-recently-used.
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);

    expect(cache.has("b")).toBe(false);
    expect(cache.keys()).toEqual(["a", "c"]);
    expect(cache.get("b")).toBeUndefined();
  });

  it("updates existing entries and refreshes recency order", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 10);
    cache.set("b", 20);

    expect(cache.update("missing", (v) => v + 1)).toBe(false);
    expect(cache.update("a", (v) => v + 5)).toBe(true);
    expect(cache.keys()).toEqual(["b", "a"]);

    cache.set("c", 30);
    expect(cache.has("b")).toBe(false);
    expect(cache.get("a")).toBe(15);

    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    cache.clear();
    expect(cache.size).toBe(0);
  });
});
