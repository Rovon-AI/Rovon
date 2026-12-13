import { Loader2, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AVATAR_CROP_OUTPUT_PX,
  AVATAR_MAX_ZOOM,
  AVATAR_MIN_ZOOM,
  clampCropOffset,
  computeBaseScale,
  computeSourceCropRect,
  type CropOffset,
} from "@/lib/avatarCrop";
import { useLocale } from "@/lib/i18n";

const CROP_STAGE_SIZE = 280;
const CROP_CIRCLE_RADIUS = CROP_STAGE_SIZE / 2 - 2;
const ZOOM_STEP = 0.15;

interface AvatarCropDialogProps {
  open: boolean;
  file: File | null;
  isSaving: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (blob: Blob) => Promise<void>;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

export function AvatarCropDialog({
  open,
  file,
  isSaving,
  onOpenChange,
  onConfirm,
}: AvatarCropDialogProps) {
  const { messages } = useLocale();
  const c = messages.settings.profile.cropDialog;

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
        setErrorMessage(c.exportError);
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
        setErrorMessage(c.exportError);
        return;
      }
      await onConfirm(blob);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const cx = CROP_STAGE_SIZE / 2;
  const cy = CROP_STAGE_SIZE / 2;
  const r = CROP_CIRCLE_RADIUS;
  const overlayPath = `M 0 0 H ${CROP_STAGE_SIZE} V ${CROP_STAGE_SIZE} H 0 Z M ${cx} ${cy - r} A ${r} ${r} 0 1 0 ${cx} ${cy + r} A ${r} ${r} 0 1 0 ${cx} ${cy - r} Z`;

  return (
    <Dialog open={open} onOpenChange={(next) => !isSaving && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md rounded-md border border-neutral-200 bg-white p-5 shadow-md dark:border-neutral-800 dark:bg-neutral-900">
        <DialogHeader>
          <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
            {c.title}
          </DialogTitle>
          <DialogDescription className="text-xs text-neutral-600 dark:text-neutral-400">
            {c.description}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col items-center gap-4 py-1">
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            onWheel={handleWheel}
            style={{ width: CROP_STAGE_SIZE, height: CROP_STAGE_SIZE }}
            className="relative overflow-hidden rounded border border-neutral-300 bg-neutral-950 touch-none select-none cursor-grab active:cursor-grabbing dark:border-neutral-700"
          >
            {objectUrl && (
              <img
                ref={imgRef}
                src={objectUrl}
                alt={c.previewAlt}
                draggable={false}
                onLoad={(event) => {
                  const target = event.currentTarget;
                  if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                    setImageSize({ width: target.naturalWidth, height: target.naturalHeight });
                    setOffset({ x: 0, y: 0 });
                    setZoom(AVATAR_MIN_ZOOM);
                  } else {
                    setErrorMessage(c.loadError);
                  }
                }}
                onError={() => setErrorMessage(c.loadError)}
                style={
                  imageSize
                    ? {
                        width: `${imageSize.width * activeScale}px`,
                        height: `${imageSize.height * activeScale}px`,
                        maxWidth: "none",
                        maxHeight: "none",
                        transform: `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px))`,
                      }
                    : { opacity: 0 }
                }
                className="pointer-events-none absolute top-1/2 left-1/2"
              />
            )}

            <svg
              width={CROP_STAGE_SIZE}
              height={CROP_STAGE_SIZE}
              viewBox={`0 0 ${CROP_STAGE_SIZE} ${CROP_STAGE_SIZE}`}
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
            >
              <path d={overlayPath} fillRule="evenodd" fill="rgba(10, 10, 15, 0.6)" />
              <circle
                cx={cx}
                cy={cy}
                r={r}
                fill="none"
                stroke="rgba(255, 255, 255, 0.85)"
                strokeWidth={1.5}
              />
            </svg>
          </div>

          <div className="flex w-full max-w-[280px] items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!imageSize || zoom <= AVATAR_MIN_ZOOM || isSaving}
              onClick={() => updateZoom(zoom - ZOOM_STEP)}
              aria-label={c.zoomOutLabel}
              className="h-8 w-8 shrink-0 rounded border-neutral-300 dark:border-neutral-700"
            >
              <ZoomOut className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Button>
            <input
              type="range"
              aria-label={c.zoomSliderLabel}
              min={AVATAR_MIN_ZOOM}
              max={AVATAR_MAX_ZOOM}
              step={0.05}
              value={zoom}
              disabled={!imageSize || isSaving}
              onChange={(event) => updateZoom(Number(event.target.value))}
              className="h-1.5 w-full cursor-pointer accent-[#0a4c95] dark:accent-blue-500"
            />
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!imageSize || zoom >= AVATAR_MAX_ZOOM || isSaving}
              onClick={() => updateZoom(zoom + ZOOM_STEP)}
              aria-label={c.zoomInLabel}
              className="h-8 w-8 shrink-0 rounded border-neutral-300 dark:border-neutral-700"
            >
              <ZoomIn className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!imageSize || isSaving}
              onClick={handleReset}
              title={c.resetButton}
              aria-label={c.resetButton}
              className="h-8 w-8 shrink-0 rounded border-neutral-300 dark:border-neutral-700"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
            </Button>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="w-full rounded border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
            >
              {errorMessage}
            </div>
          )}
        </div>

        <DialogFooter className="mt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isSaving}
            onClick={() => onOpenChange(false)}
            className="h-9 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
          >
            {c.cancelButton}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!imageSize || isSaving}
            onClick={() => void handleConfirm()}
            className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />}
            <span>{isSaving ? c.savingButton : c.saveButton}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
