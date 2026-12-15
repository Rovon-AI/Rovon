import { expect, test } from "@playwright/test";
import { installMockRovonApi } from "./helpers/mockRovonApi";

test("hides layout controls when dataset has only 1 camera", async ({ page }) => {
  await installMockRovonApi(page, { initialUser: "alice01" });

  await page.goto("/datasets/ds-so101");
  await expect(page.locator('[data-camera-key="observation.images.top"]')).toBeVisible();

  await expect(
    page.getByRole("button", { name: /^(レイアウトをリセット|Reset layout)$/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /^(このカメラをメイン表示（他はワイプ化）|Set as main camera \(others become PiP\))$/,
    }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: /^(このカメラのみ最大化|Maximize this camera only)$/,
    }),
  ).toHaveCount(0);
});

test("supports split divider drag with persistence, reset, Focus PiP swap, and solo Esc exit", async ({
  page,
}) => {
  const state = await installMockRovonApi(page, { initialUser: "alice01" });

  // Add a second camera ("wrist") to ds-so101 in the mock state.
  const ds = state.datasets.find((d) => d.id === "ds-so101");
  if (!ds) throw new Error("Expected ds-so101 in mock datasets");
  ds.cameras.push({
    key: "observation.images.wrist",
    label: "wrist",
    width: 640,
    height: 480,
    fps: 30,
    codec: "h264",
    pix_fmt: "yuv420p",
    is_depth_map: false,
  });
  const epState = state.episodeStateByDataset.get("ds-so101");
  if (epState) {
    for (const ep of epState.episodes) {
      ep.cameras.push({
        camera_key: "observation.images.wrist",
        label: "wrist",
        chunk_index: 0,
        file_index: 0,
        relative_path: "videos/observation.images.wrist/chunk-000/file-000.mp4",
        from_timestamp: 0,
        to_timestamp: 3.0,
        width: 640,
        height: 480,
        fps: 30,
        codec: "h264",
        stream_url: "/api/datasets/ds-so101/videos/observation.images.wrist/0/0",
      });
      ep.clips[0]?.cameras.push({
        camera_key: "observation.images.wrist",
        label: "wrist",
        chunk_index: 0,
        file_index: 0,
        relative_path: "videos/observation.images.wrist/chunk-000/file-000.mp4",
        from_timestamp: 0,
        to_timestamp: 3.0,
        source_from_timestamp: 0,
        source_to_timestamp: 3.0,
        width: 640,
        height: 480,
        fps: 30,
        codec: "h264",
        stream_url: "/api/datasets/ds-so101/videos/observation.images.wrist/0/0",
      });
    }
  }

  await page.goto("/datasets/ds-so101");

  const topTile = page.locator('[data-camera-key="observation.images.top"]');
  const wristTile = page.locator('[data-camera-key="observation.images.wrist"]');
  await expect(topTile).toBeVisible();
  await expect(wristTile).toBeVisible();
  await expect(topTile).toHaveAttribute("data-camera-role", "split");
  await expect(wristTile).toHaveAttribute("data-camera-role", "split");

  const initialTopBox = await topTile.boundingBox();
  const divider = page.locator("[data-split-divider]").first();
  const dividerBox = await divider.boundingBox();
  if (!initialTopBox || !dividerBox) {
    throw new Error("Expected split tile and divider bounds");
  }

  // 1) Drag split divider right by 140px -> top tile widens, reset becomes enabled.
  const startX = dividerBox.x + dividerBox.width / 2;
  const startY = dividerBox.y + dividerBox.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 140, startY, { steps: 5 });
  await page.mouse.up();

  const widenedTopBox = await topTile.boundingBox();
  expect(widenedTopBox).not.toBeNull();
  expect((widenedTopBox?.width ?? 0) - initialTopBox.width).toBeGreaterThan(80);

  // 2) Reload preserves the custom split ratio in localStorage.
  await page.reload();
  await expect(topTile).toBeVisible();
  const reloadedTopBox = await topTile.boundingBox();
  expect(Math.abs((reloadedTopBox?.width ?? 0) - (widenedTopBox?.width ?? 0))).toBeLessThan(10);

  // 3) Reset layout restores initial split ratio.
  const resetBtn = page.getByRole("button", { name: /^(レイアウトをリセット|Reset layout)$/ });
  await expect(resetBtn).toBeEnabled();
  await resetBtn.click();
  const resetTopBox = await topTile.boundingBox();
  expect(Math.abs((resetTopBox?.width ?? 0) - initialTopBox.width)).toBeLessThan(10);

  // 4) Click Focus button on top -> top becomes main, wrist becomes PiP.
  await topTile
    .getByRole("button", {
      name: /^(このカメラをメイン表示（他はワイプ化）|Set as main camera \(others become PiP\))$/,
    })
    .click();
  await expect(topTile).toHaveAttribute("data-camera-role", "main");
  await expect(wristTile).toHaveAttribute("data-camera-role", "pip");

  // 5) Double-click wrist PiP -> swaps wrist to main and top to PiP.
  await wristTile.dblclick();
  await expect(wristTile).toHaveAttribute("data-camera-role", "main");
  await expect(topTile).toHaveAttribute("data-camera-role", "pip");

  // 6) Click Solo button on wrist -> wrist becomes solo, top is hidden; Esc restores Focus.
  await wristTile
    .getByRole("button", {
      name: /^(このカメラのみ最大化|Maximize this camera only)$/,
    })
    .click();
  await expect(wristTile).toHaveAttribute("data-camera-role", "solo");
  await expect(topTile).toBeHidden();

  await page.keyboard.press("Escape");
  await expect(wristTile).toHaveAttribute("data-camera-role", "main");
  await expect(topTile).toHaveAttribute("data-camera-role", "pip");
  await expect(topTile).toBeVisible();
});
