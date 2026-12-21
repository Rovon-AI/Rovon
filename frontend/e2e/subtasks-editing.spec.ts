import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("supports keyboard-only subtask splitting, labeling with Enter advance, and boundary navigation", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });
  await page.goto("/datasets/ds-so101");
  await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

  const subtaskLane = page.getByTestId("subtask-lane");
  await expect(subtaskLane).toBeVisible();

  // Step forward a few frames and press B to add a subtask boundary.
  const scrubber = page.getByRole("slider", { name: "Episode frame scrubber" });
  await scrubber.fill("20");
  await scrubber.blur();
  await page.keyboard.press("b");

  // Two boundary handles should not exist yet — 1 interior boundary handle.
  await expect(subtaskLane.getByRole("slider")).toHaveCount(1);

  // Jump back to segment 1 start, focus label input, type label, Enter -> advances to segment 2 & keeps focus.
  const labelInput = page.getByRole("textbox", { name: /Current subtask label|現在のサブタスクのラベル/ });
  await subtaskLane.getByRole("button").first().click();
  await expect(scrubber).toHaveValue("0");
  await labelInput.click();
  await labelInput.fill("reach");
  await labelInput.press("Enter");

  await expect(labelInput).toBeFocused();
  await expect(scrubber).toHaveValue("20");

  // Last segment: type label, Enter -> saves and blurs input.
  await labelInput.fill("grasp");
  await labelInput.press("Enter");
  await expect(labelInput).not.toBeFocused();

  // Verify [ / ] jumps to the boundary from the start.
  await scrubber.fill("0");
  await scrubber.blur();
  await page.keyboard.press("]");
  await expect(scrubber).toHaveValue("20");
});

test("keeps subtask lane separate from telemetry graph without overlap at 1440x900 and 1280px", async ({
  page,
}) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/datasets/ds-so101");
    await expect(page.getByText("Pick up the red cube").first()).toBeVisible();

    const lane = page.getByTestId("subtask-lane");
    await expect(lane).toBeVisible();

    const graph = page.locator('section[aria-label="Telemetry waveform graph"]');
    if (await graph.isVisible()) {
      const graphBox = await graph.boundingBox();
      const laneBox = await lane.boundingBox();
      expect(graphBox).not.toBeNull();
      expect(laneBox).not.toBeNull();
      // Subtask lane must sit strictly below TelemetryGraph (no overlay overlap).
      expect((laneBox?.y ?? 0) + 0.5).toBeGreaterThanOrEqual(
        (graphBox?.y ?? 0) + (graphBox?.height ?? 0),
      );
    }

    // Toggle telemetry graph visibility and verify lane remains visible.
    const toggleBtn = page.getByRole("button", {
      name: /Hide telemetry graph|Show telemetry graph|波形グラフを非表示|波形グラフを表示/,
    });
    await toggleBtn.click();
    await expect(lane).toBeVisible();
  }
});
