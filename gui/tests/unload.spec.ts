import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  assertNoJsErrors,
  collectJsErrors,
  pointerClick,
  waitForFontsReady,
} from "./helpers";
import { generateNamedFace, scanMeta, spawnServeOverFonts } from "./serve";
import {
  buildServeCatalogSite,
  type ServeCatalogSite,
} from "./catalog-serve-site";

/**
 * Round 18 (owner item 3): repeat-click unload. Clicking the row — or
 * the row's ACTIVE variant chip — that this picker role ALREADY picked
 * clears that slot's selection back to the fresh never-picked null.
 *
 * Ticket #32 (the MEMORY RED LINE) adds the eviction contract to the
 * same gesture: unloading a catalog pick REMOVES the family's URL
 * FontFaces from document.fonts and drops the registry record, and
 * re-picking re-registers them — repeat-click unload keeps working
 * across the whole cycle. The picks themselves are URL FontFaces with
 * weight/style descriptors from the family document (never
 * ArrayBuffers). The stats counters are the honest red-line
 * consequence: a URL pick carries no client-side cmap, so the
 * script-region counters read 0 for catalog picks (the serve's
 * resolve answers remain the coloring truth — ticket #35); restoring
 * counted coverage is the serve-coverage-endpoint question, not a
 * reason to re-enter bytes into the page.
 *
 * The synthesize enablement rule needs a CONNECTED service to be
 * pick-driven (service reasons outrank pick reasons in the disabled
 * explanation), so every test boots against a REAL spawned serve over
 * a tiny worktree-local catalog site (ticket #30's boot: the catalog
 * rows come from the serve's family documents) — no merge is ever
 * submitted; the disabled state never reaches the network. Ticket #35:
 * with both picks made the coloring is that serve's resolve answer; a
 * lone DONOR has no resolve request at all (picks.base is required),
 * so the unloaded state's page is the plain preview by the serve's
 * own rule, never a client-side mirror.
 */



/** Suite-scoped serve/site disposers (one boot per test, torn down after). */
const bootDisposers: Array<() => Promise<void>> = [];

/** The identity strings and face paths the assertions compare against. */
interface Fixture {
  /** Alloy Sans's face display name (the EN pick's identity). */
  nameA: string;
  /** The WenKai default cut's face display name (the CJK pick's identity). */
  nameB: string;
  /** The WenKai Screen cut's OWN face display name (the switch target). */
  nameS: string;
  /** The WenKai family's css key (ticket #32: the manifest family id). */
  cssB: string;
  /** The generated face paths (the name-table expectations read them). */
  sans: string;
  wenkai: string;
}

/**
 * Boot the workspace over the serve-backed catalog (one per test):
 * THREE generated faces — one invented EN-slot family (a plain row over
 * its own face) plus the WenKai GROUP row's two member families, each
 * cut resolving to its OWN name-table identity. Distinct families must
 * not share a face (ticket #30 keys a row by its registered css
 * family — two families over one binary would collide into one row).
 * The manifest entries pin each member's Regular variant, the chip ids
 * the assertions key on.
 */
async function bootWorkspace(page: Page): Promise<Fixture> {
  await page.route("https://api.github.com/repos/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  );
  const root = await mkdtemp(resolve(tmpdir(), "fontalloy-unload-"));
  const [sans, wenkai, screen] = await Promise.all([
    generateNamedFace(root, "Alloy Sans", "AlloySans"),
    generateNamedFace(root, "LXGW WenKai", "LXGWWenKai"),
    generateNamedFace(root, "LXGW WenKai Screen", "LXGWWenKaiScreen"),
  ]);
  const site = await buildServeCatalogSite(
    [
      {
        family: "AlloySans",
        faces: [{ file: "AlloySans-Regular.ttf", fontPath: sans }],
      },
      {
        family: "LXGWWenKai",
        faces: [{ file: "LXGWWenKai-Regular.ttf", fontPath: wenkai }],
        manifestEntries: [{ variant: "Regular", file: "LXGWWenKai.zip" }],
      },
      {
        family: "LXGWWenKaiScreen",
        faces: [{ file: "LXGWWenKaiScreen-Regular.ttf", fontPath: screen }],
        manifestEntries: [{ variant: "Regular", file: "LXGWWenKaiScreen.zip" }],
      },
    ],
    { manifest: true },
  );
  const spawned = await spawnServeOverFonts(site.catalogDir, [
    "--catalog-release-origin",
    site.originUri,
    "--catalog-dir",
    site.catalogDir,
    "--manifest",
    site.manifestPath!,
  ]);
  bootDisposers.push(async () => {
    await spawned.dispose();
    await rm(site.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  const serveUrl = await spawned.url;
  await page.addInitScript((serve: string) => {
    (window as { __FONTALLOY_CONFIG__?: unknown }).__FONTALLOY_CONFIG__ = {
      serveUrl: serve,
    };
  }, serveUrl);
  await page.goto("/");
  await expect(
    page.locator(".catalog-screen [data-stat='catalog-done']"),
  ).toHaveText("3", { timeout: 30_000 });
  await expect(page.locator(".catalog-screen")).toBeHidden();
  // The documents sweep must land too: the rows list from the serve's
  // family documents, which fill AFTER the sync counts settle — a
  // picker opened in between would sit rowless.
  await page.waitForFunction(
    () => document.documentElement.dataset.catalogSweep === "done",
    undefined,
    { timeout: 60_000 },
  );
  await waitForFontsReady(page);
  // The identity oracle is the serve's own scan (fontTools
  // server-side) — the page's parse mirror is deleted (ticket #36).
  const [metaSans, metaWenkai, metaScreen] = await Promise.all([
    scanMeta(serveUrl, sans),
    scanMeta(serveUrl, wenkai),
    scanMeta(serveUrl, screen),
  ]);
  return {
    nameA: metaSans.display,
    nameB: metaWenkai.display,
    nameS: metaScreen.display,
    cssB: "LXGWWenKai",
    sans,
    wenkai,
  };
}

/** The document.fonts face inventory of one css family (`w/style`). */
function facesOf(page: Page, family: string): Promise<string[]> {
  return page.evaluate((fam) => {
    const faces = [...document.fonts].filter((f) => f.family === fam);
    return faces
      .map((f) => `${f.weight}/${f.style}`)
      .sort((a, b) => Number(a.split("/")[0]) - Number(b.split("/")[0]));
  }, family);
}

/* ---------- small shared locators ---------- */

const pairTag = (page: Page, side: "base" | "donor") =>
  page.locator(`[data-role='font-pair'] [data-pair='${side}']`);
const cardName = (page: Page, role: "en" | "cjk") =>
  page.locator(`[data-role='picker-${role}'] .kit-hd b`);
const popupOf = (page: Page, role: "en" | "cjk") =>
  page.locator(`[data-picker-popup='${role}']`);
const synthesize = (page: Page) => page.locator(".topbar [data-role='synthesize']");
const stat = (page: Page, key: string) => page.locator(`[data-stat='${key}']`);

/** The WenKai group row (located by its chips — names change with the
 *  registered cut, the chip ids never do). */
const wenkaiRow = (page: Page) =>
  popupOf(page, "cjk")
    .locator(".kit-fp")
    .filter({
      has: page.locator(".kit-vchip[data-chip='LXGWWenKai::Regular']"),
    });

/** Open a picker popup by clicking its card header. */
async function openPicker(page: Page, role: "en" | "cjk"): Promise<void> {
  await pointerClick(page, page.locator(`[data-role='picker-${role}'] .kit-hd`));
  await expect(popupOf(page, role)).toBeVisible();
}

/** Pick the EN slot's Alloy Sans row (closes the popup like any pick).
 *  The row is the slot's only row, displaying its host face's own
 *  name-table name (round 9) — never the invented metadata id. */
async function pickAlloySans(page: Page): Promise<void> {
  await openPicker(page, "en");
  await pointerClick(page, popupOf(page, "en").locator(".kit-fp").first());
  await expect(popupOf(page, "en")).toBeHidden();
}

/** Pick the CJK slot's WenKai row (its active cut — the default 标准).
 *  The click targets the row's NAME: the group row's chip cluster sits
 *  mid-row, and a raw center hit can land on the default-cut chip — a
 *  chip never closes the popup (only the row does). */
async function pickWenkaiRow(page: Page): Promise<void> {
  await openPicker(page, "cjk");
  await pointerClick(page, wenkaiRow(page).locator(".kit-nm"));
  await expect(popupOf(page, "cjk")).toBeHidden();
}

/** Click synthesize, read the disabled notice, close it. */
async function expectDisabledNotice(page: Page, text: string): Promise<void> {
  await expect(synthesize(page)).toHaveAttribute("aria-disabled", "true");
  await pointerClick(page, synthesize(page));
  const notice = page.locator(".synthesize-notice");
  await expect(notice).toContainText(text);
  await pointerClick(page, notice.locator(".notice-close"));
  await expect(notice).toBeHidden();
}

test.describe("repeat-click unload (round 18, owner item 3)", () => {
  const jsErrors: string[] = [];

  test.beforeEach(async ({ page }) => {
    jsErrors.length = 0;
    collectJsErrors(page, jsErrors);
  });

  test.afterEach(async () => {
    for (const dispose of bootDisposers.splice(0)) {
      await dispose();
    }
    assertNoJsErrors(jsErrors);
  });

  test("unloading a family releases the resolver documents in either view", async ({ page }) => {
    test.setTimeout(60_000);
    await bootWorkspace(page);
    // Observe the actual decoded responses without retaining their payload.
    const documents = await page.evaluateHandle(() => {
      const json = Response.prototype.json;
      const refs: WeakRef<object>[] = [];
      Response.prototype.json = async function () {
        const value = await json.call(this);
        if (this.url.endsWith("/precedence-resolve") && value.runs) {
          refs.push(new WeakRef(value));
        }
        return value;
      };
      return refs;
    });
    const switchTo = async (mode: "scene" | "charmap") => {
      await pointerClick(page, page.locator(`.kit-modebar button[data-value='${mode}']`));
      await expect(page.locator(`.content-stage[data-mode='${mode}']`)).toBeVisible();
    };
    let seen = 0;
    for (const mode of ["charmap", "scene", "round trip"]) {
      if (mode === "round trip") await switchTo("charmap");
      await pickAlloySans(page);
      await expect(page.locator(".kit-cell[data-cp='U+0041']")).toHaveAttribute("data-winner", "base");
      if (mode !== "charmap") await switchTo("scene");
      if (mode === "round trip") await switchTo("charmap");
      await pickAlloySans(page);
      await expect(pairTag(page, "base")).toBeHidden();
      seen++;
      await expect.poll(async () => {
        await page.requestGC();
        return documents.evaluate((refs) => ({
          seen: refs.length,
          retained: refs.filter((ref) => ref.deref() !== undefined).length,
        }));
      }, { message: mode }).toEqual({ seen, retained: 0 });
    }
    await documents.dispose();
  });

  test("a late English pick keeps the open Chinese row under the pointer", async ({ page }) => {
    test.setTimeout(60_000);
    const { nameA, nameB } = await bootWorkspace(page);
    const baseFace = (url: URL) => url.pathname === "/catalog/faces/AlloySans/AlloySans-Regular.ttf";
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route(baseFace, async route => {
      await hold;
      await route.continue();
    });
    const started = page.waitForRequest(req => baseFace(new URL(req.url())));
    try {
      await pickAlloySans(page);
      await started;
      await openPicker(page, "cjk");
      const label = wenkaiRow(page).locator(".kit-nm");
      await expect(label).toBeVisible();
      const popup = popupOf(page, "cjk");
      await popup.evaluate(async el => {
        await Promise.all(el.getAnimations().map(animation => animation.finished));
      });
      const box = await label.boundingBox();
      if (!box) throw new Error("No Chinese family under the pointer");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await expect(pairTag(page, "base")).toBeHidden();
      release();
      await expect(cardName(page, "en")).toHaveText(nameA);
      await expect(label).toBeVisible();
      expect((await label.boundingBox())?.y).toBeCloseTo(box.y, 1);
      await page.mouse.click(x, y);
      await expect(popup).toBeHidden();
      await expect(cardName(page, "cjk")).toHaveText(nameB);
    } finally {
      release();
    }
  });

  async function basicLatinPair(page: Page) {
    await bootWorkspace(page);
    await pickAlloySans(page);
    await pickWenkaiRow(page);
    // The row closes before its font finishes loading. A can already
    // resolve to the base while the donor is still missing.
    await expect(pairTag(page, "donor")).toBeVisible();
    await pointerClick(page, page.locator(".kit-cat-g[data-group='latin-europe']"));
    await pointerClick(page, page.locator(".kit-cat-s[data-block='basic-latin']"));
    const cell = page.locator(".kit-cell[data-cp='U+0041']");
    await expect(cell).toHaveAttribute("data-winner", "base");
    return cell;
  }

  for (const change of ["unload", "undo"]) {
    test(`a late block count cannot reappear after ${change}`, async ({ page }) => {
      test.setTimeout(60_000);
      const cell = await basicLatinPair(page);
      // The block count and the grid share one real response. Let it
      // finish only after the assignment is no longer active.
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const url = "**/precedence-resolve";
      await page.route(url, async (route) => {
        await hold;
        await route.continue();
      }, { times: 1 });
      const request = page.waitForRequest(url);
      try {
        await pointerClick(page, page.locator(".kit-toolrow .kit-mseg button", { hasText: /^用中文$/ }));
        // Hold the assignment itself, never the initial pair resolution.
        expect((await request).postDataJSON().rules).toContainEqual(
          expect.objectContaining({ range: expect.any(String), fonts: ["donor-0", "base"] }),
        );
        if (change === "unload") {
          await pickWenkaiRow(page);
          await expect(pairTag(page, "donor")).toBeHidden();
        } else {
          await pointerClick(page, page.locator("[data-role=undo]"));
        }
        await expect(cell).toHaveAttribute("data-winner", "base");
      } finally {
        release();
      }
      const response = await (await request).response();
      expect(response?.ok()).toBe(true);
      await response!.finished();
      await page.evaluate(() => new Promise<void>((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done()))));
      expect(await page.locator(".kit-msgs").textContent()).not.toContain("基本拉丁用中文字体");
      await expect(cell).toHaveAttribute("data-winner", "base");
    });
  }

  test("undo retires only the corresponding block message and changing fonts clears it", async ({ page }) => {
    test.setTimeout(60_000);
    const cell = await basicLatinPair(page);
    const button = page.locator(".kit-toolrow .kit-mseg button", { hasText: /^用中文$/ });
    const messages = page.locator("[data-role=message-title]");
    const assigned = messages.filter({ hasText: "基本拉丁用中文字体" });
    const restored = messages.filter({ hasText: "基本拉丁恢复默认" });

    await pointerClick(page, button);
    await expect(cell).toHaveAttribute("data-winner", "donor-0");
    await expect(assigned).toBeVisible();
    await pointerClick(page, button);
    await expect(cell).toHaveAttribute("data-winner", "base");
    await expect(restored).toBeVisible();
    await expect(assigned).toBeVisible();

    // Return to the first assignment. Its own undo hint remains valid.
    await page.keyboard.press("Control+z");
    await expect(cell).toHaveAttribute("data-winner", "donor-0");
    await expect(restored).toHaveCount(0, { timeout: 1_500 });
    await expect(assigned).toBeVisible();
    await pointerClick(page, page.locator("[data-role=undo]"));
    await expect(cell).toHaveAttribute("data-winner", "base");
    await expect(assigned).toHaveCount(0, { timeout: 1_500 });

    await pointerClick(page, button);
    await expect(assigned).toBeVisible();
    await pickWenkaiRow(page);
    await expect(pairTag(page, "donor")).toBeHidden();
    await expect(assigned).toHaveCount(0, { timeout: 1_500 });
  });

  test("re-clicking the picked row unloads that slot; the other side and the initial-state rules hold", async ({
    page,
  }) => {
    const fx = await bootWorkspace(page);

    // The never-picked baseline under a connected service: the action
    // is disabled with exactly the pick-missing reason.
    await expect(cardName(page, "en")).toHaveText("尚未加载字体");
    await expect(cardName(page, "cjk")).toHaveText("尚未加载字体");
    const initialTotal = await stat(page, "total").textContent();
    expect(initialTotal).toBe("0");
    await expectDisabledNotice(
      page,
      "请先选择英文字体与中文字体，再进行合成。",
    );

    // Pick both slots.
    await pickAlloySans(page);
    await pickWenkaiRow(page);
    await waitForFontsReady(page);
    await expect(pairTag(page, "base")).toHaveText(fx.nameA);
    await expect(pairTag(page, "donor")).toHaveText(fx.nameB);
    // Ticket #32: the picks are URL FontFaces with descriptors — one
    // per (weight, style) slot winner, registered under the manifest
    // family id (the fixtures are single-face families).
    expect(await facesOf(page, "AlloySans")).toEqual(["400/normal"]);
    expect(await facesOf(page, fx.cssB)).toEqual(["400/normal"]);
    // The counters (round 20's script regions) read the picks'
    // coverage intervals off the serve's scan (ticket #36): both
    // fixtures cover A-Z, so en counts 26+26 = 26 (the union) and cjk
    // stays 0 — real numbers, never a client-side cmap.
    await expect(stat(page, "en")).toHaveText("26");
    await expect(stat(page, "cjk")).toHaveText("0");
    await expect(synthesize(page)).toHaveAttribute("aria-disabled", "false");
    // Ticket #35: the grid's coloring is the SERVE's resolve answer —
    // with both picks referenced to it, the document lands and a cell
    // both fonts cover resolves to the base under the default
    // precedence (base keeps). The fixture pair is tiny, but the first
    // resolve is still an async land — anchor it, never assume it.
    const covered = page.locator(".charmap-grid .kit-cell[data-cp='U+0041']");
    await expect(covered).toHaveAttribute("data-winner", "base", {
      timeout: 30_000,
    });

    // UNLOAD the EN slot: open the picker, click the SAME row again.
    await openPicker(page, "en");
    const checkedRow = popupOf(page, "en")
      .locator(".kit-fp", { hasText: fx.nameA })
      .first();
    await expect(checkedRow.locator(".kit-chk")).toHaveCount(1); // it IS the pick
    await pointerClick(page, checkedRow);
    await expect(popupOf(page, "en")).toBeHidden();
    // Ticket #32: the unload EVICTED the pick — none of the family's
    // faces remain on document.fonts (the registry record is gone with
    // them; the re-pick below proves it re-registers).
    await waitForFontsReady(page);
    expect(await facesOf(page, "AlloySans")).toEqual([]);

    // The EN slot is empty — the never-picked surfaces are back.
    await expect(pairTag(page, "base")).toBeHidden();
    await expect(cardName(page, "en")).toHaveText("尚未加载字体");
    // The CJK slot is untouched.
    await expect(pairTag(page, "donor")).toHaveText(fx.nameB);
    await expect(cardName(page, "cjk")).toHaveText(fx.nameB);
    // The remaining family is resolved on its own. The winner must
    // point to the CJK slot, including when it supplies Latin letters.
    const cell = page.locator(".charmap-grid .kit-cell[data-cp='U+0041']");
    await expect(cell).toHaveAttribute("data-winner", "donor-0");
    await expect(cell).toHaveAttribute("data-via", "default");
    expect(await cell.evaluate((el) => getComputedStyle(el).fontFamily)).toContain(
      fx.cssB,
    );
    // The stats bar (round 20, script region): the counters read the
    // remaining pick's coverage intervals (ticket #36) — the WenKai
    // fixture covers A-Z, so en counts 26 with cjk at 0.
    await expect(stat(page, "en")).toHaveText("26");
    await expect(stat(page, "cjk")).toHaveText("0");
    // Synthesize is disabled under the SAME rule as the initial state.
    await expectDisabledNotice(
      page,
      "请先选择英文字体与中文字体，再进行合成。",
    );

    // Loading a family still works after clearing — and the re-pick
    // re-registers the family's URL faces (the eviction left nothing
    // behind that a repeat-click unload could trip over).
    await pickAlloySans(page);
    await expect(pairTag(page, "base")).toHaveText(fx.nameA);
    expect(await facesOf(page, "AlloySans")).toEqual(["400/normal"]);
    await expect(synthesize(page)).toHaveAttribute("aria-disabled", "false");
  });

  test("re-clicking the CJK row's ACTIVE chip clears the family pick — the fully initial state", async ({
    page,
  }) => {
    const { nameA, nameB } = await bootWorkspace(page);

    await pickAlloySans(page);
    await pickWenkaiRow(page);
    // A closed popup only means a pick started. Clicking an unchecked
    // row requests the font again, so wait for both picks to land.
    await expect(pairTag(page, "base")).toHaveText(nameA);
    await expect(pairTag(page, "donor")).toHaveText(nameB);
    // Unload the EN slot first (the row toggle, pinned above): the
    // chip toggle then lands the FULLY initial state.
    await openPicker(page, "en");
    const english = popupOf(page, "en").locator(".kit-fp").first();
    await expect(english.locator(".kit-chk")).toHaveCount(1);
    await pointerClick(page, english);
    await expect(popupOf(page, "en")).toBeHidden();
    await expect(pairTag(page, "base")).toBeHidden();

    // The WenKai row is the CJK pick; its default cut 标准 is the
    // ACTIVE chip (plain — only an EXPLICIT pick carries the accent).
    await openPicker(page, "cjk");
    const row = wenkaiRow(page);
    await expect(row.locator(".kit-chk")).toHaveCount(1);
    const stdChip = row.locator(".kit-vchip[data-chip='LXGWWenKai::Regular']");
    await expect(stdChip).toBeVisible();
    await expect(stdChip).not.toHaveClass(/on/);
    await pointerClick(page, stdChip);
    // A chip never closes the popup; the row state is assertable live.
    await expect(popupOf(page, "cjk")).toBeVisible();
    await expect(row.locator(".kit-chk")).toHaveCount(0);
    await expect(stdChip).not.toHaveClass(/on/);
    await page.keyboard.press("Escape");
    await expect(popupOf(page, "cjk")).toBeHidden();

    // Fully initial state: both slots never-picked, both counters at
    // the boot zero, the action disabled under the initial reason.
    await expect(pairTag(page, "base")).toBeHidden();
    await expect(pairTag(page, "donor")).toBeHidden();
    await expect(cardName(page, "en")).toHaveText("尚未加载字体");
    await expect(cardName(page, "cjk")).toHaveText("尚未加载字体");
    await expect(stat(page, "en")).toHaveText("0");
    await expect(stat(page, "cjk")).toHaveText("0");
    await expectDisabledNotice(
      page,
      "请先选择英文字体与中文字体，再进行合成。",
    );

    // Re-picking still works from the fully cleared state.
    await pickWenkaiRow(page);
    await expect(pairTag(page, "donor")).toBeVisible();
  });

  test("a DIFFERENT chip still switches cuts; the same chip then unloads", async ({
    page,
  }) => {
    const fx = await bootWorkspace(page);

    await pickAlloySans(page);
    await pickWenkaiRow(page);
    await expect(pairTag(page, "donor")).toHaveText(fx.nameB);

    // Switching cuts is unchanged: a DIFFERENT chip resolves its own
    // member family, takes the accent, and keeps the popup open.
    await openPicker(page, "cjk");
    const screenChip = wenkaiRow(page).locator(
      ".kit-vchip[data-chip='LXGWWenKaiScreen::Regular']",
    );
    await pointerClick(page, screenChip);
    await expect(pairTag(page, "donor")).toHaveText(fx.nameS);
    await expect(popupOf(page, "cjk")).toBeVisible();
    await expect(screenChip).toHaveClass(/on/);

    // Clicking that SAME chip — now the active cut of the picked row —
    // clears the whole family pick (the chip IS the cut; no cut left
    // means no family) and EVICTS that cut's URL faces (ticket #32).
    await pointerClick(page, screenChip);
    await expect(pairTag(page, "donor")).toBeHidden();
    await expect(screenChip).not.toHaveClass(/on/);
    await waitForFontsReady(page);
    expect(await facesOf(page, "LXGWWenKaiScreen")).toEqual([]);
    // The base slot is untouched throughout.
    await expect(pairTag(page, "base")).toHaveText(fx.nameA);
    await page.keyboard.press("Escape");

    // A new family load still works after the clear.
    await pickWenkaiRow(page);
    await expect(pairTag(page, "donor")).toHaveText(fx.nameB);
    expect(await facesOf(page, fx.cssB)).toEqual(["400/normal"]);
    await expect(synthesize(page)).toHaveAttribute("aria-disabled", "false");
  });

  test("the build notice clears when the missing font is picked and leaves the locator usable", async ({
    page,
  }) => {
    const { nameA } = await bootWorkspace(page);
    await pickAlloySans(page);
    await expect(pairTag(page, "base")).toHaveText(nameA);
    const action = synthesize(page);
    const background = () => action.evaluate((el) => getComputedStyle(el).backgroundColor);
    const notice = page.locator(".synthesize-notice");

    await expect(action).toHaveAttribute("aria-disabled", "true");
    const blocked = await background();
    await pointerClick(page, action);
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("中文字体");

    // Fix the missing pick without closing the notice manually.
    await pickWenkaiRow(page);
    await expect(action).toHaveAttribute("aria-disabled", "false");
    await expect(notice).toBeHidden();
    await expect.poll(background).not.toBe(blocked);
    const locate = page.locator(".kit-modebar [data-role='goto']");
    await pointerClick(page, locate);
    await expect(locate).toBeFocused();
    await page.keyboard.type("A");
    await page.keyboard.press("Enter");
    const selected = page.locator(".charmap-grid .cur[data-cp='U+0041']");
    await expect(selected).toHaveAttribute("data-winner", "base");

    // Removing a font changes the button back without reviving old advice.
    await pickAlloySans(page);
    await expect(action).toHaveAttribute("aria-disabled", "true");
    await expect.poll(background).toBe(blocked);
    await expect(notice).toBeHidden();
    await expectDisabledNotice(page, "中文字体");
  });
});
