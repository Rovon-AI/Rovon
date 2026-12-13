import { describe, expect, it } from "vitest";
import {
  clampCropOffset,
  computeBaseScale,
  computeSourceCropRect,
  getUserInitials,
} from "@/lib/avatarCrop";

describe("avatarCrop math helpers", () => {
  it("computes cover base scale using shortest side", () => {
    expect(computeBaseScale(800, 400, 280)).toBeCloseTo(280 / 400);
    expect(computeBaseScale(400, 800, 280)).toBeCloseTo(280 / 400);
    expect(computeBaseScale(200, 200, 280)).toBeCloseTo(1.4);
  });

  it("clamps pan offset within image bounds", () => {
    const scale = computeBaseScale(800, 400, 280); // 0.7 -> rendered 560x280
    // maxOffsetX = (560 - 280)/2 = 140, maxOffsetY = 0
    expect(clampCropOffset(300, 50, 800, 400, scale, 280)).toEqual({ x: 140, y: 0 });
    expect(clampCropOffset(-300, -50, 800, 400, scale, 280)).toEqual({ x: -140, y: 0 });
  });

  it("maps centered and panned viewport back into source pixel coordinates", () => {
    const scale = computeBaseScale(800, 400, 280); // 0.7 -> sw = sh = 400
    const centered = computeSourceCropRect(800, 400, scale, 0, 0, 280);
    expect(centered.sx).toBeCloseTo(200);
    expect(centered.sy).toBeCloseTo(0);
    expect(centered.sw).toBeCloseTo(400);
    expect(centered.sh).toBeCloseTo(400);

    // Dragging image right (+140px) exposes the left edge of the source image (sx = 0)
    const pannedRight = computeSourceCropRect(800, 400, scale, 140, 0, 280);
    expect(pannedRight.sx).toBeCloseTo(0);
    expect(pannedRight.sy).toBeCloseTo(0);
  });

  it("derives Unicode-safe initials", () => {
    expect(getUserInitials("Alice Owner", "alice01")).toBe("AL");
    expect(getUserInitials("", "bob01")).toBe("BO");
    expect(getUserInitials("山田 太郎", "yamada")).toBe("山田");
  });
});
