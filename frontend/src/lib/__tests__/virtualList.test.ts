import { describe, expect, it } from "vitest";
import {
  computePinnedTopScrollOffset,
  computeScrollTargetForIndex,
  computeVirtualWindow,
} from "@/lib/virtualList";

describe("virtualList helpers", () => {
  it("computes clamped visible window bounds and totalHeight", () => {
    expect(computeVirtualWindow(0, 300, 0, 40, 2)).toEqual({
      startIndex: 0,
      endIndex: 0,
      totalHeight: 0,
    });
    expect(computeVirtualWindow(100, 300, 50, 0, 2)).toEqual({
      startIndex: 0,
      endIndex: 0,
      totalHeight: 0,
    });

    // Negative scrollTop clamps to 0; viewport = 120, rowHeight = 40 -> visible [0, 3], +overscan 2 -> [0, 5].
    expect(computeVirtualWindow(-50, 120, 20, 40, 2)).toEqual({
      startIndex: 0,
      endIndex: 5,
      totalHeight: 800,
    });

    // Scroll into middle and near bottom clamps endIndex to totalCount.
    expect(computeVirtualWindow(720, 120, 20, 40, 3)).toEqual({
      startIndex: 15,
      endIndex: 20,
      totalHeight: 800,
    });
  });

  it("computes minimal scroll target only when an item is outside the viewport", () => {
    // Viewport [200, 320], item 6 is [240, 280] -> already visible.
    expect(computeScrollTargetForIndex(6, 200, 120, 40)).toBeNull();
    // Item 2 is [80, 120] -> scroll up to itemTop = 80.
    expect(computeScrollTargetForIndex(2, 200, 120, 40)).toBe(80);
    // Item 9 is [360, 400] -> scroll down so itemBottom aligns with viewportBottom: 400 - 120 = 280.
    expect(computeScrollTargetForIndex(9, 200, 120, 40)).toBe(280);
    // Invalid inputs return null.
    expect(computeScrollTargetForIndex(-1, 0, 120, 40)).toBeNull();
    expect(computeScrollTargetForIndex(1, 0, 0, 40)).toBeNull();
  });

  it("computes pinned-top scroll offset safely", () => {
    expect(computePinnedTopScrollOffset(0, 44)).toBe(0);
    expect(computePinnedTopScrollOffset(-3, 44)).toBe(0);
    expect(computePinnedTopScrollOffset(5, 0)).toBe(0);
    expect(computePinnedTopScrollOffset(5, 44)).toBe(220);
  });
});
