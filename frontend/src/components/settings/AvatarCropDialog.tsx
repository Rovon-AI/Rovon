import { Loader2, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import {
  CROP_CIRCLE_RADIUS,
  CROP_STAGE_SIZE,
  useAvatarCropStage,
  ZOOM_STEP,
} from "@/components/settings/useAvatarCropStage";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AVATAR_MAX_ZOOM, AVATAR_MIN_ZOOM } from "@/lib/avatarCrop";
import { useLocale } from "@/lib/i18n";

interface AvatarCropDialogProps {
  open: boolean;
  file: File | null;
  isSaving: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (blob: Blob) => Promise<void>;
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

  const {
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
  } = useAvatarCropStage({
    open,
    file,
    isSaving,
    exportErrorLabel: c.exportError,
    onConfirm,
  });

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
