import { describe, expect, it } from "vitest";
import {
  computeCameraGridLayout,
  computeScrubCanvasSize,
  computeSpriteContentCrop,
  DEFAULT_CAMERA_ASPECT_RATIO,
  MAX_CAMERA_ASPECT_RATIO,
  MIN_CAMERA_ASPECT_RATIO,
  MIN_FIT_MEDIA_HEIGHT_PX,
  MIN_FIT_TILE_WIDTH_PX,
  resolveCameraAspectRatio,
  SCRUB_CANVAS_MAX_DIMENSION_PX,
  SPRITE_EDGE_CROP_INSET_PX,
  TILE_HEADER_HEIGHT_PX,
} from "@/lib/cameraLayout";

describe("cameraLayout", () => {
  it("resolves aspect ratio with safe clamping and 16:9 fallback", () => {
    expect(resolveCameraAspectRatio(640, 480)).toBeCloseTo(4 / 3, 6);
    expect(resolveCameraAspectRatio(100, 1000)).toBe(MIN_CAMERA_ASPECT_RATIO);
    expect(resolveCameraAspectRatio(1000, 100)).toBe(MAX_CAMERA_ASPECT_RATIO);
    expect(resolveCameraAspectRatio(null, 480)).toBe(DEFAULT_CAMERA_ASPECT_RATIO);
    expect(resolveCameraAspectRatio(640, 0)).toBe(DEFAULT_CAMERA_ASPECT_RATIO);
    expect(resolveCameraAspectRatio(Number.NaN, 480)).toBe(DEFAULT_CAMERA_ASPECT_RATIO);
  });

  it("computes scrub canvas pixel dimensions preserving orientation", () => {
    expect(computeScrubCanvasSize(640, 480, 160, 90)).toEqual({
      width: SCRUB_CANVAS_MAX_DIMENSION_PX,
      height: Math.round(SCRUB_CANVAS_MAX_DIMENSION_PX / (4 / 3)),
    });
    expect(computeScrubCanvasSize(480, 640, 160, 90)).toEqual({
      width: Math.round(SCRUB_CANVAS_MAX_DIMENSION_PX * (480 / 640)),
      height: SCRUB_CANVAS_MAX_DIMENSION_PX,
    });
    expect(computeScrubCanvasSize(null, null, 160, 90)).toEqual({
      width: 160,
      height: 90,
    });
  });

  it("crops letterbox and pillarbox padding from sprite tiles with seam inset", () => {
    // 4:3 camera packed inside a 16:9 tile (160x90) -> pillarboxed left/right.
    const pillarbox = computeSpriteContentCrop(640, 480, 160, 90);
    // fittedH = 90, fittedW = round(640 / (480 / 90)) = 120, rawOffsetX = 20, insetX = 1.
    expect(pillarbox).toEqual({
      offsetX: 20 + SPRITE_EDGE_CROP_INSET_PX,
      offsetY: 0,
      width: 120 - SPRITE_EDGE_CROP_INSET_PX * 2,
      height: 90,
    });

    // 2:1 ultrawide camera packed inside a 16:9 tile (160x90) -> letterboxed top/bottom.
    const letterbox = computeSpriteContentCrop(1000, 500, 160, 90);
    // fittedW = 160, fittedH = 80, rawOffsetY = 5, insetY = 1.
    expect(letterbox).toEqual({
      offsetX: 0,
      offsetY: 5 + SPRITE_EDGE_CROP_INSET_PX,
      width: 160,
      height: 80 - SPRITE_EDGE_CROP_INSET_PX * 2,
    });

    // Exact 16:9 match has zero padding and zero inset.
    expect(computeSpriteContentCrop(1280, 720, 160, 90)).toEqual({
      offsetX: 0,
      offsetY: 0,
      width: 160,
      height: 90,
    });

    // Unknown dimensions return full tile uncropped.
    expect(computeSpriteContentCrop(null, null, 160, 90)).toEqual({
      offsetX: 0,
      offsetY: 0,
      width: 160,
      height: 90,
    });
  });

  it("computes optimal camera grid layout and falls back to scroll when cramped", () => {
    // Empty or invalid panel returns safe defaults.
    expect(computeCameraGridLayout(0, 600, [{ width: 640, height: 480 }])).toEqual({
      columns: 1,
      tileWidth: MIN_FIT_TILE_WIDTH_PX,
      tileHeight: MIN_FIT_MEDIA_HEIGHT_PX + TILE_HEADER_HEIGHT_PX,
      mediaHeight: MIN_FIT_MEDIA_HEIGHT_PX,
      gap: 12,
      padding: 12,
      needsScroll: false,
    });

    // Wide panel with 2 cameras should arrange side-by-side (2 columns).
    const twoWide = computeCameraGridLayout(1200, 500, [
      { width: 640, height: 480 },
      { width: 640, height: 480 },
    ]);
    expect(twoWide.columns).toBe(2);
    expect(twoWide.needsScroll).toBe(false);
    expect(twoWide.tileHeight).toBe(twoWide.mediaHeight + TILE_HEADER_HEIGHT_PX);
    expect(twoWide.tileWidth * 2 + twoWide.gap + twoWide.padding * 2).toBeLessThanOrEqual(1200);

    // 4 cameras in a balanced desktop panel fit in a 2x2 grid without scrolling.
    const fourBalanced = computeCameraGridLayout(1000, 700, [
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
    ]);
    expect(fourBalanced.columns).toBe(2);
    expect(fourBalanced.needsScroll).toBe(false);

    // Many cameras in a very short panel trigger scroll fallback.
    const cramped = computeCameraGridLayout(420, 180, [
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
      { width: 640, height: 480 },
    ]);
    expect(cramped.needsScroll).toBe(true);
    expect(cramped.mediaHeight).toBeGreaterThanOrEqual(MIN_FIT_MEDIA_HEIGHT_PX);
  });
});
