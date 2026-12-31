import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  assertNoJsErrors,
  collectJsErrors,
  pointerClick,
  waitForFontsReady,
  watchCatalogTitle,
} from "./helpers";
import { generateFonts, generateNamedFace, spawnServeOverFonts } from "./serve";
import {
  buildServeCatalogSite,
  type SiteFamilySpec,
} from "./catalog-serve-site";

test.describe("first-run catalog scope choice (ADR-0010)", () => {
  const jsErrors: string[] = [];
  let serveUrl = "";
  let donor = "";
  let disposeServe: (() => Promise<void>) | null = null;
  let cleanupRoots: (() => Promise<void>) | null = null;

  test.beforeEach(async () => {
    const root = await mkdtemp(resolve(tmpdir(), "fontalloy-scope-"));
    const faceA = await generateNamedFace(root, "Scope A", "ScopeFontA");
    const faceB = await generateNamedFace(root, "Scope B", "ScopeFontB");
    donor = (await generateFonts(root, { donorGlyphs: 120 })).donor;
    const specs: SiteFamilySpec[] = [
      {
        family: "ScopeFontA",
        faces: [{ file: "ScopeFontA-Regular.ttf", fontPath: faceA }],
      },
      {
        family: "ScopeFontB",
        faces: [{ file: "ScopeFontB-Regular.ttf", fontPath: faceB }],
      },
    ];
    const site = await buildServeCatalogSite(specs);
    const spawned = await spawnServeOverFonts(site.catalogDir, [
      "--catalog-release-origin",
      site.originUri,
      "--catalog-dir",
      site.catalogDir,
      "--catalog-scope",
      "choose",
    ], { env: { FONTALLOY_CATALOG_SYNC_DELAY: "1.5" } });
    serveUrl = await spawned.url;
    disposeServe = () => spawned.dispose();
    cleanupRoots = async () => {
      await rm(root, { recursive: true, force: true });
      await rm(site.root, { recursive: true, force: true });
    };
  });

  test.afterEach(async () => {
    await disposeServe?.();
    await cleanupRoots?.();
  });

  test.beforeEach(async ({ page }) => {
    jsErrors.length = 0;
    collectJsErrors(page, jsErrors);
    await page.addInitScript((serve: string) => {
      (window as { __FONTALLOY_CONFIG__?: unknown }).__FONTALLOY_CONFIG__ = {
        serveUrl: serve,
      };
    }, serveUrl);
    await page.goto("/");
    await waitForFontsReady(page);
  });

  test.afterEach(() => assertNoJsErrors(jsErrors));

  async function statusFamilies(): Promise<Map<string, string>> {
    const response = await fetch(`${serveUrl}/catalog/status`);
    const doc = (await response.json()) as {
      families: Array<{ family: string; state: string }>;
    };
    return new Map(doc.families.map((f) => [f.family, f.state]));
  }

  test("an undecided scope owns the first-run panel with two entries", async ({
    page,
  }) => {
    const screen = page.locator(".catalog-screen");
    await expect(screen).toBeVisible();
    // The choice replaces the progress story: cards visible, the bar
    // and the counter are not.
    const choice = page.locator("[data-role='catalog-choice']");
    await expect(choice).toBeVisible();
    await expect(page.locator("[data-role='catalog-bar']")).toBeHidden();
    await expect(page.locator(".catalog-progress")).toBeHidden();
    // Native buttons with real accessible names (keyboard + AT for free).
    await expect(
      choice.getByRole("button", { name: /下载全部字体/ }),
    ).not.toContainText(/\d+\s*GB/);
    await expect(
      choice.getByRole("button", { name: /按需下载/ }),
    ).toBeVisible();
  });

  test("the full choice shows the packaged transfer and disk estimates", async ({ page }) => {
    await page.route("**/catalog/status", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), archive_bytes: 5764621916, installed_bytes: 17310814616 },
      });
    });
    await page.reload();
    const full = page.locator("[data-choice='full']");
    await expect(full).toBeVisible();
    await expect(full).toContainText("下载约 5.8 GB");
    await expect(full).toContainText("占用约 17.3 GB");
    await page.unrouteAll({ behavior: "wait" });
  });

  test("skipping remembers on-demand and leaves the listing usable", async ({ page }) => {
    const panel = page.locator(".catalog-screen");
    await expect(panel.locator(".catalog-choice")).toBeVisible();
    const titles = await watchCatalogTitle(panel);
    await pointerClick(page, panel.locator(".catalog-skip"));
    await expect(panel).toBeHidden();
    expect(await titles()).toEqual([expect.stringContaining("选择字体目录的下载方式")]);
    await expect.poll(async () => (await fetch(`${serveUrl}/catalog/status`)).json())
      .toMatchObject({ scope: "on-demand", state: "ready" });
    await page.reload();
    await waitForFontsReady(page);
    await expect(page.locator("html")).toHaveAttribute("data-catalog-sweep", "done");
    await expect(panel).toBeHidden();
    await pointerClick(page, page.locator(".kit-fsel[data-role='picker-en'] .kit-hd"));
    await expect(page.locator("[data-picker-popup='en'] .kit-fp", { hasText: "ScopeFontA" }))
      .toContainText("未下载");
    expect([...await statusFamilies()].map(([, state]) => state)).toEqual(["pending", "pending"]);
  });

  test("on-demand enters immediately; a row click delivers exactly that family", async ({
    page,
  }) => {
    const screen = page.locator(".catalog-screen");
    await expect(screen.locator(".catalog-choice")).toBeVisible();
    const titles = await watchCatalogTitle(screen);
    await pointerClick(
      page,
      page
        .locator("[data-role='catalog-choice']")
        .getByRole("button", { name: /按需下载/ }),
    );
    // The serve settles ready on its own and the screen closes NOW —
    // the user chose to start using the app.
    await expect(screen).toBeHidden({ timeout: 15_000 });
    expect(await titles()).toEqual([expect.stringContaining("选择字体目录的下载方式")]);

    // The listing is live with every family — tagged 未下载, not a
    // syncing lie.
    const card = page.locator(".kit-fsel[data-role='picker-en']");
    await pointerClick(page, card.locator(".kit-hd"));
    const popup = page.locator("[data-picker-popup='en']");
    await expect(popup).toBeVisible();
    const rowA = popup.locator(".kit-fp", { hasText: "ScopeFontA" });
    await expect(rowA).toBeVisible();
    await expect(rowA).toContainText("未下载");

    // The click fetches exactly ScopeFontA: the serve delivers it (and
    // ONLY it) — the POST, delivery, and document computation are the
    // layers this test can see reliably end to end.
    await pointerClick(page, rowA);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const states = await statusFamilies();
      if (states.get("ScopeFontA") === "done") break;
      if (Date.now() > deadline) {
        throw new Error(`ScopeFontA never delivered: ${[...states]}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const states = await statusFamilies();
    expect(states.get("ScopeFontB")).toBe("pending");
  });

  // Root cause found and fixed (owner item 3): the kit closed the
  // popup unconditionally on row click, so the on-demand download's
  // progress rendered into a zombie popup (open:false — the DBG-POPS
  // probe caught it). onPick now returns "keep-open" for the
  // fetch-then-select path and closes when the pick lands.
  test("the fetched row clears its tag and lands the pick", async ({
    page,
  }) => {
    const screen = page.locator(".catalog-screen");
    await expect(screen).toBeVisible();
    await pointerClick(
      page,
      page
        .locator("[data-role='catalog-choice']")
        .getByRole("button", { name: /按需下载/ }),
    );
    await expect(screen).toBeHidden({ timeout: 15_000 });
    const card = page.locator(".kit-fsel[data-role='picker-en']");
    await pointerClick(page, card.locator(".kit-hd"));
    const popup = page.locator("[data-picker-popup='en']");
    await expect(popup).toBeVisible();
    const rowA = popup.locator(".kit-fp", { hasText: "ScopeFontA" });
    await expect(rowA).toContainText("未下载");
    await pointerClick(page, rowA);
    // The popup STAYS OPEN while the family downloads; the row's tag
    // clears and the pick lands (closing it) when the document is ready.
    await expect(rowA).not.toContainText("未下载", { timeout: 30_000 });
    await expect(card.locator(".kit-hd")).toContainText("ScopeFontA", {
      timeout: 30_000,
    });
    // The service started with an empty --font-dir. A newly fetched
    // family must be usable without a restart or a directory rescan.
    await pointerClick(page, page.locator('[data-role="picker-cjk"] .kit-hd'));
    await page.locator("input[data-role='font-file']").setInputFiles(donor);
    await expect(page.locator("[data-picker-popup='cjk']")).toBeHidden();
    const download = page.waitForEvent("download", { timeout: 12_000 });
    await pointerClick(page, page.locator(".topbar [data-role='synthesize']"));
    const file = await download;
    expect(file.suggestedFilename()).toBe("ChHsich.ttf");
    const saved = resolve(donor, "..", file.suggestedFilename());
    await file.saveAs(saved);
    const readback = await page.request.post(serveUrl + "/local-fonts", {
      data: { paths: [saved] },
    });
    expect((await readback.json()).families[0].cuts[0].faces[0].coverage)
      .toMatchObject({ latin: true, cjk: true });
    await expect(page.locator("html")).toHaveAttribute("data-catalog-sweep", "done");
  });

  test("cancel a queued pick without reviving an earlier selection", async ({ page }) => {
    const screen = page.locator(".catalog-screen");
    await expect(screen).toBeVisible();
    await pointerClick(page, page.locator("[data-role='catalog-choice']").getByRole("button", { name: /按需下载/ }));
    await expect(screen).toBeHidden();
    const header = page.locator("[data-role='picker-en'] .kit-hd");
    await pointerClick(page, header);
    const popup = page.locator("[data-picker-popup='en']");
    const first = popup.locator(".kit-fp", { hasText: "ScopeFontA" });
    const second = popup.locator(".kit-fp", { hasText: "ScopeFontB" });
    await pointerClick(page, first);
    await expect(first).toContainText("取消");
    await pointerClick(page, second);
    await expect(second).toContainText("排队");
    await pointerClick(page, second.locator(".kit-fp-note"));
    await expect(second).toContainText("未下载");
    await expect.poll(async () => (await statusFamilies()).get("ScopeFontA")).toBe("done");
    await expect(page.locator("html")).toHaveAttribute("data-catalog-sweep", "done");
    await expect(header).not.toContainText("ScopeFontA");
    await expect(popup).toBeVisible();
    await pointerClick(page, second);
    await expect(header).toContainText("ScopeFontB", { timeout: 15_000 });
    await expect(popup).toBeHidden();
  });

  test("the choice is remembered — a reload never asks again", async ({
    page,
  }) => {
    // Each test has its own fresh serve. Record the
    // choice node-side, then prove a full page load never re-asks.
    await fetch(`${serveUrl}/catalog/scope`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "on-demand" }),
    });
    await page.reload();
    await waitForFontsReady(page);
    await page.waitForTimeout(1_000);
    await expect(page.locator(".catalog-screen")).toBeHidden();
  });
});
