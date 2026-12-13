export const AVATAR_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const AVATAR_CROP_OUTPUT_PX = 256;
export const AVATAR_MIN_ZOOM = 1;
export const AVATAR_MAX_ZOOM = 3;

export const ALLOWED_AVATAR_MIME_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export interface CropOffset {
  x: number;
  y: number;
}

export interface SourceCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * Compute the minimum CSS scale that makes the image completely cover the square viewport.
 */
export function computeBaseScale(
  imageWidth: number,
  imageHeight: number,
  viewportSize: number,
): number {
  if (imageWidth <= 0 || imageHeight <= 0 || viewportSize <= 0) {
    return 1;
  }
  return viewportSize / Math.min(imageWidth, imageHeight);
}

/**
 * Clamp pan offsets so the circular crop window never exposes empty background margins.
 */
export function clampCropOffset(
  offsetX: number,
  offsetY: number,
  imageWidth: number,
  imageHeight: number,
  scale: number,
  viewportSize: number,
): CropOffset {
  if (imageWidth <= 0 || imageHeight <= 0 || scale <= 0 || viewportSize <= 0) {
    return { x: 0, y: 0 };
  }
  const renderedWidth = imageWidth * scale;
  const renderedHeight = imageHeight * scale;
  const maxOffsetX = Math.max(0, (renderedWidth - viewportSize) / 2);
  const maxOffsetY = Math.max(0, (renderedHeight - viewportSize) / 2);

  return {
    x: Math.min(maxOffsetX, Math.max(-maxOffsetX, offsetX)) || 0,
    y: Math.min(maxOffsetY, Math.max(-maxOffsetY, offsetY)) || 0,
  };
}

/**
 * Map the centered viewport square back into source image pixel coordinates for canvas cropping.
 */
export function computeSourceCropRect(
  imageWidth: number,
  imageHeight: number,
  scale: number,
  offsetX: number,
  offsetY: number,
  viewportSize: number,
): SourceCropRect {
  if (imageWidth <= 0 || imageHeight <= 0 || scale <= 0 || viewportSize <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, imageWidth), sh: Math.max(1, imageHeight) };
  }
  const clamped = clampCropOffset(
    offsetX,
    offsetY,
    imageWidth,
    imageHeight,
    scale,
    viewportSize,
  );
  const sw = Math.min(imageWidth, viewportSize / scale);
  const sh = Math.min(imageHeight, viewportSize / scale);
  const rawSx = imageWidth / 2 - (viewportSize / 2 + clamped.x) / scale;
  const rawSy = imageHeight / 2 - (viewportSize / 2 + clamped.y) / scale;

  return {
    sx: Math.min(Math.max(0, rawSx), Math.max(0, imageWidth - sw)),
    sy: Math.min(Math.max(0, rawSy), Math.max(0, imageHeight - sh)),
    sw,
    sh,
  };
}

/**
 * Derive 1-2 uppercase initials safely for Unicode display names or usernames.
 */
export function getUserInitials(displayName: string, username: string): string {
  const source = (displayName || username || "?").trim();
  const chars = Array.from(source);
  return (chars.slice(0, 2).join("") || "?").toUpperCase();
}
