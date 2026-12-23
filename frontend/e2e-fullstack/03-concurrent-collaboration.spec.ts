import { expect, test, type BrowserContext, type Page } from "@playwright/test";

async function registerUser(page: Page, username: string, password: string): Promise<void> {
  await page.addInitScript(() => {
    if (window.localStorage.getItem("rovon.locale.v1") === null) {
      window.localStorage.setItem("rovon.locale.v1", "ja");
    }
  });
  await page.goto("/login");
  await page.getByRole("button", { name: "アカウント作成はこちら" }).click();
  await page.locator("#rovon-reg-username").fill(username);
  await page.locator("#rovon-reg-password").fill(password);
  await page.locator("#rovon-reg-confirm-password").fill(password);
  await page.getByRole("button", { name: "アカウントを作成" }).click();
  await expect(page).toHaveURL(/\/home$/);
}

test("two concurrent editors share soft presence, auto-follow clean updates, preserve dirty drafts on Apply Latest, auto-merge independent fields, and resolve same-field 409 conflicts", async ({
  browser,
}) => {
  const sourcePath = process.env.FULLSTACK_IMPORT_SOURCE;
  expect(sourcePath, "FULLSTACK_IMPORT_SOURCE must be set by scripts/run_fullstack_e2e.sh").toBeTruthy();

  const suffix = `${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 100)}`;
  const aliceName = `fsalice${suffix}`;
  const bobName = `fsbob${suffix}`;
  const password = "FsCollab123";
  const datasetName = `demo_collab_${suffix}`;

  const ctxA: BrowserContext = await browser.newContext();
  const ctxB: BrowserContext = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  let sharedTeamId = "";
  let bobUserId = "";
  let datasetId = "";

  try {
    await registerUser(pageA, aliceName, password);
    await registerUser(pageB, bobName, password);

    const bobSession = await pageB.evaluate(async () => {
      const res = await fetch("/api/auth/me");
      return (await res.json()) as { user: { id: string } };
    });
    bobUserId = bobSession.user.id;

    // Alice creates a shared team, adds Bob as editor, and imports a dataset into the team.
    const setupRes = await pageA.evaluate(
      async ({ teamName, bobUsername, src, dsName }) => {
        const tRes = await fetch("/api/teams", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: teamName }),
        });
        const team = (await tRes.json()) as { id: string };
        await fetch(`/api/teams/${team.id}/members`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: bobUsername, role: "editor" }),
        });
        const impRes = await fetch("/api/datasets/import-local", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source_path: src,
            mode: "copy",
            dataset_name: dsName,
            team_id: team.id,
          }),
        });
        const imp = (await impRes.json()) as { dataset_id: string };
        return { teamId: team.id, datasetId: imp.dataset_id };
      },
      {
        teamName: `CollabTeam_${suffix}`,
        bobUsername: bobName,
        src: sourcePath!,
        dsName: datasetName,
      },
    );
    sharedTeamId = setupRes.teamId;
    datasetId = setupRes.datasetId;

    // Both Alice and Bob open the shared Studio concurrently.
    await Promise.all([
      pageA.goto(`/datasets/${datasetId}`),
      pageB.goto(`/datasets/${datasetId}`),
    ]);

    await pageA.getByRole("button", { name: "Toggle right panel" }).click();
    await pageA.getByRole("tab", { name: "Edit" }).click();
    await pageB.getByRole("button", { name: "Toggle right panel" }).click();
    await pageB.getByRole("tab", { name: "Edit" }).click();

    // 1) Clean viewing auto-follow: Alice is NOT editing; Bob updates task -> Alice receives clean update without banner.
    const taskB = pageB.getByPlaceholder("Enter task instruction...");
    await taskB.fill(`Clean synced task ${suffix}`);
    await pageB.getByRole("button", { name: "Save Task" }).click();

    const taskA = pageA.getByPlaceholder("Enter task instruction...");
    await expect(taskA).toHaveValue(`Clean synced task ${suffix}`, { timeout: 10_000 });
    await expect(pageA.getByRole("button", { name: "最新を反映" })).toHaveCount(0);

    // 2) Dirty draft preservation + Partial Apply Latest + 3-Way Auto-Merge:
    // Alice edits taskDraft locally (without saving), while Bob trims episode #0.
    const aliceDraft = `Alice partial draft ${suffix}`;
    await taskA.fill(aliceDraft);

    const outFrameB = pageB.locator('input[type="number"]').nth(1);
    await outFrameB.fill("5");
    await pageB.getByRole("button", { name: /Apply Trim/ }).click();

    // Alice keeps her typed taskDraft untouched and sees the remote-updated banner.
    await expect(pageA.getByRole("button", { name: "最新を反映" })).toBeVisible({ timeout: 10_000 });
    await expect(taskA).toHaveValue(aliceDraft);

    // Clicking "最新を反映" updates baseVersion & frame length while preserving Alice's taskDraft.
    await pageA.getByRole("button", { name: "最新を反映" }).click();
    await expect(taskA).toHaveValue(aliceDraft);
    await expect(pageA.getByRole("button", { name: /Apply Trim \(6f\)/ })).toBeVisible();

    // Alice saves her preserved task cleanly.
    await pageA.getByRole("button", { name: "Save Task" }).click();
    await expect(taskB).toHaveValue(aliceDraft, { timeout: 10_000 });

    // 3) Search query change must NOT disconnect presence / SSE.
    await pageA.getByPlaceholder("Search episodes...").fill("alice");
    await pageB.waitForTimeout(700);
    const collabTriggerB = pageB.getByRole("button", { name: "アクティブなメンバー" });
    await collabTriggerB.click();
    await expect(pageB.getByText(`@${aliceName}`, { exact: true })).toBeVisible();
    await pageB.keyboard.press("Escape");
    await pageA.getByPlaceholder("Search episodes...").fill("");

    // 4) Same-field concurrent task edit triggers 409 diff modal (Alice sees Bob's value vs hers).
    await pageA.waitForTimeout(300);
    await taskA.fill(`Alice conflict ${suffix}`);
    await taskB.fill(`Bob wins v4 ${suffix}`);
    await pageB.getByRole("button", { name: "Save Task" }).click();
    await expect(pageA.getByRole("button", { name: "最新を反映" })).toBeVisible({ timeout: 10_000 });

    // Alice ignores "最新を反映" and hits Save Task directly -> 409 diff modal opens.
    await pageA.getByRole("button", { name: "Save Task" }).click();
    const conflictDialog = pageA.getByRole("alertdialog");
    await expect(conflictDialog).toBeVisible();
    await expect(conflictDialog.getByText(`Alice conflict ${suffix}`)).toBeVisible();
    await expect(conflictDialog.getByText(`Bob wins v4 ${suffix}`)).toBeVisible();

    await conflictDialog.getByRole("button", { name: "自分の変更で上書き" }).click();
    await expect(conflictDialog).toHaveCount(0);
    await expect(taskB).toHaveValue(`Alice conflict ${suffix}`, { timeout: 10_000 });
  } finally {
    await pageB
      .evaluate(async (pw) => {
        await fetch("/api/auth/delete-account", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: pw }),
        });
      }, password)
      .catch(() => {});

    await pageA
      .evaluate(
        async ({ pw, teamId, bobId, dsId }) => {
          if (dsId) {
            await fetch(`/api/datasets/${encodeURIComponent(dsId)}`, { method: "DELETE" }).catch(
              () => {},
            );
          }
          if (teamId && bobId) {
            await fetch(`/api/teams/${teamId}/members/${bobId}`, { method: "DELETE" }).catch(
              () => {},
            );
          }
          if (teamId) {
            await fetch(`/api/teams/${teamId}`, { method: "DELETE" }).catch(() => {});
          }
          await fetch("/api/auth/delete-account", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ password: pw }),
          }).catch(() => {});
        },
        { pw: password, teamId: sharedTeamId, bobId: bobUserId, dsId: datasetId },
      )
      .catch(() => {});

    await ctxA.close().catch(() => {});
    await ctxB.close().catch(() => {});
  }
});
