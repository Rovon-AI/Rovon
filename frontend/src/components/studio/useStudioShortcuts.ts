import { useEffect, useRef } from "react";
import type { EpisodeSummary } from "@/types/rovon";

type ArrowNavigationMode = "single" | "range" | "focus";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export interface KeyboardShortcutHandlers {
  visibleEpisodesRef: React.RefObject<EpisodeSummary[]>;
  modalOpen: boolean;
  canEdit: boolean;
  frameSkipStep: number;
  onNavigateEpisodeDelta: (
    delta: number,
    mode: ArrowNavigationMode,
    options?: { debounceMedia?: boolean },
  ) => void;
  onToggleFocusedSelection: () => void;
  onClearMultiSelection: () => void;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onTrimIn: () => void;
  onTrimOut: () => void;
  onSplitCurrent: () => void;
  onAddSubtaskBoundary?: () => void;
  onJumpPrevSubtaskBoundary?: () => void;
  onJumpNextSubtaskBoundary?: () => void;
  onDeleteSelected: () => void;
  onUndo: () => void;
  onRedo: () => void;
}

export function useStudioShortcuts(handlers: KeyboardShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const pendingArrowDeltaRef = useRef<number>(0);
  const pendingArrowModeRef = useRef<ArrowNavigationMode>("single");
  const arrowRafIdRef = useRef<number | null>(null);

  useEffect(() => {
    const flushPendingArrow = () => {
      if (arrowRafIdRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(arrowRafIdRef.current);
        arrowRafIdRef.current = null;
      }
      const delta = pendingArrowDeltaRef.current;
      const resolvedMode = pendingArrowModeRef.current;
      pendingArrowDeltaRef.current = 0;
      if (delta === 0) {
        return;
      }
      handlersRef.current.onNavigateEpisodeDelta(delta, resolvedMode, {
        debounceMedia: true,
      });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const h = handlersRef.current;
      if (h.modalOpen || isEditableTarget(event.target)) {
        return;
      }

      const lowerKey = event.key.toLowerCase();
      const hasCtrlOrMeta = event.metaKey || event.ctrlKey;

      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const list = h.visibleEpisodesRef.current;
        if (list.length === 0) {
          return;
        }
        event.preventDefault();

        const mode: ArrowNavigationMode = hasCtrlOrMeta
          ? "focus"
          : event.shiftKey && h.canEdit
            ? "range"
            : "single";
        const step = event.key === "ArrowUp" ? -1 : 1;

        if (pendingArrowDeltaRef.current !== 0 && pendingArrowModeRef.current !== mode) {
          pendingArrowDeltaRef.current = step;
        } else {
          // Coalesce OS key-repeat events into a single move per animation frame to prevent UI lockups.
          pendingArrowDeltaRef.current += step;
        }
        pendingArrowModeRef.current = mode;

        if (arrowRafIdRef.current !== null || typeof window === "undefined") {
          return;
        }
        arrowRafIdRef.current = window.requestAnimationFrame(() => {
          arrowRafIdRef.current = null;
          flushPendingArrow();
        });
        return;
      }

      if (hasCtrlOrMeta) {
        if (!h.canEdit) {
          return;
        }
        if (event.code === "Space") {
          event.preventDefault();
          // Flush any coalesced arrow navigation so Ctrl+Space toggles the latest focused episode.
          flushPendingArrow();
          h.onToggleFocusedSelection();
          return;
        }
        if (lowerKey === "z") {
          event.preventDefault();
          if (event.shiftKey) {
            h.onRedo();
          } else {
            h.onUndo();
          }
        } else if (lowerKey === "y" && event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          h.onRedo();
        }
        return;
      }

      if (event.code === "Space") {
        event.preventDefault();
        h.onTogglePlay();
      } else if (event.key === "Escape") {
        if (!h.canEdit) return;
        h.onClearMultiSelection();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? -h.frameSkipStep : -1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? h.frameSkipStep : 1);
      } else if (lowerKey === "i") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onTrimIn();
      } else if (lowerKey === "o") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onTrimOut();
      } else if (lowerKey === "s") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onSplitCurrent();
      } else if (lowerKey === "b") {
        if (!h.canEdit || !h.onAddSubtaskBoundary) return;
        event.preventDefault();
        h.onAddSubtaskBoundary();
      } else if (event.key === "[") {
        if (!h.onJumpPrevSubtaskBoundary) return;
        event.preventDefault();
        h.onJumpPrevSubtaskBoundary();
      } else if (event.key === "]") {
        if (!h.onJumpNextSubtaskBoundary) return;
        event.preventDefault();
        h.onJumpNextSubtaskBoundary();
      } else if (event.key === "Delete" || event.key === "Backspace") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onDeleteSelected();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (arrowRafIdRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(arrowRafIdRef.current);
        arrowRafIdRef.current = null;
      }
      pendingArrowDeltaRef.current = 0;
    };
  }, []);
}
