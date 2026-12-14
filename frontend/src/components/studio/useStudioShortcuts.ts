import { useEffect, useRef } from "react";
import { clampNumber } from "@/lib/clipPlayback";
import type { EpisodeSummary } from "@/types/rovon";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export interface KeyboardShortcutHandlers {
  visibleEpisodesRef: React.RefObject<EpisodeSummary[]>;
  selectedEpisodeIdRef: React.RefObject<string>;
  modalOpen: boolean;
  canEdit: boolean;
  frameSkipStep: number;
  onSelectEpisode: (episodeId: string, options?: { debounceMedia?: boolean }) => void;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onTrimIn: () => void;
  onTrimOut: () => void;
  onSplitCurrent: () => void;
  onDeleteSelected: () => void;
  onUndo: () => void;
  onRedo: () => void;
}

export function useStudioShortcuts(handlers: KeyboardShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const pendingArrowDeltaRef = useRef<number>(0);
  const arrowRafIdRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const h = handlersRef.current;
      if (h.modalOpen || isEditableTarget(event.target)) {
        return;
      }

      const lowerKey = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
        if (!h.canEdit) {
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
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? -h.frameSkipStep : -1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? h.frameSkipStep : 1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const list = h.visibleEpisodesRef.current;
        if (list.length === 0) {
          return;
        }
        event.preventDefault();
        // Coalesce OS key-repeat events into a single move per animation frame to prevent UI lockups.
        pendingArrowDeltaRef.current += event.key === "ArrowUp" ? -1 : 1;
        if (arrowRafIdRef.current !== null || typeof window === "undefined") {
          return;
        }
        arrowRafIdRef.current = window.requestAnimationFrame(() => {
          arrowRafIdRef.current = null;
          const delta = pendingArrowDeltaRef.current;
          pendingArrowDeltaRef.current = 0;
          if (delta === 0) {
            return;
          }
          const latest = handlersRef.current;
          const episodes = latest.visibleEpisodesRef.current;
          if (episodes.length === 0) {
            return;
          }
          const currentId = latest.selectedEpisodeIdRef.current;
          const currentIdx = episodes.findIndex((ep) => ep.id === currentId);
          const nextIdx =
            currentIdx < 0 ? 0 : clampNumber(currentIdx + delta, 0, episodes.length - 1);
          const nextId = episodes[nextIdx]?.id;
          if (!nextId || nextId === currentId) {
            return;
          }
          latest.onSelectEpisode(nextId, { debounceMedia: true });
        });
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
