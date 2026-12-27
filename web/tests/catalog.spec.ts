import { expect, test, type Page, type Request } from "@playwright/test";
import { mkdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNoJsErrors,
  collectJsErrors,
  openFontPicker,
  pickCatalogFamily,
  pickSelectOption,
  pointerClick,
  waitForCatalogReady,
  waitForFontsReady,
} from "./helpers";
import {
  PREVIEW_ORIGIN,
  REPO_ROOT,
  serveFixtureDir,
  startServe,
  type ServeHandle,
} from "./serve";
import { buildServeCatalogSite } from "../../gui/tests/catalog-serve-site";

/**
 * The REAL local catalog on the static target — SERVE-backed (ticket
 * #30/#33: the page's catalog business died; `fontalloy serve` owns the
 * release sync, the scanning, and the byte streaming). The suite boots
 * ONE real serve per worker whose release origin is the preview
 * server's own /dev-catalog (the same dev catalog the gui dev server
 * serves — the webServer env restricts it to the committed manifest
 * SUBSET, so the fixture scale stays bounded) and drives the built
 * page at it through ?serve=, exactly the way a consumer runs the
 * WebApp with a local serve. Every row/name/star expectation DERIVES
 * from the release document that origin actually serves plus the app's
 * own curated display data — never a hardcoded catalog census.
 *
 * SELF-BOOTSTRAPPING on a clean tree (the integration requirement):
 * the whole fixture chain derives from what the middleware itself
 * serves. First let the fixture origin finish building the release
 * (including its pinned downloads on a clean tree). Then drive a bare
 * serve's catalog sync to READY (the zip sync into the shared
 * `.scratch/web-catalog`; on a warm tree it is a seconds-fast stat
 * walk), and the suite serve then mounts that synced catalog dir as
 * its OWN --font-dir (the J11 configuration, self-derived): the
 * catalog's extracted faces are right there at the scan's depth, so
 * picks resolve to recipe paths against the same bytes the catalog
 * serves — no external fetched layout, no manifest pins, nothing the
 * tree cannot build for itself.
 */

test.setTimeout(240_000);

const HERE = dirname(fileURLToPath(import.meta.url));

/** The release origin the preview server serves the dev catalog at. */
const RELEASE_ORIGIN = `${PREVIEW_ORIGIN}/dev-catalog`;

/**
 * The suite's serve catalog directory (the J11 pattern): a stable
 * gitignored scratch, so the first run pays the zip sync and every
 * later run boots warm.
 */
async function catalogDir(): Promise<string> {
  const dir = join(REPO_ROOT, ".scratch", process.env.FONTALLOY_WEB_TEST_CACHE ?? "web-catalog");
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Drive the catalog scratch to READY with a throwaway serve: poll the
 * status machine until the sync settles. This is where a clean tree
 * pays for the zip sync. The origin is already serving its release.
 */
async function syncCatalogScratch(dir: string): Promise<void> {
  const warm = await startServe({
    allowOrigin: PREVIEW_ORIGIN,
    catalogReleaseOrigin: RELEASE_ORIGIN,
    catalogDir: dir,
  });
  try {
    const deadline = Date.now() + 20 * 60_000;
    for (;;) {
      let state: string | undefined;
      let error: string | undefined;
      try {
        const res = await fetch(`${warm.baseUrl}/catalog/status`);
        const status = await res.json();
        state = status.state;
        error = status.error;
      } catch {
        // Not accepting yet — keep polling within the deadline.
      }
      if (state === "ready") return;
      if (state === "unavailable") {
        throw new Error(
          "the catalog sync reported unavailable — the preview origin's " +
            "catalog error: " + error,
        );
      }
      if (Date.now() > deadline) {
        throw new Error(
          "the prepared release did not sync within 20 minutes. " +
            "Check .scratch/logs and gui/.dev-catalog-cache.",
        );
      }
      await new Promise((r) => setTimeout(r, 2_000));
    }
  } finally {
    await warm.stop();
  }
}

// Any worker can be first on a clean tree. Keep fixture setup outside the
// UI timeouts and out of the self-contained warm-relaunch test.
const catalogTest = test.extend<{}, { serve: ServeHandle }>({
  serve: [async ({ playwright }, use) => {
    // The middleware builds the release on its first GET. Download the
    // pinned archives before starting the real consumer, whose normal
    // HTTP timeout applies to reading an already published document.
    const origin = await playwright.request.newContext();
    try {
      const release = await origin.get(`${RELEASE_ORIGIN}/catalog-release.json`, {
        timeout: 20 * 60_000,
      });
      await expect(release).toBeOK();
    } finally {
      await origin.dispose();
    }

    const dir = await catalogDir();
    await syncCatalogScratch(dir);
    const serve = await startServe({
      allowOrigin: PREVIEW_ORIGIN,
      catalogReleaseOrigin: RELEASE_ORIGIN,
      catalogDir: dir,
      // The scan descends one level, exactly where the sync extracts faces.
      fontDir: dir,
    });
    try {
      await use(serve);
    } finally {
      await serve.stop();
    }
  }, { scope: "worker", timeout: 25 * 60_000 }],
});

/** The serve's /fonts index, waited until the wanted faces are listed. */
async function serveFacePaths(
  serve: ServeHandle,
  wanted: readonly string[],
  timeout = 240_000,
): Promise<Map<string, string>> {
  const deadline = Date.now() + timeout;
  for (;;) {
    let doc: { ready: boolean; families: Array<{ faces: Array<{ path: string }> }> };
    try {
      doc = await (await fetch(`${serve.baseUrl}/fonts`)).json();
    } catch {
      doc = { ready: false, families: [] };
    }
    const byBase = new Map<string, string>();
    for (const family of doc.families) {
      for (const face of family.faces) {
        byBase.set(basename(face.path), face.path);
      }
    }
    if (doc.ready && wanted.every((file) => byBase.has(file))) return byBase;
    if (Date.now() > deadline) {
      throw new Error(
        `the serve's font scan did not list ${wanted.join(", ")} within ` +
          `${Math.round(timeout / 1000)}s (ready=${doc.ready})`,
      );
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/** Load the built page against the suite's catalog-carrying serve. */
async function loadCatalogPage(page: Page, serve: ServeHandle): Promise<void> {
  await serveFacePaths(serve, ["JetBrainsMonoNerdFont-Regular.ttf"]);
  await page.goto(`/?serve=${encodeURIComponent(serve.baseUrl)}`);
  await waitForFontsReady(page);
  await waitForCatalogReady(page);
}

/** The release document the preview origin serves (the subset truth). */
async function releaseFamilies(page: Page): Promise<string[]> {
  const release = await page.evaluate(async () => {
    const res = await fetch("/dev-catalog/catalog-release.json");
    return (await res.json()) as { families: Array<{ family: string }> };
  });
  return [...new Set(release.families.map((f) => f.family))];
}

/** The app's own curated display data (front pins, slots, groups). */
async function curated() {
  return JSON.parse(
    await readFile(resolve(HERE, "../../gui/src/data/curated-meta.json"), "utf8"),
  ) as {
    front: { en: string[]; cjk: string[] };
    slots?: { cjk?: string[] };
    groups?: Record<string, string[]>;
    families: Record<string, { stars?: number; trait?: string }>;
  };
}

catalogTest("the real catalog lists real families with real meta", async ({ page, serve }) => {
  const errors: string[] = [];
  collectJsErrors(page, errors);
  await loadCatalogPage(page, serve);

  const families = await releaseFamilies(page);
  const meta = await curated();
  const cjkSide = new Set(meta.slots?.cjk ?? []);
  // Group members collapse onto their group's display row.
  const groups = meta.groups ?? {};
  const groupOf = new Map(
    Object.entries(groups).flatMap(([id, members]) =>
      members.map((member) => [member, id] as const),
    ),
  );

  const popup = await openFontPicker(page, "en");
  const rows = popup.locator(".kit-fp");
  // The EN slot lists the manifest's coding families the origin serves
  // (subset − CJK-side ids − SymbolsOnly), the curated FRONT first —
  // JetBrainsMono is the front's lead; 0xProto follows manifest order.
  // Rows read the faces' OWN name-table names (round 9), pinned here
  // as the committed subset fixture's stable identity.
  const enFamilies = families.filter(
    (id) => !cjkSide.has(id) && id !== "NerdFontsSymbolsOnly",
  );
  await expect(rows).toHaveCount(enFamilies.length);
  const frontPinned = new Set(["JetBrainsMono"]);
  const expectedEnRows = [
    ...meta.front.en.filter((id) => enFamilies.includes(id)),
    ...enFamilies.filter((id) => !meta.front.en.includes(id)),
  ];
  const expectedEnNames = expectedEnRows.map((id) =>
    frontPinned.has(id) ? "JetBrainsMono Nerd Font" : "0xProto Nerd Font",
  );
  expect((await rows.allTextContents()).slice(0, expectedEnNames.length)).toEqual(
    expectedEnNames.map((name) => expect.stringContaining(name)),
  );
  // The pinned front's lead row reads the face's OWN name-table name
  // (round 9) with its curated meta: license + trait + stars seed.
  const jb = rows.filter({ hasText: "JetBrainsMono Nerd Font" });
  await expect(jb).toHaveCount(1);
  await expect(jb).toContainText("OFL");
  await expect(jb).toContainText("连字");
  await expect(rows.filter({ hasText: "0xProto Nerd Font" })).toContainText(
    "源码可读性优先",
  );
  // The EN slot never lists the CJK-side families (separate catalogs).
  await expect(rows.filter({ hasText: "LXGW WenKai" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "Noto Sans SC" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // The CJK slot lists exactly the CJK-side families the origin serves
  // (group members collapsed), the prototype's LD front order first —
  // Maple's default cut, the WenKai group base, Noto's display name.
  const cjkDisplayIds = [
    ...new Set(
      families
        .filter((id) => cjkSide.has(id))
        .map((id) => groupOf.get(id) ?? id),
    ),
  ];
  const expectedCjkFront = [
    ...meta.front.cjk.filter((id) => cjkDisplayIds.includes(id)),
    ...cjkDisplayIds.filter((id) => !meta.front.cjk.includes(id)),
  ];
  const cjkRowNames: Record<string, string> = {
    MapleMono: "Maple Mono NF CN",
    LXGWWenKai: "LXGW WenKai",
    NotoSansSC: "Noto Sans SC",
  };
  const cjkPopup = await openFontPicker(page, "cjk");
  await expect(cjkPopup.locator(".kit-fp")).toHaveCount(
    cjkDisplayIds.length,
  );
  const cjkTexts = await cjkPopup.locator(".kit-fp").allTextContents();
  expect(cjkTexts.slice(0, expectedCjkFront.length)).toEqual(
    expectedCjkFront.map(
      (id) => expect.stringContaining(cjkRowNames[id] ?? id),
    ),
  );
  // Exactly ONE WenKai GROUP row: the curated group collapses the
  // manifest's WenKai members onto one chip row.
  expect(
    cjkTexts.filter(
      (row) => row.startsWith("LXGW WenKai") && !row.startsWith("LXGW WenKai "),
    ),
  ).toHaveLength(1);
  // The launch sweep replaces the curated seed whenever GitHub answers.
  // Match the row by family and compare its count with the current source.
  const maple = cjkPopup.locator(".kit-fp", { hasText: "Maple Mono" });
  await expect(maple).toHaveCount(1);
  await expect(maple).toContainText("圆角等宽");
  await expect(async () => {
    const response = await page.request.get(serve.baseUrl + "/catalog/stars");
    expect(response.ok()).toBe(true);
    const { stars } = await response.json();
    const count = stars.MapleMono ?? meta.families.MapleMono?.stars;
    expect(count).toEqual(expect.any(Number));
    expect(await maple.locator(".kit-gh").textContent()).toBe(`${(count / 1000).toFixed(1)}k`);
  }).toPass({ timeout: 10_000 });
  await page.keyboard.press("Escape");

  assertNoJsErrors(errors);
});

catalogTest("a catalog family verifies, becomes pickable, and self-renders", async ({
  page,
  serve,
}) => {
  const errors: string[] = [];
  collectJsErrors(page, errors);
  await loadCatalogPage(page, serve);

  // The first family in release order verifies quickly; picking it
  // loads the REAL font (its face registers through the serve's byte
  // hrefs) and the card renders the family name in its own typeface.
  await pickCatalogFamily(page, "en", "0xProto", 240_000, "0xProto Nerd Font");
  const name = page.locator('[data-role="picker-en"] .kit-hd b');
  // Round 9: the card reads the face's own name-table string.
  await expect(name).toHaveText("0xProto Nerd Font");
  await expect
    .poll(() => name.evaluate((el) => getComputedStyle(el).fontFamily))
    .not.toBe("");

  assertNoJsErrors(errors);
});

catalogTest("the real catalog drives the live submission end to end", async ({
  page,
  serve,
}) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on("response", async (response) => {
    if (response.url().endsWith("/precedence-resolve") && response.status() === 400) {
      errors.push(`preview request rejected: ${await response.text()}`);
    }
  });
  collectJsErrors(page, errors);
  await loadCatalogPage(page, serve);

  // The CJK slot should prefer the cut with Han coverage over NF alone.
  await pickCatalogFamily(page, "en", "JetBrainsMono Nerd Font");
  await pickCatalogFamily(page, "cjk", "Maple Mono", 240_000, "Maple Mono NF CN");

  // The pair tags carry both picks as plain text — the name-table
  // display names (the same ones the picker rows and rail cards
  // render; the raw manifest ids never reach the UI).
  await expect(page.locator(".topbar [data-pair='base']")).toHaveText(
    "JetBrainsMono Nerd Font",
  );
  await expect(page.locator(".topbar [data-pair='donor']")).toHaveText(
    "Maple Mono NF CN",
  );

  // Open-at-the-selection: the EN picker reopens with the checked row
  // already scrolled into the popup's viewport — the scroll area
  // scrolls, not the page.
  const reopened = await openFontPicker(page, "en");
  const inView = await reopened.evaluate((popup) => {
    const area = popup.querySelector(".kit-pks");
    const row = popup.querySelector(".kit-fp[aria-pressed='true']");
    if (!(area instanceof HTMLElement) || !(row instanceof HTMLElement)) {
      return { ok: false, scrollTop: -1 };
    }
    const a = area.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return {
      ok: r.top >= a.top - 1 && r.bottom <= a.bottom + 1,
      scrollTop: area.scrollTop,
    };
  });
  expect(inView.ok).toBe(true);
  expect(inView.scrollTop).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Escape");

  // Rules land in the recipe through the workspace's affordances: a
  // fresh state already declares zh_cn under 文字范围 (the pressed chip);
  // the 日文 chip adds ja (round 5: the four chips are the rail's whole
  // preset surface), the 按编码指定 popup adds a custom range and a
  // single codepoint (留空=单个).
  await pointerClick(
    page,
    page.locator("[data-role='lang-chip'][data-preset='ja']"),
  );

  await pointerClick(page, page.locator("[data-role='range-specify']"));
  const rangePopup = page.locator("[data-range-popup]");
  await expect(rangePopup).toBeVisible();
  await rangePopup.locator("[data-role='range-start']").fill("0x2100");
  await rangePopup.locator("[data-role='range-end']").fill("0x214F");
  await pointerClick(page, rangePopup.locator("[data-role='range-add']"));

  await pointerClick(page, page.locator("[data-role='range-specify']"));
  await expect(rangePopup).toBeVisible();
  await rangePopup.locator("[data-role='range-start']").fill("0x4E2D");
  await rangePopup.locator("[data-role='range-end']").fill("");
  await pointerClick(page, rangePopup.locator("[data-role='range-add']"));

  // Settings land in the recipe's normalization block (the 1.5x width
  // factor is the prototype's compacter CJK width setting).
  await pickSelectOption(
    page,
    page.locator('[data-role="select-baseline"]'),
    "optical",
  );
  await pickSelectOption(
    page,
    page.locator('[data-role="select-cjkWidth"]'),
    "1.5",
  );

  // The synthesize action runs the LIVE flow against the suite's
  // serve. Its submitted body is the workspace's own recipe (ticket
  // #29: one recipe model, one wire-JSON serializer) — the same JSON
  // the old no-service panel previewed, pinned here at the POST seam
  // the serve validates. Every face must belong to the chosen cut.
  const facePaths = await serveFacePaths(serve, [
    "JetBrainsMonoNerdFont-Regular.ttf",
    "MapleMono-NF-CN-Regular.ttf",
  ]);
  const bodyPromise = new Promise<Record<string, unknown>>((resolveBody) => {
    page.on("request", (request: Request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith("/builds")
      ) {
        resolveBody(request.postDataJSON() as Record<string, unknown>);
      }
    });
  });
  await pointerClick(page, page.locator(".topbar [data-role='synthesize']"));
  const panel = page.locator('[data-testid="build-panel"]');
  await expect(panel).toBeVisible();

  const body = (await bodyPromise) as {
    base: Record<string, unknown>;
    donors: Array<Record<string, unknown>>;
    rules: unknown;
    normalization: unknown;
    output: unknown;
  };
  // Compare both cuts to the independently scanned files. In particular,
  // NerdFontMono and NerdFontPropo are separate cuts in the same archive.
  const checkCut = (ref: Record<string, unknown>, prefix: string) => {
    const faces = [...facePaths]
      .filter(([file]) => file.startsWith(prefix) && file.endsWith(".ttf"))
      .map(([, path]) => ({ path, face: 0 }));
    expect(faces.length).toBeGreaterThan(0);
    // The two pinned archives each contain 16 matching faces. An explicit
    // development directory may supply a smaller set, e.g. Regular only.
    if (!process.env.FONTALLOY_DEV_FONT_DIR) expect(faces).toHaveLength(16);
    expect(ref).toEqual({ faces: expect.arrayContaining(faces) });
    expect(ref.faces).toHaveLength(faces.length);
  };
  checkCut(body.base, "JetBrainsMonoNerdFont-");
  expect(body.donors).toHaveLength(1);
  checkCut(body.donors[0]!, "MapleMono-NF-CN-");
  // The boot-seeded zh_cn preset (the declared 文字范围 scope) first,
  // then the 日文 chip's ja preset, then the 按编码指定 rules (the range
  // and the single codepoint). Round 6: side assignments carry the
  // [side, other] preference lists — "用X字体" means X first, the other
  // font filling what X lacks.
  expect(body.rules).toEqual([
    { set: "zh_cn", fonts: ["base", "donor-0"] },
    { set: "ja", fonts: ["base", "donor-0"] },
    { range: "0x2100-0x214F", fonts: ["base", "donor-0"] },
    // 留空=单个: a one-codepoint range (the popup's single form).
    { range: "0x4E2D-0x4E2D", fonts: ["base", "donor-0"] },
  ]);
  expect(body.normalization).toEqual({
    mode: "optical",
    width_factor: 1.5,
  });
  // The selected cuts contribute their slots to the default union.
  expect(body.output).toEqual({ format: "ttc", family: "ChHsich" });

  // The submission reached a running build (the minutes-long merge is
  // the journey suites' story — J11 walks it to the report; this spec
  // pins the recipe contract and leaves the build to the shared
  // serve's teardown).
  const stage = panel.locator("[data-build-stage]").first();
  await expect(stage).toContainText(/排队|正在合成|读取字体/, {
    timeout: 30_000,
  });

  assertNoJsErrors(errors);
});

test("a warm relaunch never shows the first-run screen and settles fast", async ({ page }) => {
  // The warm-boot half of the quiet-launch contract (the gui suite's
  // gated fixtures own the cold half): a cold pass fills THIS test's
  // own scratch — a small real file:// site over the suite's
  // synthetic fixture fonts, nothing shared — then a second serve
  // over the same dir backs the page. The first-run screen must never
  // appear (every status sample is warm-suppressed), the sweep
  // converges at its stat-walk pace, and the serve's own status
  // document says warm.
  test.setTimeout(120_000);
  const fixtures = await serveFixtureDir();
  const site = await buildServeCatalogSite([
    {
      family: "WebWarmAlpha",
      faces: [{ file: "WebWarmAlpha-Regular.ttf", fontPath: join(fixtures, "Alpha.ttf") }],
    },
    {
      family: "WebWarmBeta",
      faces: [{ file: "WebWarmBeta-Regular.ttf", fontPath: join(fixtures, "Beta.ttf") }],
    },
  ]);
  try {
    const cold = await startServe({
      allowOrigin: PREVIEW_ORIGIN,
      catalogReleaseOrigin: site.originUri,
      catalogDir: site.catalogDir,
    });
    try {
      const deadline = Date.now() + 60_000;
      for (;;) {
        let state: string | undefined;
        try {
          state = (
            (await (await fetch(`${cold.baseUrl}/catalog/status`)).json()) as {
              state: string;
            }
          ).state;
        } catch {
          // Not accepting yet — keep polling within the deadline.
        }
        if (state === "ready") break;
        if (state === "unavailable") {
          throw new Error("the cold pass reported unavailable");
        }
        if (Date.now() > deadline) {
          throw new Error("the cold pass never reached ready");
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    } finally {
      await cold.stop();
    }

    const warm = await startServe({
      allowOrigin: PREVIEW_ORIGIN,
      catalogReleaseOrigin: site.originUri,
      catalogDir: site.catalogDir,
    });
    try {
      // The warm answer must be on the serve BEFORE the page loads —
      // then every sample the page takes is suppressed.
      const settleDeadline = Date.now() + 30_000;
      for (;;) {
        const doc = (await (await fetch(`${warm.baseUrl}/catalog/status`))
          .json()) as { state: string; warm?: boolean };
        if (doc.state === "ready" && doc.warm === true) break;
        if (doc.state === "unavailable") {
          throw new Error("the warm pass reported unavailable");
        }
        if (Date.now() > settleDeadline) {
          throw new Error(`the warm pass never settled (${doc.state})`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      const startedAt = Date.now();
      await page.goto(`/?serve=${encodeURIComponent(warm.baseUrl)}`);
      // Sample through the settle: the screen stays hidden at every
      // instant (the suppression is per-sample, not a race) and the
      // workspace is usable from the first sample.
      let settled = false;
      while (!settled) {
        await expect(page.locator(".catalog-screen")).toBeHidden();
        await expect(page.locator(".workspace-rail")).toBeVisible();
        settled = await page.evaluate(
          () => document.documentElement.dataset.catalogSweep === "done",
        );
        if (Date.now() - startedAt > 10_000) break;
        await page.waitForTimeout(300);
      }
      expect(settled, "the warm sweep did not settle within 10s").toBe(true);
      const doc = (await (await fetch(`${warm.baseUrl}/catalog/status`))
        .json()) as { warm?: boolean };
      expect(doc.warm).toBe(true);
    } finally {
      await warm.stop();
    }
  } finally {
    await rm(site.root, { recursive: true, force: true });
  }
});
