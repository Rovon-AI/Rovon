import { expect, test } from "@playwright/test";
import { installMockTickLabApi } from "./helpers/mockTickLabApi";

test("applies playback speed, initial telemetry state, and frame skip step from /settings to Studio", async ({
  page,
}) => {
  await installMockTickLabApi(page, { initialUser: "alice01" });

  // Configure playback speed (1.5x) and frame skip step (30f).
  await page.goto("/settings?section=playback");
  await page.getByRole("button", { name: "1.5x", exact: true }).click();
  await page.getByRole("button", { name: "30f", exact: true }).click();

  // Configure initial timeline telemetry graph state to Collapsed.
  await page.getByRole("button", { name: "外観・レイアウト" }).click();
  await page.getByRole("button", { name: /折りたたみ（映像優先）/ }).click();

  // Open Curation Studio and verify all three settings took effect.
  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("so101_pick_cube")).toBeVisible();

  // 1) Default playback speed 1.5x is active.
  const rateButton = page.getByRole("button", { name: "1.5x", exact: true });
  await expect(rateButton).toHaveClass(/bg-slate-900/);

  // 2) Telemetry graph starts collapsed.
  const telemetryToggle = page.getByRole("button", { name: "波形グラフを表示" });
  await expect(telemetryToggle).toHaveAttribute("aria-pressed", "false");

  // 3) Shift + ArrowRight skips 30 frames as configured.
  await expect(page.getByText("Frame 000 / 090")).toBeVisible();
  await page.keyboard.press("Shift+ArrowRight");
  await expect(page.getByText("Frame 030 / 090")).toBeVisible();
});
