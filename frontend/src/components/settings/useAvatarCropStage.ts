import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  AVATAR_CROP_OUTPUT_PX,
  AVATAR_MAX_ZOOM,
  AVATAR_MIN_ZOOM,
  clampCropOffset,
  computeBaseScale,
  computeSourceCropRect,
  type CropOffset,
} from "@/lib/avatarCrop";

export const CROP_STAGE_SIZE = 280;
export const CROP_CIRCLE_RADIUS = CROP_STAGE_SIZE / 2 - 2;
export const ZOOM_STEP = 0.15;

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

export function useAvatarCropStage(options: {
  open: boolean;
  file: File | null;
  isSaving: boolean;
  exportErrorLabel: string;
  onConfirm: (blob: Blob) => Promise<void>;
}) {
  const { open, file, isSaving, exportErrorLabel, onConfirm } = options;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState<number>(AVATAR_MIN_ZOOM);
  const [offset, setOffset] = useState<CropOffset>({ x: 0, y: 0 });
  const [errorMessage, setErrorMessage] = useState<string>("");

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startOffset: CropOffset;
  } | null>(null);

  useEffect(() => {
    if (!open || !file) {
      setObjectUrl(null);
      setImageSize(null);
      setZoom(AVATAR_MIN_ZOOM);
      setOffset({ x: 0, y: 0 });
      setErrorMessage("");
      return;
    }

    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setImageSize(null);
    setZoom(AVATAR_MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
    setErrorMessage("");

    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file, open]);

  const baseScale = imageSize
    ? computeBaseScale(imageSize.width, imageSize.height, CROP_STAGE_SIZE)
    : 1;
  const activeScale = baseScale * zoom;

  const updateZoom = useCallback(
    (nextZoomRaw: number) => {
      const clampedZoom = Math.min(AVATAR_MAX_ZOOM, Math.max(AVATAR_MIN_ZOOM, nextZoomRaw));
      setZoom(clampedZoom);
      if (imageSize) {
        const nextScale =
          computeBaseScale(imageSize.width, imageSize.height, CROP_STAGE_SIZE) * clampedZoom;
        setOffset((prev) =>
          clampCropOffset(
            prev.x,
            prev.y,
            imageSize.width,
            imageSize.height,
            nextScale,
            CROP_STAGE_SIZE,
          ),
        );
      }
    },
    [imageSize],
  );

  const handleReset = () => {
    setZoom(AVATAR_MIN_ZOOM);
    setOffset({ x: 0, y: 0 });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!imageSize || isSaving) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffset: offset,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !imageSize) {
      return;
    }
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    setOffset(
      clampCropOffset(
        drag.startOffset.x + dx,
        drag.startOffset.y + dy,
        imageSize.width,
        imageSize.height,
        activeScale,
        CROP_STAGE_SIZE,
      ),
    );
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId === event.pointerId) {
      dragStateRef.current = null;
    }
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!imageSize || isSaving) {
      return;
    }
    event.preventDefault();
    const delta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
    updateZoom(zoom + delta);
  };

  const handleConfirm = async () => {
    const imgEl = imgRef.current;
    if (!imgEl || !imageSize || isSaving) {
      return;
    }
    setErrorMessage("");
    try {
      const rect = computeSourceCropRect(
        imageSize.width,
        imageSize.height,
        activeScale,
        offset.x,
        offset.y,
        CROP_STAGE_SIZE,
      );
      const canvas = document.createElement("canvas");
      canvas.width = AVATAR_CROP_OUTPUT_PX;
      canvas.height = AVATAR_CROP_OUTPUT_PX;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setErrorMessage(exportErrorLabel);
        return;
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(
        imgEl,
        rect.sx,
        rect.sy,
        rect.sw,
        rect.sh,
        0,
        0,
        AVATAR_CROP_OUTPUT_PX,
        AVATAR_CROP_OUTPUT_PX,
      );

      let blob = await canvasToBlob(canvas, "image/webp", 0.92);
      if (!blob) {
        blob = await canvasToBlob(canvas, "image/png");
      }
      if (!blob) {
        setErrorMessage(exportErrorLabel);
        return;
      }
      await onConfirm(blob);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    objectUrl,
    imageSize,
    setImageSize,
    zoom,
    setZoom,
    offset,
    setOffset,
    activeScale,
    errorMessage,
    setErrorMessage,
    imgRef,
    updateZoom,
    handleReset,
    handlePointerDown,
    handlePointerMove,
    handlePointerEnd,
    handleWheel,
    handleConfirm,
  };
}
