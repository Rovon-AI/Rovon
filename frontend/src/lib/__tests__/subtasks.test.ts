import { describe, expect, it } from "vitest";
import {
  findNextSubtaskBoundary,
  findPrevSubtaskBoundary,
  findSubtaskIndexAtFrame,
  getEffectiveSubtasks,
  getSubtaskBoundaries,
  moveSubtaskBoundary,
  removeSubtaskBoundary,
  splitSubtaskAtFrame,
  updateSubtaskLabel,
} from "../subtasks";

describe("subtasks helpers", () => {
  it("creates a single virtual segment when stored subtasks are empty", () => {
    const segs = getEffectiveSubtasks([], 120);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ start_frame: 0, end_frame: 120, label: "" });
  });

  it("finds active segment index and clamps out-of-range frames", () => {
    const segs = [
      { id: "a", start_frame: 0, end_frame: 40, label: "reach" },
      { id: "b", start_frame: 40, end_frame: 100, label: "grasp" },
    ];
    expect(findSubtaskIndexAtFrame(segs, 0)).toBe(0);
    expect(findSubtaskIndexAtFrame(segs, 39)).toBe(0);
    expect(findSubtaskIndexAtFrame(segs, 40)).toBe(1);
    expect(findSubtaskIndexAtFrame(segs, 999)).toBe(1);
  });

  it("splits at frame and refuses duplicate or out-of-bounds boundaries", () => {
    const next = splitSubtaskAtFrame([], 100, 35);
    expect(next).not.toBeNull();
    expect(next).toHaveLength(2);
    expect(next?.[0]).toMatchObject({ start_frame: 0, end_frame: 35, label: "" });
    expect(next?.[1]).toMatchObject({ start_frame: 35, end_frame: 100, label: "" });

    expect(splitSubtaskAtFrame(next ?? [], 100, 35)).toBeNull();
    expect(splitSubtaskAtFrame(next ?? [], 100, 0)).toBeNull();
    expect(splitSubtaskAtFrame(next ?? [], 100, 100)).toBeNull();
  });

  it("moves boundaries clamped to keep at least 1 frame per neighboring segment", () => {
    const segs = [
      { id: "a", start_frame: 0, end_frame: 40, label: "reach" },
      { id: "b", start_frame: 40, end_frame: 100, label: "grasp" },
    ];
    const moved = moveSubtaskBoundary(segs, 1, 0);
    expect(moved?.[0].end_frame).toBe(1);
    expect(moved?.[1].start_frame).toBe(1);

    const movedRight = moveSubtaskBoundary(segs, 1, 100);
    expect(movedRight?.[0].end_frame).toBe(99);
    expect(movedRight?.[1].start_frame).toBe(99);
  });

  it("removes boundary and collapses single empty segment to []", () => {
    const emptyPair = [
      { id: "a", start_frame: 0, end_frame: 40, label: "" },
      { id: "b", start_frame: 40, end_frame: 100, label: "" },
    ];
    expect(removeSubtaskBoundary(emptyPair, 1)).toEqual([]);

    const labeledPair = [
      { id: "a", start_frame: 0, end_frame: 40, label: "" },
      { id: "b", start_frame: 40, end_frame: 100, label: "place" },
    ];
    expect(removeSubtaskBoundary(labeledPair, 1)).toEqual([
      { id: "a", start_frame: 0, end_frame: 100, label: "place" },
    ]);
  });

  it("updates label and collapses clearing a single segment back to []", () => {
    const updated = updateSubtaskLabel([], 100, 0, "  pick cube  ");
    expect(updated).toHaveLength(1);
    expect(updated?.[0].label).toBe("pick cube");

    const cleared = updateSubtaskLabel(updated ?? [], 100, 0, "   ");
    expect(cleared).toEqual([]);
  });

  it("finds previous and next interior boundaries", () => {
    const segs = [
      { id: "a", start_frame: 0, end_frame: 20, label: "" },
      { id: "b", start_frame: 20, end_frame: 60, label: "" },
      { id: "c", start_frame: 60, end_frame: 100, label: "" },
    ];
    const bounds = getSubtaskBoundaries(segs);
    expect(bounds).toEqual([20, 60]);
    expect(findPrevSubtaskBoundary(bounds, 60)).toBe(20);
    expect(findPrevSubtaskBoundary(bounds, 20)).toBeNull();
    expect(findNextSubtaskBoundary(bounds, 20)).toBe(60);
    expect(findNextSubtaskBoundary(bounds, 60)).toBeNull();
  });
});
