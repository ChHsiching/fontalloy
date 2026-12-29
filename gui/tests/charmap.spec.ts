import { test, expect } from "@playwright/test";
import {
  assertNoJsErrors,
  collectJsErrors,
  pointerClick,
  waitForFontsReady,
} from "./helpers";
import {
  ALL_CATEGORY_ID,
  categorySize,
  nthCodepoint,
} from "../src/unicode/blocks";

/** Hex label of a codepoint, the grid's data-cp vocabulary. */
const label = (cp: number): string =>
  `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

test.describe("character map", () => {
  const jsErrors: string[] = [];

  test.beforeEach(async ({ page }) => {
    jsErrors.length = 0;
    collectJsErrors(page, jsErrors);
    await page.goto("/");
    await waitForFontsReady(page);
  });

  test.afterEach(() => assertNoJsErrors(jsErrors));

  /** The live grid geometry: column count + the full-page cell count. */
  async function gridGeometry(page: import("@playwright/test").Page): Promise<{
    columns: number;
    pageSize: number;
  }> {
    return page.evaluate(() => {
      const grid = document.querySelector<HTMLElement>(".kit-grid")!;
      const tracks = getComputedStyle(grid).gridTemplateColumns
        .trim()
        .split(/\s+/).length;
      const cells = grid.querySelectorAll(".kit-cell").length;
      return { columns: tracks, pageSize: cells };
    });
  }

  test("aggregate view: full pages in whole rows, pager and locate work", async ({
    page,
  }) => {
    // Round 5: pages hold a whole number of ROWS (a multiple of the
    // live column count, capped at 1024), and the browsable universe is
    // the VISIBLE codepoints (0x21 first — U+0020 is a separator).
    const size = categorySize(ALL_CATEGORY_ID);
    const { columns, pageSize } = await gridGeometry(page);
    expect(columns).toBeGreaterThan(0);
    expect(pageSize).toBe(Math.min(Math.floor(1024 / columns) * columns, size));
    expect(pageSize % columns).toBe(0);

    const pages = Math.ceil(size / pageSize);
    const pagerText = page.locator(".kit-toolrow [data-pager-label]");
    await expect(pagerText).toHaveText(`第 1/${pages} 页`);
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(pageSize);
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      label(nthCodepoint(ALL_CATEGORY_ID, 0)),
    );

    // Next page via real pointer click: still exactly full.
    await pointerClick(
      page,
      page.locator(".kit-toolrow .kit-pgc button[aria-label='下一页']"),
    );
    await expect(pagerText).toHaveText(`第 2/${pages} 页`);
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(pageSize);
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      label(nthCodepoint(ALL_CATEGORY_ID, pageSize)),
    );

    // The locator jumps to the last page by codepoint (Enter commits).
    const last = nthCodepoint(ALL_CATEGORY_ID, size - 1);
    const locate = page.locator(".kit-toolrow [data-role='locate']");
    await locate.fill(last.toString(16));
    await locate.press("Enter");
    await expect(pagerText).toHaveText(`第 ${pages}/${pages} 页`);
    // The final page holds exactly the remainder — no empty slots.
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(
      size - (pages - 1) * pageSize,
    );
    await expect(page.locator(".charmap-grid .kit-cell").last()).toHaveAttribute(
      "data-cp",
      label(last),
    );

    // Locating the very last scalar value stays clamped on the last page.
    await locate.fill(`U+${last.toString(16).toUpperCase()}`);
    await locate.press("Enter");
    await expect(pagerText).toHaveText(`第 ${pages}/${pages} 页`);
  });

  test("resizing preserves square rows and locate brings offscreen glyphs into view", async ({ page }) => {
    const cells = page.locator(".charmap-grid .kit-cell");
    const locate = page.locator(".kit-modebar [data-role='goto']");
    for (const [width, height] of [[1440, 900], [960, 600], [1280, 800]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(async () => {
        const { columns, pageSize } = await gridGeometry(page);
        return pageSize === Math.floor(1024 / columns) * columns &&
          await cells.first().evaluate((cell, columns) => {
            const items = document.querySelectorAll(".charmap-grid .kit-cell");
            const first = cell.getBoundingClientRect();
            const right = items[columns - 1]!.getBoundingClientRect();
            const next = items[columns]!.getBoundingClientRect();
            return first.width >= 40 && first.width < 45 &&
              Math.abs(first.height - first.width) < 1 &&
              first.top === right.top && right.left > first.left &&
              first.left === next.left && next.top > first.bottom;
          }, columns);
      }).toBe(true);
      await locate.fill("永");
      await locate.press("Enter");
      const cell = page.locator('.charmap-grid [data-cp="U+6C38"]');
      await expect(cell).toHaveClass(/cur/);
      await expect(cell).toBeInViewport({ ratio: 0.98 });
      await pointerClick(page, cell);
      await expect(page.locator("[data-char-popup]")).toContainText("U+6C38");
      await page.keyboard.press("Escape");
      await pointerClick(page, page.locator(".kit-cat-g[data-group='all']"));
    }
  });

  async function pageSizeAt(page: import("@playwright/test").Page, width: number) {
    await page.setViewportSize({ width, height: 800 });
    await expect.poll(async () => {
      const { columns, pageSize } = await gridGeometry(page);
      return pageSize === Math.floor(1024 / columns) * columns;
    }).toBe(true);
    return (await gridGeometry(page)).pageSize;
  }

  test("hover timing does not shift the open glyph detail", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const locate = page.locator(".kit-modebar [data-role='goto']");
    await locate.fill("A");
    await locate.press("Enter");
    const cell = page.locator('.charmap-grid .kit-cell.cur[data-cp="U+0041"]');
    const glyph = page.locator("[data-char-popup] [data-role='char-glyph']");
    await expect(cell).toBeInViewport();
    const rest = (await cell.boundingBox())!;
    const x = rest.x + rest.width / 2;
    const y = rest.y + rest.height / 2;
    const open = async () => {
      await page.mouse.click(x, y);
      await expect(glyph).toHaveText("A");
      await expect(glyph).toBeVisible();
      await glyph.evaluate(async el => {
        await Promise.allSettled(document.getAnimations()
          .filter(a => (a.effect as KeyframeEffect)?.target?.contains(el))
          .map(a => a.finished));
      });
      const box = await glyph.boundingBox();
      expect(box?.height).toBeGreaterThan(0);
      return box;
    };

    // Compare a quick click with a click after the cell has enlarged.
    // The popup remains open after hover ends, so its final position must
    // use the layout box even when the click falls mid-transition.
    const quick = await open();
    await page.keyboard.press("Escape");
    await expect(glyph).toBeHidden();
    await cell.hover();
    await expect.poll(async () => (await cell.boundingBox())!.width).toBeGreaterThan(rest.width + 1);
    expect(await open()).toEqual(quick);
  });

  test("resizing a page preserves the open detail for a cell that stays visible", async ({ page }) => {
    const first = page.locator(".charmap-grid .kit-cell").first();
    const popup = page.getByRole("dialog", { name: "字符详情" });
    await pageSizeAt(page, 1440);
    await pointerClick(page, first);
    await expect(popup).toContainText("U+0021");
    for (const width of [960, 1440]) {
      await pageSizeAt(page, width);
      await expect(first).toHaveClass(/cur/);
      await expect(first).toBeInViewport();
      await expect(popup).toBeVisible();
      await expect(popup).toContainText("U+0021");
      await expect(popup).toBeInViewport({ ratio: 0.99 });
    }
  });

  test("details follow a located glyph through automatic scrolling and page changes", async ({ page }) => {
    const wide = await pageSizeAt(page, 1440);
    const narrow = await pageSizeAt(page, 960);
    const boundary = label(nthCodepoint("cjk-unified", Math.min(wide, narrow)));
    const locate = page.locator(".kit-modebar [data-role='goto']");
    const cursor = page.locator(".charmap-grid .kit-cell.cur");
    const popup = page.getByRole("dialog", { name: "字符详情" });
    for (const cp of ["U+0067", "U+6C38", boundary]) {
      await locate.fill(cp);
      await locate.press("Enter");
      await expect(cursor).toHaveAttribute("data-cp", cp);
      await expect(cursor).toBeInViewport({ ratio: 0.98 });
      await pointerClick(page, cursor);
      await expect(popup).toContainText(cp);
      for (const [width, height] of [[1440, 720], [960, 1080], [960, 600], [1280, 720]] as const) {
        await page.setViewportSize({ width, height });
        // Allow both the grid's resize observer and the ensuing scroll to run.
        await page.evaluate(() => new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        ));
        await expect(cursor).toHaveAttribute("data-cp", cp);
        await expect(cursor).toBeInViewport({ ratio: 0.98 });
        await expect(popup).toHaveClass(/\bopen\b/);
        await expect(popup).toBeInViewport({ ratio: 0.98 });
        await expect(popup).toContainText(cp);
        await expect.poll(async () => {
          const cell = await cursor.boundingBox();
          const card = await popup.boundingBox();
          if (!cell || !card) return Infinity;
          const gap = Math.min(Math.abs(card.y - cell.y - cell.height), Math.abs(cell.y - card.y - card.height));
          const center = cell.x + cell.width / 2;
          return Math.max(gap, card.x - center, center - card.x - card.width);
        }, { message: `${cp} anchored after resizing to ${width}×${height}` }).toBeLessThanOrEqual(10);
      }
      await page.keyboard.press("Escape");
    }
  });

  test("the previous button moves from the displayed last page after a resize", async ({ page }) => {
    const size = categorySize(ALL_CATEGORY_ID);
    const wide = await pageSizeAt(page, 1440);
    const narrow = await pageSizeAt(page, 960);
    const last = Math.ceil(size / Math.min(wide, narrow));
    const nextLast = Math.ceil(size / Math.max(wide, narrow));
    expect(nextLast).toBeLessThan(last);
    await pageSizeAt(page, wide < narrow ? 1440 : 960);
    const pager = page.locator(".kit-toolrow [data-pager-label]");
    await pointerClick(page, pager);
    const input = page.locator(".kit-toolrow [data-pager-input]");
    await input.fill(String(last));
    await input.press("Enter");
    await expect(pager).toHaveText(`第 ${last}/${last} 页`);
    await page.setViewportSize({ width: wide < narrow ? 960 : 1440, height: 800 });
    await expect(pager).toHaveText(`第 ${nextLast}/${nextLast} 页`);
    await pointerClick(page, page.locator(".kit-toolrow [data-pager-arrow='prev']"));
    await expect(pager).toHaveText(`第 ${nextLast - 1}/${nextLast} 页`);
  });

  test("returning to a mode keeps its own reading position", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const locate = page.locator(".kit-modebar [data-role='goto']");
    const cursor = page.locator('.charmap-grid .kit-cell.cur[data-cp="U+6C38"]');
    const grid = page.locator(".charmap-grid .kit-gw");
    const scenes = page.locator(".kit-scene-wrap");
    const mode = (value: string) =>
      pointerClick(page, page.locator(`.kit-modebar [data-value='${value}']`));
    const offset = (el: typeof grid) => el.evaluate(node => node.scrollTop);
    await locate.fill("U+6C38");
    await locate.press("Enter");
    await expect(cursor).toBeInViewport({ ratio: 0.98 });
    await pointerClick(page, cursor);
    await expect(page.locator("[data-char-popup].open")).toBeVisible();
    const original = await offset(grid);
    expect(original).toBeGreaterThan(300);
    await mode("scene");
    await scenes.hover();
    await page.mouse.wheel(0, 320);
    await expect.poll(() => offset(scenes)).toBeGreaterThan(150);
    const reading = await offset(scenes);
    await mode("charmap");
    await expect.poll(() => offset(grid)).toBe(original);
    await expect(cursor.locator(".ch")).toBeInViewport({ ratio: 0.98 });
    await expect(page.locator("[data-char-popup]")).toBeHidden();

    // Deliberately move away. Returning must not re-run the old query.
    await grid.hover();
    await page.mouse.wheel(0, -500);
    await expect.poll(() => offset(grid)).toBeLessThan(original - 300);
    const browsing = await offset(grid);
    await mode("scene");
    await expect.poll(() => offset(scenes)).toBe(reading);
    await mode("charmap");
    await expect.poll(() => offset(grid)).toBe(browsing);
    await expect(cursor).not.toBeInViewport();
  });

  test("a shorter window keeps a visible search result, including a resize in scenes", async ({ page }) => {
    const locate = page.locator(".kit-modebar [data-role='goto']");
    const glyph = page.locator('.charmap-grid .kit-cell.cur[data-cp="U+6C38"] .ch');
    for (const detached of [true, false]) {
      await page.setViewportSize({ width: 1280, height: 1080 });
      await locate.fill("永");
      await locate.press("Enter");
      await expect(glyph).toBeInViewport();
      await expect.poll(async () => (await glyph.boundingBox())?.y ?? 0).toBeGreaterThan(590);
      if (detached) await pointerClick(page, page.locator(".kit-modebar [data-value='scene']"));
      await page.setViewportSize({ width: 1280, height: 600 });
      if (detached) await pointerClick(page, page.locator(".kit-modebar [data-value='charmap']"));
      await expect(glyph).toBeInViewport({ ratio: 0.98 });
    }
  });

  test("a rapid resize keeps the located glyph visible after the grid reflows", async ({ page }) => {
    const wide = { width: 1280, height: 720 };
    await page.setViewportSize(wide);
    const locate = page.locator(".kit-modebar [data-role='goto']");
    const glyph = page.locator('.charmap-grid .kit-cell.cur[data-cp="U+6C38"] .ch');
    await locate.fill("U+6C38");
    await locate.press("Enter");
    await expect(glyph).toBeInViewport({ ratio: 0.98 });

    const painted = () => page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    ));

    // Drag through a narrow window before the next paint can finish
    // centering the previous layout. The glyph must survive every turn.
    for (const width of [960, 1030, 960]) {
      await page.setViewportSize({ width, height: 600 });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      await page.setViewportSize(wide);
      await painted();
      await expect(glyph).toBeInViewport({ ratio: 0.98 });
    }

    // A deliberate scroll away still takes precedence over the old search.
    const grid = page.locator(".charmap-grid .kit-gw");
    await grid.hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(() => grid.evaluate(el => el.scrollTop)).toBe(0);
    await expect(glyph).toBeHidden();
    await page.setViewportSize({ width: 960, height: 600 });
    await painted();
    await expect(glyph).not.toBeInViewport();
    expect(await grid.evaluate(el => el.scrollTop)).toBe(0);
  });

  test("a located character stays in view when resizing changes its page", async ({ page }) => {
    const wide = await pageSizeAt(page, 1440);
    const narrow = await pageSizeAt(page, 960);
    expect(wide).not.toBe(narrow);
    // The first character of the shorter layout's second page still
    // belongs to page 1 in the longer layout.
    const cp = label(nthCodepoint("cjk-unified", Math.min(wide, narrow)));
    const locate = page.locator(".kit-modebar [data-role='goto']");
    await locate.fill(cp);
    await locate.press("Enter");
    const cursor = page.locator(".charmap-grid .kit-cell.cur");
    await expect(cursor).toHaveAttribute("data-cp", cp);
    await expect(cursor).toBeInViewport({ ratio: 0.98 });
    for (const width of [1440, 960]) {
      const size = await pageSizeAt(page, width);
      const pageNo = size === Math.min(wide, narrow) ? 2 : 1;
      await expect(page.locator(".kit-toolrow [data-pager-label]")).toContainText(`第 ${pageNo}/`);
      await expect(cursor).toHaveAttribute("data-cp", cp);
      await expect(cursor).toBeInViewport({ ratio: 0.98 });
    }

    // The detached grid does not receive resize notifications in scene
    // mode. A locate there must use the new geometry on its first render.
    await pointerClick(page, page.locator(".kit-cat-g[data-group='all']"));
    await pointerClick(page, page.locator(".kit-modebar [data-value='scene']"));
    await expect(page.locator(".scenes")).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 800 });
    await locate.fill(cp);
    await locate.press("Enter");
    await expect.poll(async () => (await gridGeometry(page)).pageSize).toBe(wide);
    await expect(cursor).toHaveAttribute("data-cp", cp);
    await expect(cursor).toBeInViewport({ ratio: 0.98 });

    await pointerClick(page, page.locator(".kit-modebar [data-value='scene']"));
    await page.setViewportSize({ width: 960, height: 720 });
    await pointerClick(page, page.locator(".kit-modebar [data-value='charmap']"));
    await expect.poll(async () => (await gridGeometry(page)).pageSize).toBe(narrow);
    await expect(cursor).toHaveAttribute("data-cp", cp);
    await expect(cursor.locator(".ch")).toBeInViewport({ ratio: 0.98 });
  });

  test("locate distinguishes icon allocations from the gaps between them", async ({ page }) => {
    const input = page.locator(".kit-modebar [data-role='goto']");
    const cursor = page.locator(".charmap-grid .kit-cell.cur");
    for (const [cp, category] of [
      ["U+E300", "nf-misc"], ["U+E500", "all"], ["U+ED00", "nf-fontawesome"],
    ]) {
      await input.fill(cp);
      await input.press("Enter");
      await expect(cursor).toHaveAttribute("data-cp", cp);
      await expect(cursor).toBeInViewport({ ratio: 0.98 });
      if (category === "all") {
        await expect(page.locator(".kit-cat-s")).toHaveCount(0);
      } else {
        await expect(page.locator(`.kit-cat-s[data-block='${category}']`)).toHaveClass(/\bon\b/);
      }
    }
  });

  test("both locate fields treat a single hex digit as a character", async ({ page }) => {
    const cursor = page.locator(".charmap-grid .kit-cell.cur");
    const top = page.locator(".kit-modebar [data-role='goto']");
    const row = page.locator(".kit-toolrow [data-role='locate']");
    for (const input of [top, row]) {
      for (const [query, wanted] of [
        ["A", "A"], ["f", "f"], ["0", "0"], ["9", "9"], ["永", "永"],
        ["0x0041", "A"], ["4E2D", "中"], ["U+0030", "0"],
      ] as const) {
        await input.fill(query);
        await input.press("Enter");
        await expect(cursor).toHaveAttribute("data-cp", label(wanted.codePointAt(0)!));
        await expect(cursor).toBeInViewport({ ratio: 0.98 });
      }
    }
  });

  test("keyboard locate and scrolling dismiss details for the previous cell", async ({ page }) => {
    const input = page.locator(".kit-modebar [data-role='goto']");
    const popup = page.getByRole("dialog", { name: "字符详情" });
    const cursor = page.locator(".charmap-grid .kit-cell.cur");
    for (const ch of ["永", "g", "永"]) {
      // Keyboard focus can move without a pointerdown outside the dialog.
      await input.fill(ch);
      await input.press("Enter");
      const cp = label(ch.codePointAt(0)!);
      await expect(cursor).toHaveAttribute("data-cp", cp);
      await expect(cursor).toBeInViewport({ ratio: 0.98 });
      await expect(popup).toBeHidden();
      await pointerClick(page, cursor);
      await expect(popup).toContainText(cp);
      await expect(popup).toBeVisible();
    }
    await page.locator(".charmap-grid .kit-cell").first().scrollIntoViewIfNeeded();
    await expect(cursor).not.toBeInViewport();
    await expect(popup).toBeHidden();
  });

  test("opening one character leaves the other cells untouched", async ({ page }) => {
    const grid = page.locator(".charmap-grid .kit-grid");
    const first = grid.locator(".kit-cell").first();
    const changes = await grid.evaluateHandle((host) => {
      const touched = new Set<Element>();
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          const cell = (record.target as Element).closest(".kit-cell");
          if (cell) touched.add(cell);
        }
      });
      observer.observe(host, { attributes: true, childList: true, subtree: true });
      return { touched, observer };
    });
    await pointerClick(page, first);
    await expect(first).toHaveClass(/cur/);
    expect(await changes.evaluate(({ observer, touched }) => {
      observer.disconnect();
      return touched.size;
    })).toBe(1);
    await changes.dispose();
  });

  test("scrolling paints deferred glyphs without losing cell geometry", async ({ page }) => {
    const cells = page.locator(".charmap-grid .kit-cell");
    const first = cells.first();
    const last = cells.last();
    // Measuring the inner rectangle forces layout even in a skipped subtree.
    const painted = (cell: typeof cells) =>
      cell.locator(".ch").evaluate((glyph) => glyph.checkVisibility());
    for (const [near, far] of [[first, last], [last, first], [first, last]] as const) {
      await near.scrollIntoViewIfNeeded();
      await expect(near).toBeInViewport();
      await expect.poll(() => painted(near)).toBe(true);
      await expect.poll(() => painted(far)).toBe(false);
      // The outer cell remains a real scroll target for locate and selection.
      await expect(near).toHaveCSS("border-top-width", "1px");
      await expect(far).toHaveCSS("border-top-width", "0px");
      for (const cell of [near, far]) {
        const { width, height } = await cell.evaluate(el => el.getBoundingClientRect().toJSON());
        expect(width).toBeGreaterThanOrEqual(40);
        expect(Math.abs(width - height)).toBeLessThan(1);
      }
    }
    await pointerClick(page, first);
    await expect(page.locator("[data-role='char-glyph']")).toHaveText(
      (await first.getAttribute("data-ch"))!,
    );
  });

  test("codepoint labels follow scrolling and changes made while a row is offscreen", async ({ page }) => {
    const cells = page.locator(".charmap-grid .kit-cell");
    const toggle = page.locator('[data-role="toggle-codepoints"]');
    const first = cells.first();
    const last = cells.last();
    await expect(last).toHaveCSS("border-top-width", "0px");
    await pointerClick(page, toggle);
    await expect(first.locator(".cp")).toBeVisible();
    await expect(last).toHaveClass(/hascp/);
    // Changing coverage or toggling labels must not populate the entire page.
    await expect(last.locator(".cp")).toHaveCount(0);

    // Fresh cells should follow the same rule as an in-place update.
    await pointerClick(page, page.locator(".kit-cat-g[data-group='cjk']"));
    await pointerClick(page, page.locator(".kit-cat-s[data-block='cjk-unified']"));
    await expect(first).toHaveAttribute("data-cp", "U+4E00");
    await expect(first.locator(".cp")).toHaveText("4E00");
    await expect(last).toHaveCSS("border-top-width", "0px");
    await expect(last).toHaveClass(/hascp/);
    await expect(last.locator(".cp")).toHaveCount(0);
    const cp = (await last.getAttribute("data-cp"))!.slice(2);
    await last.scrollIntoViewIfNeeded();
    await expect(last.locator(".cp")).toHaveText(cp);
    await expect(last.locator(".cp")).toBeVisible();
    await first.scrollIntoViewIfNeeded();
    await expect(last).toHaveCSS("border-top-width", "0px");
    await pointerClick(page, toggle);
    await last.scrollIntoViewIfNeeded();
    await expect(last.locator(".ch")).toBeVisible();
    await expect(last.locator(".cp")).toHaveCount(0);
  });

  test("invisible codepoints never render as blank cells", async ({ page }) => {
    // Round 5, owner item 1: the prototype's hand-curated blocks contain
    // no control/format/separator/unassigned codepoints — the browsable
    // ranges exclude them (U+0020, U+007F–U+00A0 & co are absent, and
    // the first aggregate cell is U+0021).
    await pointerClick(
      page,
      page.locator(".kit-cat-g[data-group='latin-europe']"),
    );
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='basic-latin']"),
    );
    // 0x21..0x7E: space and DEL are gone; every remaining cell has ink.
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(94);
    await expect(page.locator(".charmap-grid .kit-cell[data-cp='U+0020']")).toHaveCount(0);
    await expect(page.locator(".charmap-grid .kit-cell[data-cp='U+007F']")).toHaveCount(0);

    await pointerClick(page, page.locator(".kit-cat-s[data-block='latin-1']"));
    // 0xA1..0xFF: C1 controls and NBSP never show as blanks.
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(94);
    await expect(page.locator(".charmap-grid .kit-cell[data-cp='U+00A0']")).toHaveCount(0);
    await expect(page.locator(".charmap-grid .kit-cell[data-cp='U+0085']")).toHaveCount(0);
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      "U+00A1",
    );

    // A query for an invisible codepoint is a silent no-op: the grid
    // stays put (prototype parity for unknown characters).
    const before = await page.evaluate(
      () => document.querySelectorAll(".charmap-grid .kit-cell").length,
    );
    const locate = page.locator(".kit-toolrow [data-role='locate']");
    await locate.fill("U+0007");
    await locate.press("Enter");
    await expect(
      page.locator(".kit-toolrow [data-pager-label]"),
    ).toBeHidden(); // single-page block keeps the pager hidden
    expect(
      await page.evaluate(
        () => document.querySelectorAll(".charmap-grid .kit-cell").length,
      ),
    ).toBe(before);
  });

  test("the chip bar's two levels coexist with the aggregate view", async ({
    page,
  }) => {
    const { pageSize } = await gridGeometry(page);
    // Pick the CJK group, then the unified ideographs block chip.
    await pointerClick(page, page.locator(".kit-cat-g[data-group='cjk']"));
    await expect(page.locator(".kit-cat-s[data-block='g:cjk']")).toHaveClass(/on/);
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='cjk-unified']"),
    );

    await expect(page.locator(".kit-toolrow [data-pager-label]")).toHaveText(
      `第 1/${Math.ceil(categorySize("cjk-unified") / pageSize)} 页`,
    );
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      "U+4E00",
    );

    // The stats bar reports the WHOLE MERGE (prototype parity): its
    // counters never follow the browsing category — without picks the
    // universe is empty in every view.
    await expect(page.locator("[data-stat='total']")).toHaveText("0");

    // The 全部 chip is one click away and resets the page.
    await pointerClick(
      page,
      page.locator(".kit-toolrow .kit-pgc button[aria-label='下一页']"),
    );
    await pointerClick(page, page.locator(".kit-cat-g[data-group='all']"));
    await expect(page.locator(".kit-toolrow [data-pager-label]")).toHaveText(
      `第 1/${Math.ceil(categorySize(ALL_CATEGORY_ID) / pageSize)} 页`,
    );
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      label(nthCodepoint(ALL_CATEGORY_ID, 0)),
    );
    // Back in the group, its aggregate chip (g:cjk) browses the union.
    await pointerClick(page, page.locator(".kit-cat-g[data-group='cjk']"));
    await expect(page.locator(".kit-toolrow [data-pager-label]")).toHaveText(
      `第 1/${Math.ceil(categorySize("g:cjk") / pageSize)} 页`,
    );
  });

  test("every cell renders its codepoint as text in the DOM", async ({
    page,
  }) => {
    await pointerClick(
      page,
      page.locator(".kit-cat-g[data-group='latin-europe']"),
    );
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='basic-latin']"),
    );
    // The cell for U+0041 contains the character itself as DOM text.
    const cellA = page.locator(".charmap-grid .kit-cell[data-cp='U+0041']");
    await expect(cellA).toHaveCount(1);
    expect((await cellA.textContent()) ?? "").toContain("A");
  });

  test("the 图标 group carries the eight publisher sub-blocks (round 7)", async ({
    page,
  }) => {
    const SUBS = [
      "nf-powerline",
      "nf-seti-devicons",
      "nf-codicons",
      "nf-fontawesome",
      "nf-fontlogos",
      "nf-octicons",
      "nf-material",
      "nf-misc",
    ] as const;
    await pointerClick(page, page.locator(".kit-cat-g[data-group='icons']"));
    // The round-6 single "Nerd Font" chip is gone; every publisher
    // macro-block has its own chip.
    await expect(
      page.locator(".kit-cat-s[data-block='nf-icons']"),
    ).toHaveCount(0);
    for (const id of SUBS) {
      await expect(
        page.locator(`.kit-cat-s[data-block='${id}']`),
      ).toHaveCount(1);
    }

    // A sub-block enumerates its curated intervals, not its hull:
    // Powerline starts at U+E0A0 (the E000–E00A Pomicons stay in 杂项),
    // and its six disjoint intervals count 40 visible cells.
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='nf-powerline']"),
    );
    await expect(page.locator(".charmap-grid .kit-cell")).toHaveCount(
      categorySize("nf-powerline"),
    );
    expect(categorySize("nf-powerline")).toBe(40);
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      "U+E0A0",
    );

    // Font Awesome's hull overlaps three neighbors (E200–E2A9 wraps the
    // Powerline/杂项 gap); its enumeration starts at its own E200
    // allocation and never lists a neighbor's codepoint.
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='nf-fontawesome']"),
    );
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      "U+E200",
    );
    await expect(
      page.locator(".charmap-grid .kit-cell[data-cp='U+E5FA']"),
    ).toHaveCount(0); // Seti's first codepoint is never Font Awesome's

    // Material browses the Supplementary PUA-A plane — surrogate-pair
    // codepoints the grid renders like the emoji plane.
    await pointerClick(
      page,
      page.locator(".kit-cat-s[data-block='nf-material']"),
    );
    await expect(page.locator(".charmap-grid .kit-cell").first()).toHaveAttribute(
      "data-cp",
      "U+F0001",
    );
    await expect(
      page.locator(".kit-toolrow [data-pager-label]"),
    ).toBeVisible(); // 6,896 cells — multiple pages
  });
});
