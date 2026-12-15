import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applySplitDrop,
  buildWorkspaceStorageKey,
  clearAspectRatioCache,
  clearSavedWorkspaceLayout,
  collectSplitLeafKeys,
  computeWorkspaceGeometry,
  createInitialWorkspaceLayout,
  enterFocusMode,
  exitFocusMode,
  hidePipCamera,
  loadSavedWorkspaceLayout,
  movePipToCorner,
  resizePipWidth,
  resolveCachedCameraAspectRatio,
  restoreHiddenCamera,
  saveWorkspaceLayout,
  snapSplitRatio,
  swapPipWithMain,
  updateSplitRatio,
} from "@/lib/videoWorkspaceLayout";
import { installMockWindowStorage, type MockWindowStorageHandle } from "@/test/mockWindowStorage";

describe("videoWorkspaceLayout", () => {
  let mockWin: MockWindowStorageHandle;

  beforeEach(() => {
    mockWin = installMockWindowStorage();
    clearAspectRatioCache();
  });

  afterEach(() => {
    mockWin.restore();
    clearAspectRatioCache();
  });

  it("creates aspect-optimized initial split layouts for 1, 2, 3, and 4 cameras", () => {
    const one = createInitialWorkspaceLayout(["top"], 1200, 700, { top: 16 / 9 });
    expect(one.splitRoot.type).toBe("leaf");
    expect(collectSplitLeafKeys(one.splitRoot)).toEqual(["top"]);

    const twoWide = createInitialWorkspaceLayout(["top", "wrist"], 1200, 400, {
      top: 16 / 9,
      wrist: 4 / 3,
    });
    expect(twoWide.splitRoot.type).toBe("split");
    if (twoWide.splitRoot.type === "split") {
      expect(twoWide.splitRoot.direction).toBe("horizontal");
      expect(twoWide.splitRoot.ratio).toBeGreaterThan(0.5);
    }

    const twoTallViewport = createInitialWorkspaceLayout(["top", "wrist"], 420, 900, {
      top: 16 / 9,
      wrist: 16 / 9,
    });
    expect(twoTallViewport.splitRoot.type).toBe("split");
    if (twoTallViewport.splitRoot.type === "split") {
      expect(twoTallViewport.splitRoot.direction).toBe("vertical");
    }

    const three = createInitialWorkspaceLayout(["top", "left", "right"], 1200, 700);
    expect(collectSplitLeafKeys(three.splitRoot)).toEqual(["top", "left", "right"]);

    const four = createInitialWorkspaceLayout(["c1", "c2", "c3", "c4"], 1200, 700);
    expect(collectSplitLeafKeys(four.splitRoot)).toEqual(["c1", "c2", "c3", "c4"]);
  });

  it("snaps split ratios at 30%, 50%, 70% within +-2% and clamps bounds", () => {
    expect(snapSplitRatio(0.29)).toBe(0.3);
    expect(snapSplitRatio(0.32)).toBe(0.3);
    expect(snapSplitRatio(0.485)).toBe(0.5);
    expect(snapSplitRatio(0.519)).toBe(0.5);
    expect(snapSplitRatio(0.685)).toBe(0.7);
    expect(snapSplitRatio(0.715)).toBe(0.7);
    expect(snapSplitRatio(0.41)).toBeCloseTo(0.41);
    expect(snapSplitRatio(0.05)).toBe(0.15);
    expect(snapSplitRatio(0.95)).toBe(0.85);

    const layout = createInitialWorkspaceLayout(["top", "wrist"], 1200, 700);
    if (layout.splitRoot.type !== "split") throw new Error("expected split");
    const updated = updateSplitRatio(layout.splitRoot, layout.splitRoot.id, 0.51);
    expect(updated.type === "split" && updated.ratio).toBe(0.5);
  });

  it("handles 5-zone D&D on a 2-camera layout (horizontal <-> vertical and center swap)", () => {
    const base = createInitialWorkspaceLayout(["top", "wrist"], 1200, 500);
    expect(base.splitRoot.type).toBe("split");
    if (base.splitRoot.type !== "split") throw new Error("expected split");
    expect(base.splitRoot.direction).toBe("horizontal");

    // Drag wrist to top of top -> vertical split with wrist first
    const vertical = applySplitDrop(base.splitRoot, "wrist", "top", "top");
    expect(vertical.type).toBe("split");
    if (vertical.type === "split") {
      expect(vertical.direction).toBe("vertical");
      expect(collectSplitLeafKeys(vertical)).toEqual(["wrist", "top"]);
    }

    // Drag wrist to right of top -> horizontal split with top first, wrist second
    const horizontal = applySplitDrop(vertical, "wrist", "top", "right");
    expect(horizontal.type).toBe("split");
    if (horizontal.type === "split") {
      expect(horizontal.direction).toBe("horizontal");
      expect(collectSplitLeafKeys(horizontal)).toEqual(["top", "wrist"]);
    }

    // Drag top to center of wrist -> swap camera keys
    const swapped = applySplitDrop(horizontal, "top", "wrist", "center");
    expect(collectSplitLeafKeys(swapped)).toEqual(["wrist", "top"]);
  });

  it("handles moving a sibling leaf node across a 3-camera split tree", () => {
    const base = createInitialWorkspaceLayout(["top", "left", "right"], 1200, 700);
    // Move "left" below "top" -> "right" collapses up, "top" splits vertically with "left"
    const moved = applySplitDrop(base.splitRoot, "left", "top", "bottom");
    expect(collectSplitLeafKeys(moved)).toHaveLength(3);
    expect(new Set(collectSplitLeafKeys(moved))).toEqual(new Set(["top", "left", "right"]));
    expect(moved.type).toBe("split");
    if (moved.type === "split") {
      expect(moved.first.type).toBe("split");
      if (moved.first.type === "split") {
        expect(moved.first.direction).toBe("vertical");
        expect(collectSplitLeafKeys(moved.first)).toEqual(["top", "left"]);
      }
      expect(moved.second.type).toBe("leaf");
      if (moved.second.type === "leaf") {
        expect(moved.second.cameraKey).toBe("right");
      }
    }
  });

  it("swaps corners when moving a PiP window to an occupied corner", () => {
    const keys = ["top", "left", "right"];
    const base = createInitialWorkspaceLayout(keys, 1200, 700);
    const focused = enterFocusMode(base, "top", keys);

    expect(focused.focus.pips.left.corner).toBe("bottom-right");
    expect(focused.focus.pips.right.corner).toBe("bottom-left");

    const swapped = movePipToCorner(focused, "left", "bottom-left");
    expect(swapped.focus.pips.left.corner).toBe("bottom-left");
    expect(swapped.focus.pips.right.corner).toBe("bottom-right");
  });

  it("swaps PiP with main camera and preserves PiP corner and width", () => {
    const keys = ["top", "wrist"];
    const base = createInitialWorkspaceLayout(keys, 1200, 700);
    let focused = enterFocusMode(base, "top", keys);
    focused = resizePipWidth(focused, "wrist", 0.35);

    const swapped = swapPipWithMain(focused, "wrist");
    expect(swapped.focus.mainCameraKey).toBe("wrist");
    expect(swapped.focus.pips.wrist).toBeUndefined();
    expect(swapped.focus.pips.top).toEqual({ corner: "bottom-right", widthPct: 0.35 });
  });

  it("caps initial Focus PiPs at 3 and restores 4th+ camera into top-left corner", () => {
    const keys = ["cam1", "cam2", "cam3", "cam4", "cam5"];
    const base = createInitialWorkspaceLayout(keys, 1200, 700);
    const focused = enterFocusMode(base, "cam1", keys);

    expect(Object.keys(focused.focus.pips)).toEqual(["cam2", "cam3", "cam4"]);
    expect(focused.focus.pips.cam2.corner).toBe("bottom-right");
    expect(focused.focus.pips.cam3.corner).toBe("bottom-left");
    expect(focused.focus.pips.cam4.corner).toBe("top-right");
    expect(focused.focus.hiddenCameraKeys).toEqual(["cam5"]);

    // Restore 5th camera -> placed in top-left
    const withFifth = restoreHiddenCamera(focused, "cam5");
    expect(withFifth.focus.pips.cam5.corner).toBe("top-left");
    expect(withFifth.focus.hiddenCameraKeys).toEqual([]);

    // Hide cam2 -> free corner is bottom-right, restore cam2 -> back into bottom-right
    const hidden = hidePipCamera(withFifth, "cam2");
    expect(hidden.focus.hiddenCameraKeys).toEqual(["cam2"]);
    const restored = restoreHiddenCamera(hidden, "cam2");
    expect(restored.focus.pips.cam2.corner).toBe("bottom-right");
    expect(restored.focus.hiddenCameraKeys).toEqual([]);

    // Back to split mode
    expect(exitFocusMode(restored).mode).toBe("split");
  });

  it("computes geometry for all cameras in split, focus, and solo modes", () => {
    const keys = ["top", "left", "right", "rear", "overhead"];
    const base = createInitialWorkspaceLayout(keys, 1000, 600);

    // 1) Split mode: every camera visible, zero-gap coverage
    const splitGeo = computeWorkspaceGeometry({
      containerWidth: 1000,
      containerHeight: 600,
      topOffset: 32,
      layout: base,
      soloCameraKey: null,
      cameraKeys: keys,
    });
    expect(splitGeo.dividers.length).toBe(4);
    for (const key of keys) {
      expect(splitGeo.rects[key].visible).toBe(true);
      expect(splitGeo.rects[key].role).toBe("split");
      expect(splitGeo.rects[key].width).toBeGreaterThan(0);
      expect(splitGeo.rects[key].height).toBeGreaterThan(0);
    }

    // 2) Focus mode: main fills viewport, 3 PiPs visible, overhead hidden
    const focused = enterFocusMode(base, "top", keys);
    const focusGeo = computeWorkspaceGeometry({
      containerWidth: 1000,
      containerHeight: 600,
      topOffset: 32,
      layout: focused,
      soloCameraKey: null,
      cameraKeys: keys,
    });
    expect(focusGeo.rects.top).toMatchObject({
      left: 0,
      top: 32,
      width: 1000,
      height: 568,
      role: "main",
      visible: true,
    });
    expect(focusGeo.rects.left.role).toBe("pip");
    expect(focusGeo.rects.left.visible).toBe(true);
    expect(focusGeo.rects.overhead.visible).toBe(false);
    expect(focusGeo.rects.overhead.width).toBe(0);

    // 3) Solo mode: only solo camera visible
    const soloGeo = computeWorkspaceGeometry({
      containerWidth: 1000,
      containerHeight: 600,
      topOffset: 32,
      layout: focused,
      soloCameraKey: "right",
      cameraKeys: keys,
    });
    expect(soloGeo.rects.right).toMatchObject({
      left: 0,
      top: 32,
      width: 1000,
      height: 568,
      role: "solo",
      visible: true,
    });
    for (const other of ["top", "left", "rear", "overhead"]) {
      expect(soloGeo.rects[other].visible).toBe(false);
    }
  });

  it("caches resolved camera aspect ratios across transient missing dimensions", () => {
    const initial = resolveCachedCameraAspectRatio("ds-1", "wrist", { width: 640, height: 480 });
    expect(initial).toBeCloseTo(4 / 3);

    // Episode switch / loading state without dimensions reuses cached 4:3 instead of 16:9
    const fallback = resolveCachedCameraAspectRatio("ds-1", "wrist", { width: null, height: null });
    expect(fallback).toBeCloseTo(4 / 3);
  });

  it("persists per camera-combo layout and falls back safely on invalid localStorage data", () => {
    const keys = ["top", "wrist"];
    const storageKey = buildWorkspaceStorageKey(["wrist", "top"]);
    expect(storageKey).toBe("rovon.video_workspace.v1.top+wrist");

    const layout = enterFocusMode(
      createInitialWorkspaceLayout(keys, 1200, 700),
      "top",
      keys,
    );
    saveWorkspaceLayout(keys, layout);
    expect(loadSavedWorkspaceLayout(keys)).toEqual(layout);

    // 1) Malformed JSON
    mockWin.storage.setItem(storageKey, "{broken");
    expect(loadSavedWorkspaceLayout(keys)).toBeNull();
    expect(mockWin.storage.getItem(storageKey)).toBeNull();

    // 2) Missing or unknown camera key
    mockWin.storage.setItem(
      storageKey,
      JSON.stringify({
        ...layout,
        focus: { ...layout.focus, mainCameraKey: "unknown_cam" },
      }),
    );
    expect(loadSavedWorkspaceLayout(keys)).toBeNull();

    // 3) Duplicate PiP corners
    const threeKeys = ["top", "left", "right"];
    const threeFocus = enterFocusMode(
      createInitialWorkspaceLayout(threeKeys, 1200, 700),
      "top",
      threeKeys,
    );
    mockWin.storage.setItem(
      buildWorkspaceStorageKey(threeKeys),
      JSON.stringify({
        ...threeFocus,
        focus: {
          ...threeFocus.focus,
          pips: {
            left: { corner: "bottom-right", widthPct: 0.24 },
            right: { corner: "bottom-right", widthPct: 0.24 },
          },
        },
      }),
    );
    expect(loadSavedWorkspaceLayout(threeKeys)).toBeNull();

    // Clear removes stored entry
    saveWorkspaceLayout(keys, layout);
    clearSavedWorkspaceLayout(keys);
    expect(loadSavedWorkspaceLayout(keys)).toBeNull();
  });
});
