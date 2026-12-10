export const DEFAULT_CAMERA_ASPECT_RATIO = 16 / 9;
export const MIN_CAMERA_ASPECT_RATIO = 0.5;
export const MAX_CAMERA_ASPECT_RATIO = 3.0;
export const TILE_HEADER_HEIGHT_PX = 28;
export const MIN_FIT_TILE_WIDTH_PX = 160;
export const MIN_FIT_MEDIA_HEIGHT_PX = 96;
export const SCROLL_FALLBACK_TILE_MIN_WIDTH_PX = 220;
export const SCRUB_CANVAS_MAX_DIMENSION_PX = 320;
// Why 1px inset: trims WebP chroma-subsampling bleed along baked-in pillarbox/letterbox seams.
export const SPRITE_EDGE_CROP_INSET_PX = 1;

export interface CameraDimensions {
  width: number | null;
  height: number | null;
}

export interface Size2D {
  width: number;
  height: number;
}

export interface SpriteContentCrop {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface CameraGridLayout {
  columns: number;
  tileWidth: number;
  tileHeight: number;
  mediaHeight: number;
  gap: number;
  padding: number;
  needsScroll: boolean;
}

/**
 * Clamp a camera's aspect ratio into a safe display range, falling back to 16:9 when unknown.
 */
export function resolveCameraAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
): number {
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const raw = width / height;
    return Math.min(Math.max(raw, MIN_CAMERA_ASPECT_RATIO), MAX_CAMERA_ASPECT_RATIO);
  }
  return DEFAULT_CAMERA_ASPECT_RATIO;
}

/**
 * Compute intrinsic `<canvas>` pixel dimensions matching the camera's natural aspect ratio.
 */
export function computeScrubCanvasSize(
  width: number | null | undefined,
  height: number | null | undefined,
  fallbackWidth: number,
  fallbackHeight: number,
): Size2D {
  if (
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    const ratio = resolveCameraAspectRatio(width, height);
    if (ratio >= 1) {
      const w = SCRUB_CANVAS_MAX_DIMENSION_PX;
      const h = Math.max(1, Math.round(w / ratio));
      return { width: w, height: h };
    }
    const h = SCRUB_CANVAS_MAX_DIMENSION_PX;
    const w = Math.max(1, Math.round(h * ratio));
    return { width: w, height: h };
  }
  return { width: fallbackWidth, height: fallbackHeight };
}

/**
 * Compute the active content rectangle inside a fixed-aspect sprite tile so baked-in padding is cropped out.
 */
export function computeSpriteContentCrop(
  camWidth: number | null | undefined,
  camHeight: number | null | undefined,
  tileWidth: number,
  tileHeight: number,
): SpriteContentCrop {
  if (
    typeof camWidth !== "number" ||
    typeof camHeight !== "number" ||
    !Number.isFinite(camWidth) ||
    !Number.isFinite(camHeight) ||
    camWidth <= 0 ||
    camHeight <= 0
  ) {
    return { offsetX: 0, offsetY: 0, width: tileWidth, height: tileHeight };
  }

  // Mirror Pillow ImageOps.contain(img, (tileWidth, tileHeight)) centering math.
  const xRatio = camWidth / tileWidth;
  const yRatio = camHeight / tileHeight;
  let fittedW: number;
  let fittedH: number;
  if (xRatio > yRatio) {
    fittedW = tileWidth;
    fittedH = Math.max(1, Math.min(tileHeight, Math.round(camHeight / xRatio)));
  } else {
    fittedH = tileHeight;
    fittedW = Math.max(1, Math.min(tileWidth, Math.round(camWidth / yRatio)));
  }

  const rawOffsetX = Math.floor((tileWidth - fittedW) / 2);
  const rawOffsetY = Math.floor((tileHeight - fittedH) / 2);
  const insetX = rawOffsetX > 0 && fittedW > SPRITE_EDGE_CROP_INSET_PX * 2 ? SPRITE_EDGE_CROP_INSET_PX : 0;
  const insetY = rawOffsetY > 0 && fittedH > SPRITE_EDGE_CROP_INSET_PX * 2 ? SPRITE_EDGE_CROP_INSET_PX : 0;

  return {
    offsetX: rawOffsetX + insetX,
    offsetY: rawOffsetY + insetY,
    width: fittedW - insetX * 2,
    height: fittedH - insetY * 2,
  };
}

/**
 * Fit all camera tiles inside the current panel box by maximizing total visible media area.
 */
export function computeCameraGridLayout(
  panelWidth: number,
  panelHeight: number,
  cameras: ReadonlyArray<CameraDimensions>,
): CameraGridLayout {
  if (
    cameras.length === 0 ||
    !Number.isFinite(panelWidth) ||
    !Number.isFinite(panelHeight) ||
    panelWidth <= 0 ||
    panelHeight <= 0
  ) {
    return {
      columns: 1,
      tileWidth: MIN_FIT_TILE_WIDTH_PX,
      tileHeight: MIN_FIT_MEDIA_HEIGHT_PX + TILE_HEADER_HEIGHT_PX,
      mediaHeight: MIN_FIT_MEDIA_HEIGHT_PX,
      gap: 12,
      padding: 12,
      needsScroll: false,
    };
  }

  const minDim = Math.min(panelWidth, panelHeight);
  // Keep outer padding and inter-tile gap tight so camera feeds fill available viewport height.
  const [padding, gap] =
    panelWidth < 460 || minDim < 300
      ? [6, 6]
      : panelWidth < 820 || minDim < 500
        ? [8, 8]
        : [10, 10];

  const innerW = Math.max(1, panelWidth - padding * 2);
  const innerH = Math.max(1, panelHeight - padding * 2);
  const ratios = cameras.map((cam) => resolveCameraAspectRatio(cam.width, cam.height));

  let best: (CameraGridLayout & { area: number; rows: number }) | null = null;

  for (let cols = 1; cols <= cameras.length; cols += 1) {
    const rows = Math.ceil(cameras.length / cols);
    const availCellW = (innerW - gap * (cols - 1)) / cols;
    const availCellH = (innerH - gap * (rows - 1)) / rows;
    const availMediaH = availCellH - TILE_HEADER_HEIGHT_PX;
    if (availCellW <= 0 || availMediaH <= 0) {
      continue;
    }

    let totalArea = 0;
    let maxDrawW = 0;
    let maxDrawH = 0;
    for (const ratio of ratios) {
      const drawW = Math.min(availCellW, availMediaH * ratio);
      const drawH = drawW / ratio;
      totalArea += drawW * drawH;
      if (drawW > maxDrawW) {
        maxDrawW = drawW;
      }
      if (drawH > maxDrawH) {
        maxDrawH = drawH;
      }
    }

    const tileWidth = Math.max(1, Math.floor(maxDrawW));
    const mediaHeight = Math.max(1, Math.floor(maxDrawH));
    const tileHeight = mediaHeight + TILE_HEADER_HEIGHT_PX;

    if (tileWidth < MIN_FIT_TILE_WIDTH_PX || mediaHeight < MIN_FIT_MEDIA_HEIGHT_PX) {
      continue;
    }

    if (
      best === null ||
      totalArea > best.area + 0.5 ||
      (Math.abs(totalArea - best.area) <= 0.5 && rows < best.rows)
    ) {
      best = {
        columns: cols,
        tileWidth,
        tileHeight,
        mediaHeight,
        gap,
        padding,
        needsScroll: false,
        area: totalArea,
        rows,
      };
    }
  }

  if (best !== null) {
    return {
      columns: best.columns,
      tileWidth: best.tileWidth,
      tileHeight: best.tileHeight,
      mediaHeight: best.mediaHeight,
      gap: best.gap,
      padding: best.padding,
      needsScroll: false,
    };
  }

  const columns = Math.max(
    1,
    Math.min(
      cameras.length,
      Math.floor((innerW + gap) / (SCROLL_FALLBACK_TILE_MIN_WIDTH_PX + gap)) || 1,
    ),
  );
  const tileWidth = Math.max(1, Math.floor((innerW - gap * (columns - 1)) / columns));
  const minRatio = Math.min(...ratios);
  const mediaHeight = Math.max(MIN_FIT_MEDIA_HEIGHT_PX, Math.floor(tileWidth / minRatio));
  const tileHeight = mediaHeight + TILE_HEADER_HEIGHT_PX;

  return {
    columns,
    tileWidth,
    tileHeight,
    mediaHeight,
    gap,
    padding,
    needsScroll: true,
  };
}
