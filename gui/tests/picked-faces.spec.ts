import { expect, test, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { assertNoJsErrors, collectJsErrors, pointerClick, waitForFontsReady } from "./helpers";
import {
  generateBigTtc,
  generateFamily,
  generateFonts,
  generateKaiDonor,
  generateTtc,
  generateVfFace,
  generateWeightedFace,
  startServeFixture,
  type ServeFixture,
} from "./serve";

// A real browser upload does not live under --font-dir. Read the saved
// artifact back through the public local-font scan, independently of the
// report and of any paths the client chose when submitting the recipe.
test.describe("preview and output use the same picked faces", () => {
  let service: ServeFixture;
  let root: string;
  let saved: string[];
  let errors: string[];

  test.beforeEach(async ({ page }) => {
    service = await startServeFixture(120);
    root = await mkdtemp(resolve(tmpdir(), "fontalloy-picked-"));
    saved = [];
    errors = [];
    collectJsErrors(page, errors);
    await page.exposeFunction("writeTestFont", async (name: string, data: string) => {
      const path = resolve(root, name);
      await writeFile(path, Buffer.from(data, "base64"));
      saved.push(path);
      return { saved: true, path };
    });
    await page.addInitScript((serveUrl) => {
      Object.assign(window, {
        __FONTALLOY_CONFIG__: {
          serveUrl,
          readFontPath: async (path: string) => ({ isDirectory: false, paths: [path] }),
          saveArtifactAs: async (name: string) => {
            document.body.dataset.exportName = name;
            return { saved: false, path: null };
          },
          saveArtifact: (name: string, bytes: Uint8Array) =>
            (window as unknown as { writeTestFont: (name: string, data: string) => Promise<unknown> })
              .writeTestFont(name, btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))),
        },
      });
    }, service.url);
    await page.goto("/");
    await waitForFontsReady(page);
  });

  test.afterEach(async ({ page }) => {
    // Retire the consumer first. A previous preview subset can still be
    // in flight when the user has already switched to a different mode.
    await page.close();
    await service?.dispose();
    if (root) await rm(root, { recursive: true, force: true });
    assertNoJsErrors(errors);
  });

  for (const [request, action] of [
    ["health", "upload"],
    ["fonts", "path"],
  ] as const) {
    test(`an early ${action} survives a pending /${request} at startup`, async ({ page }) => {
      // Delay the real response. Never replace the service, scan or file.
      let resume!: () => void;
      const hold = new Promise<void>((resolve) => { resume = resolve; });
      const target = service.url + "/" + request;
      await page.route(target, async (route) => {
        await hold;
        await route.continue();
      });
      const pending = page.waitForRequest(target);
      const popup = page.locator('[data-picker-popup="en"]');
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await pending;
        await page.locator('[data-role="picker-en"] .kit-hd').click();
        if (action === "upload") {
          await page.locator("input[data-role='font-file']").setInputFiles(service.baseFont);
          resume();
        } else {
          const input = popup.locator("input[data-role='font-path']");
          await input.fill(service.baseFont);
          await input.press("Enter");
          // The optional /fonts index must not hold a local path hostage.
        }
        await expect(popup).toBeHidden({ timeout: 10_000 });
        await expect(page.locator(".topbar [data-pair='base']")).toHaveText("AlloyBase");
      } finally {
        resume();
      }
    });
  }

  test("a local upload recovers from a timed-out startup probe", async ({ page }) => {
    const target = service.url + "/health";
    let probes = 0;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    await page.route(target, async route => {
      if (++probes === 1) await delayed;
      await route.continue();
    });
    const missed = page.waitForEvent("requestfailed", r => r.url() === target);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await missed;
    } finally {
      release();
    }
    await upload(page, "en", service.baseFont);
    await expect(page.locator(".topbar [data-pair='base']")).toHaveText("AlloyBase");
    expect(probes).toBe(2);
  });

  async function upload(page: Page, role: string, files: string | string[], clockPaused = false) {
    await pointerClick(page, page.locator(`[data-role="picker-${role}"] .kit-hd`));
    const popup = page.locator(`[data-picker-popup="${role}"]`);
    await expect(popup).toBeVisible();
    await page.locator("input[data-role='font-file']").setInputFiles(files);
    if (clockPaused) {
      // Registration yields between faces. Advance only the page clock,
      // leaving HTTP requests and font loading on their real schedules.
      await expect.poll(async () => {
        await page.clock.runFor(32);
        return popup.isHidden();
      }, { timeout: 15_000 }).toBe(true);
    }
    await expect(popup).toBeHidden({ timeout: 15_000 });
    await waitForFontsReady(page);
  }

  async function build(page: Page, extension: string, timeout = 12_000) {
    const button = page.locator(".topbar [data-role='synthesize']");
    await expect(button).toHaveAttribute("aria-disabled", "false");
    await pointerClick(page, button);
    await expect.poll(async () =>
      saved[0] ?? await page.locator('[data-testid="build-panel"]').textContent(),
      { timeout }
    ).toBe(resolve(root, `ChHsich.${extension}`));
    const result = await page.request.post(service.url + "/local-fonts", {
      data: { paths: saved },
    });
    expect(result.ok()).toBe(true);
    const doc = await result.json();
    expect(doc.skipped).toEqual([]);
    expect(doc.families).toHaveLength(1);
    return doc.families[0].cuts[0].faces as Array<{
      weight: number;
      italic: boolean;
      coverage: { latin: boolean; cjk: boolean };
    }>;
  }

  test("a file that changes during a pending pick is not mistaken for a dead service", async ({ page }) => {
    const path = resolve(root, "changed.ttf");
    await writeFile(path, await readFile(service.baseFont));
    let resume!: () => void;
    const hold = new Promise<void>((resolve) => { resume = resolve; });
    const health = service.url + "/health";
    await page.route(health, async (route) => {
      await hold;
      await route.continue();
    });
    const pending = page.waitForRequest(health);
    const popup = page.locator('[data-picker-popup="en"]');
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await pending;
      await page.locator('[data-role="picker-en"] .kit-hd').click();
      await page.locator("input[data-role='font-file']").setInputFiles(path);
      // Chromium cannot stream the old File once the original changes.
      await writeFile(path, await readFile(service.donorFont));
    } finally {
      resume();
    }
    const error = popup.locator("[data-picker-error]");
    await expect(error).toContainText("changed.ttf");
    // Consume just the expected browser transport failure in this case.
    expect(errors).toEqual(["console.error: Failed to load resource: net::ERR_UPLOAD_FILE_CHANGED"]);
    errors.shift();
    await expect(error).toContainText("请确认文件仍可读取");
    expect((await page.request.get(health)).ok()).toBe(true);
    await page.locator("input[data-role='font-file']").setInputFiles(service.baseFont);
    await expect(popup).toBeHidden();
    await expect(page.locator(".topbar [data-pair='base']")).toHaveText("AlloyBase");
  });

  test("a full output face keeps every character and reports its omitted alternates", async ({ page }) => {
    test.setTimeout(120_000);
    const pair = await generateFonts(root, { capacityBase: true, donorGlyphs: 700 });
    await upload(page, "en", pair.base);
    await upload(page, "cjk", pair.donor);
    const response = page.waitForResponse((r) => /\/builds\/[^/]+\/report$/.test(r.url()), {
      timeout: 60_000,
    });
    const faces = await build(page, "ttf", 60_000);
    expect(faces).toHaveLength(1);
    expect(faces[0]).toMatchObject({
      glyphs: 65_535, coverage: { codepoints: 65_534, latin: true, cjk: true },
    });
    const report = await (await response).json();
    expect(report.weights[0].omitted_features).toEqual(["ss01"]);
    const panel = page.getByTestId("build-panel");
    await expect(panel).toContainText("部分备选字形未写入");
    await pointerClick(page, panel.locator(".report-details > summary"));
    await expect(panel.locator(".report-fact").filter({ hasText: "省略备选字形" }))
      .toContainText("400 常规");

    // The browser must also accept the full face with no source selected.
    const original = await readFile(saved[0]!);
    await page.reload();
    await waitForFontsReady(page);
    await upload(page, "en", saved[0]!);
    await expect(page.locator(".topbar [data-pair='base']")).toHaveText("ChHsich");
    const locate = page.locator(".kit-modebar [data-role='goto']");
    await locate.fill("U+4E2D");
    await locate.press("Enter");
    await expect(page.locator('.charmap-grid .kit-cell.cur[data-cp="U+4E2D"]'))
      .toHaveAttribute("data-winner", "base");

    // One more required character cannot fit. Never drop it or replace
    // the valid download with a silently truncated result.
    const larger = await generateFonts(resolve(root, "more"), { donorGlyphs: 701 });
    await upload(page, "en", pair.base);
    await upload(page, "cjk", larger.donor);
    await pointerClick(page, page.locator(".topbar [data-role='synthesize']"));
    await expect(panel.locator("[data-build-error]").first()).toContainText(
      "超过单个字体能容纳的字形数量", { timeout: 30_000 },
    );
    expect(saved).toHaveLength(1);
    expect(original.equals(await readFile(saved[0]!))).toBe(true);
  });

  test.describe("desktop at 125% display scale", () => {
    test.use({ deviceScaleFactor: 1.25, viewport: { width: 1024, height: 640 } });

    test("the enlarged glyph keeps its pixel alignment after reopening", async ({ page }) => {
      await upload(page, "en", service.baseFont);
      await upload(page, "cjk", service.donorFont);
      const locate = page.locator(".kit-modebar [data-role='goto']");
      const popup = page.locator("[data-char-popup].open");
      const inspect = async (winner: string) => {
        await locate.fill("U+4E2D");
        await locate.press("Enter");
        const cell = page.locator('.charmap-grid .kit-cell.cur[data-cp="U+4E2D"]');
        await expect(cell).toHaveAttribute("data-winner", winner);
        await pointerClick(page, cell);
        const glyph = popup.locator("[data-role='char-glyph']");
        await expect(glyph).toHaveText("中");
        await expect(glyph).toBeInViewport({ ratio: 0.99 });
        await waitForFontsReady(page);
        // Playwright rounds a locator screenshot to whole CSS pixels.
        // Crop the displayed pixels from one viewport capture instead.
        const frame = await page.screenshot({ animations: "disabled" });
        const ink = await glyph.evaluate(async (el, encoded) => {
          const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
          const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
          const rect = el.getBoundingClientRect();
          const px = (v: number) => Math.round(v * devicePixelRatio);
          const canvas = document.createElement("canvas");
          canvas.width = px(rect.width);
          canvas.height = px(rect.height);
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(image, -px(rect.x), -px(rect.y));
          image.close();
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const colors = new Uint32Array(pixels.data.buffer);
          if (!colors.some(c => c !== colors[0])) throw new Error("Empty glyph capture");
          return canvas.toDataURL();
        }, frame.toString("base64"));
        // Losing the font switch changes the popup height. The new origin
        // must have the same physical pixel alignment, even above a cell.
        const y = await popup.evaluate(el => el.getBoundingClientRect().y * devicePixelRatio);
        await page.keyboard.press("Escape");
        return { ink, y };
      };
      const pair = await inspect("donor-0");
      await build(page, "ttf");
      await page.reload();
      await upload(page, "en", saved[0]!);
      const alone = await inspect("base");
      const delta = alone.y - pair.y;
      // Allow for layout units (1/64 CSS px) before comparing the actual pixels.
      expect(Math.abs(delta - Math.round(delta))).toBeLessThan(0.025);
      expect(alone.ink === pair.ink).toBe(true);
    });

    test("long font names leave the grid and the desktop controls in place", async ({ page }) => {
      // Include the three desktop window buttons. A browser alone has
      // more space for names and can miss the wrapped synthesis button.
      await page.addInitScript((url) => {
        Object.assign(window, {
          __TAURI_INTERNALS__: {
            invoke: async (cmd: string) => cmd === "serve_url" ? url : null,
          },
        });
      }, service.url);
      await page.reload();
      await waitForFontsReady(page);
      const bar = page.locator(".kit-topbar");
      const close = bar.locator('[data-role="win-close"]');
      const button = bar.locator('[data-role="synthesize"]');
      await expect(close).toBeVisible();
      const height = await bar.evaluate(el => el.offsetHeight);
      const grid = page.locator(".charmap-grid");
      const family = "Alloy Extended Monospace";
      const donorName = "Alloy Traditional Han Monospace Extended";
      const { donor } = await generateFonts(root, { donorName });
      const base = await generateWeightedFace(root, family, "Extended", 400);
      const load = async (slot: string, path: string) => {
        await pointerClick(page, page.locator(`[data-role="picker-${slot}"] .kit-hd`));
        const popup = page.locator(`[data-picker-popup="${slot}"]`);
        const input = popup.locator('[data-role="font-path"]');
        await input.fill(path);
        await input.press("Enter");
        await expect(popup).toBeHidden({ timeout: 15_000 });
      };
      await load("en", base);
      await expect(page.locator('.kit-cell[data-cp="U+0041"]')).toHaveAttribute("data-winner", "base");
      const top = (await grid.boundingBox())!.y;
      await load("cjk", donor);
      await expect(button).toHaveAttribute("aria-disabled", "false");
      await expect(bar.locator("[data-pair='base']")).toHaveAttribute("title", family);
      await expect(bar.locator("[data-pair='donor']")).toHaveAttribute("title", donorName);
      for (const width of [1024, 960, 1280]) {
        await page.setViewportSize({ width, height: 640 });
        expect(await bar.evaluate(el => el.offsetHeight)).toBe(height);
        if (width === 1024) expect((await grid.boundingBox())!.y).toBe(top);
        await expect(button).toBeInViewport({ ratio: 0.99 });
        await expect(close).toBeInViewport({ ratio: 0.99 });
        await expect(bar.locator("[data-pair]")).toHaveText([family, donorName]);
        expect(await bar.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(width);
      }
    });
  });

  test("reopening a replaced file at the same path paints its new outlines", async ({ page }) => {
    const [first] = await generateFamily(root, "Alloy Redraw", "Same");
    // The two Regular faces share a name and width. The ink height
    // of A is 300 units in the first and 700 in the second.
    const second = await generateWeightedFace(root, "Alloy Redraw", "New", 400);
    // Deliberately avoid request routing. Playwright routes disable the
    // browser cache and can hide a stale immutable font after a rebuild.
    const loadInk = async (path: string) => {
      await pointerClick(page, page.locator('[data-role="picker-en"] .kit-hd'));
      const popup = page.locator('[data-picker-popup="en"]');
      const input = popup.locator("input[data-role='font-path']");
      await input.fill(path);
      await input.press("Enter");
      await expect(popup).toBeHidden({ timeout: 15_000 });
      const cell = page.locator('.kit-cell[data-cp="U+0041"]');
      await expect(cell).toHaveAttribute("data-winner", "base");
      await waitForFontsReady(page);
      const glyph = cell.locator(".ch");
      const ascent = await glyph.evaluate(el => {
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.font = "100px " + getComputedStyle(el).fontFamily;
        return ctx.measureText("A").actualBoundingBoxAscent;
      });
      return { ascent, ink: await glyph.screenshot({ animations: "disabled" }) };
    };
    const before = await loadInk(first!);
    await writeFile(first!, await readFile(second));
    const after = await loadInk(first!);
    const fresh = await loadInk(second);
    expect(fresh.ascent).toBeGreaterThan(before.ascent + 20);
    expect(fresh.ink.equals(before.ink)).toBe(false);
    expect(after.ascent).toBe(fresh.ascent);
    expect(after.ink.equals(fresh.ink)).toBe(true);
  });

  test("a slow path lookup cannot replace a later font choice", async ({ page }) => {
    const held = await page.evaluateHandle(() => {
      let release!: () => void;
      const first = new Promise<void>(resolve => { release = resolve; });
      let reads = 0;
      const config = (window as unknown as { __FONTALLOY_CONFIG__: Record<string, unknown> })
        .__FONTALLOY_CONFIG__;
      config.readFontPath = async (path: string) => {
        if (++reads === 1) await first;
        return { isDirectory: false, paths: [path] };
      };
      return release;
    });
    const scans: string[][] = [];
    page.on("request", request => {
      if (request.url() === service.url + "/local-fonts" && request.method() === "POST") {
        scans.push(request.postDataJSON().paths);
      }
    });
    const enter = async (role: string, path: string) => {
      const input = page.locator(`[data-picker-popup="${role}"] input[data-role="font-path"]`);
      await input.fill(path);
      await input.press("Enter");
    };
    const base = page.locator(".topbar [data-pair='base']");
    await page.locator('[data-role="picker-en"] .kit-hd').click();
    await enter("en", service.donorFont);
    await enter("en", service.baseFont);
    await expect(base).toHaveText("AlloyBase");
    await held.evaluate(release => release());
    await held.dispose();
    await page.locator('[data-role="picker-cjk"] .kit-hd').click();
    await enter("cjk", service.donorFont);
    await expect(page.locator('[data-picker-popup="cjk"]')).toBeHidden();
    expect(scans).toEqual([[service.baseFont], [service.donorFont]]);
    await expect(base).toHaveText("AlloyBase");
  });

  test("changing fonts updates the same visible cells without stale winners or labels", async ({ page }) => {
    const animations = await page.evaluateHandle(() => {
      const cells = new Set<EventTarget>();
      document.addEventListener("transitionrun", (e) => {
        if (e.target instanceof Element && e.target.matches(".kit-cell")) cells.add(e.target);
      });
      return cells;
    });
    const cell = page.locator('.kit-grid [data-cp="U+0052"]');
    const original = await cell.elementHandle();
    await upload(page, "en", service.baseFont);
    await expect(cell).toHaveAttribute("data-winner", "base");
    const glyph = cell.locator(".ch");
    await expect(glyph).toHaveText("R");

    await upload(page, "en", service.donorFont);
    await expect(cell).toHaveAttribute("aria-disabled", "true");
    await expect(cell).not.toHaveAttribute("data-winner", /.+/);
    await expect(cell.locator(".cp")).toHaveText("0052");
    const label = await cell.locator(".cp").elementHandle();
    expect(await glyph.evaluate((el) => el.style.fontWeight)).toBe("");

    await upload(page, "en", service.baseFont);
    await expect(cell).toHaveAttribute("data-winner", "base");
    await expect(cell).not.toHaveAttribute("aria-disabled", "true");
    await expect(cell.locator(".cp")).toHaveCount(0);
    expect(await cell.evaluate((el, first) => el === first, original)).toBe(true);
    await upload(page, "en", service.donorFont);
    await expect(cell.locator(".cp")).toHaveText("0052");
    expect(await cell.locator(".cp").evaluate((el, first) => el === first, label)).toBe(true);
    // A pointer can cross a cell. A font change must not animate the whole page.
    expect(await animations.evaluate((cells) => cells.size)).toBeLessThan(10);
    await animations.dispose();
  });

  test("choosing a language before the English font keeps the same precedence", async ({ page }) => {
    await upload(page, "cjk", service.donorFont);
    await pointerClick(page, page.locator('[data-role="lang-chip"][data-preset="zh_tw"]'));
    // Both picks cover U+4E00. A preset must not pin the only loaded face.
    await upload(page, "en", service.donorFont);
    await build(page, "ttf");
    const { builds } = await (await page.request.get(service.url + "/builds")).json();
    const report = await (await page.request.get(
      service.url + "/builds/" + builds.at(-1).id + "/report",
    )).json();
    expect(report.rules).toContainEqual(expect.objectContaining({
      target: "zh_tw", fonts: ["base", "donor-0"],
    }));
    expect(report.provenance).toContainEqual(expect.objectContaining({
      codepoint: 0x4e00, winner: "base", in_output: true,
    }));
  });

  test("a block with two suppliers does not claim a single default side", async ({ page }) => {
    const subset = await generateFonts(root, { donorGlyphs: 5, donorName: "Small Han" });
    await upload(page, "en", subset.donor);
    await upload(page, "cjk", service.donorFont);
    await pointerClick(page, page.locator(".kit-cat-g[data-group='cjk']"));
    await pointerClick(page, page.locator(".kit-cat-s[data-block='cjk-unified']"));
    const grid = page.locator(".charmap-grid");
    await expect(grid.locator('[data-cp="U+4E00"]')).toHaveAttribute("data-winner", "base");
    await expect(grid.locator('[data-cp="U+4E05"]')).toHaveAttribute("data-winner", "donor-0");
    const switches = page.locator(".kit-toolrow .kit-assign button");
    await expect(switches).toHaveCount(4);
    await expect(switches.and(page.locator('[aria-pressed="true"]'))).toHaveCount(0);
    const preferBase = switches.filter({ hasText: /^用英文$/ });
    await pointerClick(page, preferBase);
    await expect(preferBase).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator('[data-role="rule-row"][data-kind="block"]')).toHaveCount(1);
  });

  test("the optical size stays at the exported instance at every display size", async ({ page }) => {
    test.setTimeout(60_000);
    const variable = await generateVfFace(root, "Optical Sample", "Optical");
    await upload(page, "en", variable);
    await upload(page, "cjk", service.donorFont);
    const row = page.locator(".settings-rows [data-setting='weightMode']");
    await pointerClick(page, row.locator(".kit-csel"));
    await pointerClick(page, row.locator(".kit-cso[data-value='base']"));
    await build(page, "ttf");
    const cell = page.locator('.kit-grid [data-cp="U+0052"][data-winner="base"]');
    await pointerClick(page, cell);
    await expect(page.locator("[data-role='char-glyph']")).toHaveText("R");
    const gridSizing = await cell.locator(".ch").evaluate((el) => getComputedStyle(el).fontOpticalSizing);
    const detailSizing = await page.locator("[data-role='char-glyph']")
      .evaluate((el) => getComputedStyle(el).fontOpticalSizing);
    await page.keyboard.press("Escape");
    await pointerClick(page, page.locator(".kit-modebar .kit-mseg button[data-value='scene']"));
    const source = page.locator('.kit-term [data-cp~="U+0052"][data-winner="base"]').first();
    const samples = await source.evaluate(async (glyph, { savedBytes, sourceBytes }) => {
      const decode = (encoded: string) => Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      const face = await new FontFace("StaticOptical", decode(savedBytes)).load();
      // Paired previews can be static instances. Only the original variable
      // font can prove that the display-size axis really changes this glyph.
      const original = await new FontFace("VariableOptical", decode(sourceBytes)).load();
      document.fonts.add(face);
      document.fonts.add(original);
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;visibility:hidden;white-space:nowrap";
      const preview = glyph.cloneNode(true) as HTMLElement;
      preview.textContent = "R";
      const control = preview.cloneNode(true) as HTMLElement;
      control.style.fontFamily = "VariableOptical";
      control.style.fontVariationSettings = '"opsz" 48';
      const output = preview.cloneNode(true) as HTMLElement;
      output.style.fontFamily = "StaticOptical";
      probe.append(preview, control, output);
      glyph.parentElement!.append(probe);
      try {
        await document.fonts.ready;
        return [13, 24, 48].map((size) => {
          probe.style.fontSize = size + "px";
          return {
            size,
            preview: preview.getBoundingClientRect().width,
            output: output.getBoundingClientRect().width,
            control: control.getBoundingClientRect().width,
          };
        });
      } finally {
        probe.remove();
        document.fonts.delete(face);
        document.fonts.delete(original);
      }
    }, {
      savedBytes: (await readFile(saved[0]!)).toString("base64"),
      sourceBytes: (await readFile(variable)).toString("base64"),
    });
    for (const { size, preview, output, control } of samples) {
      expect(control, "display instance").toBeCloseTo(size * 0.8, 1);
      expect(output, "static instance").toBeCloseTo(size * 0.6, 1);
      expect(preview, `preview at ${size}px`).toBeCloseTo(output, 1);
    }
    expect([gridSizing, detailSizing]).toEqual(["none", "none"]);
  });

  test("only paired glyphs use the graft's smoothing and unload releases the preview", async ({ page }) => {
    const donor = await generateKaiDonor(root);
    await upload(page, "cjk", donor);
    const locate = page.locator(".kit-modebar [data-role='goto']");
    await locate.fill("中");
    await locate.press("Enter");
    const cell = page.locator('.charmap-grid [data-cp="U+4E2D"][data-winner="donor-0"]');
    const ink = cell.locator(".ch");
    await expect(ink).toHaveCSS("font-family", /AlloyKai/);
    const original = await ink.evaluate(el => getComputedStyle(el).fontFamily);
    const previews: string[] = [];
    page.on("response", res => {
      if (res.ok() && new URL(res.url()).searchParams.has("graft")) previews.push(res.url());
    });
    await upload(page, "en", service.baseFont);
    await locate.fill("中");
    await locate.press("Enter");
    await expect.poll(() => previews.length).toBe(1);
    await waitForFontsReady(page);
    const alias = await ink.evaluate(el => getComputedStyle(el).fontFamily.split(",")[0]!);
    expect(alias).not.toBe(original.split(",")[0]);
    const loaded = () => page.evaluate(name => [...document.fonts].filter(
      face => face.family === name && face.status === "loaded",
    ).length, alias);
    await expect.poll(loaded).toBe(1);
    await pointerClick(page, cell);
    const detail = page.locator('[data-role="char-glyph"] span');
    await expect(detail).toHaveText("中");
    expect(await detail.evaluate(el => getComputedStyle(el).fontFamily.split(",")[0])).toBe(alias);
    await page.keyboard.press("Escape");
    await upload(page, "cjk", service.donorFont);
    await expect.poll(loaded).toBe(0);
    await expect(ink).not.toHaveCSS("font-family", /AlloyKai/);
  });

  test("a fresh WebKit wrapper for a loaded face preserves its paired preview", async ({ page }) => {
    const donor = await generateKaiDonor(root);
    await upload(page, "cjk", donor);
    // WebKitGTK can recreate a JS wrapper while the native face remains
    // loaded. Model that identity change just for the donor. The font
    // set, real requests and actual glyph rendering stay untouched.
    await page.evaluate(() => {
      const fonts = document.fonts;
      const entries = fonts[Symbol.iterator].bind(fonts);
      Object.defineProperty(fonts, Symbol.iterator, {
        configurable: true,
        *value() {
          for (const face of entries()) {
            yield face.family.includes("AlloyKai")
              ? new Proxy(face, { get: (f, k) => Reflect.get(f, k, f) })
              : face;
          }
        },
      });
    });
    try {
      await upload(page, "en", service.baseFont);
      await pointerClick(page, page.locator(".kit-modebar button[data-value='scene']"));
      const han = page.locator('.kit-term [data-cp~="U+4E2D"][data-winner="donor-0"]').first();
      await expect(han).toHaveCSS("font-family", /AlloyKai Preview /);
      await expect.poll(() => han.evaluate(el => {
        const alias = getComputedStyle(el).fontFamily.split(",")[0];
        return [...document.fonts].some(f => f.family === alias && f.status === "loaded");
      })).toBe(true);
    } finally {
      await page.evaluate(() => Reflect.deleteProperty(document.fonts, Symbol.iterator));
    }
  });

  test("CFF pages and edited scene text keep the latest converted glyphs", async ({ page }) => {
    test.setTimeout(60_000);
    const { base, donor } = await generateFonts(root, { cffDonor: true, donorGlyphs: 3200 });
    await upload(page, "en", base);
    await upload(page, "cjk", donor);
    const goto = page.locator(".kit-modebar [data-role='goto']");
    const jump = async (code: string) => {
      await goto.fill("U+" + code);
      await goto.press("Enter");
      await expect(page.locator(`.charmap-grid [data-cp="U+${code}"]`))
        .toHaveAttribute("data-winner", "donor-0");
    };
    const requests: string[][] = [];
    const contexts: (string | null)[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/local-fonts\/face\?/, async route => {
      const params = new URL(route.request().url()).searchParams;
      const chars = params.get("chars");
      if (chars) {
        contexts.push(params.get("context"));
        requests.push(chars.split("."));
        if (requests.length === 1) await hold;
      }
      await route.continue();
    });
    try {
      await jump("4E2D");
      await expect.poll(() => requests.length).toBe(1);
      await jump("5301");
      await jump("5900");
    } finally {
      release();
    }
    const loadedFor = (hex: string) => page.evaluate(code =>
      [...document.fonts].some(face => face.status === "loaded" &&
        face.unicodeRange.split(/,\s*/).includes("U+" + code)),
      hex);
    await expect.poll(() => loadedFor("5900"), { timeout: 12_000 }).toBe(true);
    expect(await loadedFor("4E2D")).toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toContain("5301");
    expect(contexts).toEqual(["autohint", "autohint"]);
    // A glyph retained for automatic hinting is outside this page. Its
    // presence in the binary must not widen the CSS character range.
    expect(requests[1]).not.toContain("4EBA");
    expect(await loadedFor("4EBA")).toBe(false);
    await pointerClick(page, page.locator(".kit-modebar button[data-value='scene']"));
    const text = page.locator("[data-role='preview-text']");
    await text.fill("A" + String.fromCodePoint(0x5302));
    await text.fill("A" + String.fromCodePoint(0x5303));
    await expect.poll(() => loadedFor("5303"), { timeout: 12_000 }).toBe(true);
    // Updating the document must not evict 中 from the terminal card.
    expect(await loadedFor("4E2D")).toBe(true);
    expect(requests.every(chars => chars.length <= 1024)).toBe(true);
    await pointerClick(page, page.locator(".kit-modebar button[data-value='charmap']"));
    await expect.poll(() => loadedFor("5900")).toBe(true);
  });

  test("small Han glyphs keep the same pixels with a hinted Latin base", async ({ page }) => {
    const { base } = await generateFonts(root, { hintedBase: true });
    const donor = await generateKaiDonor(root);
    await upload(page, "en", base);
    await upload(page, "cjk", donor);

    const raster = async (family: string) => {
      const locate = page.locator(".kit-modebar [data-role='goto']");
      await locate.fill("中");
      await locate.press("Enter");
      const glyph = page.locator('.charmap-grid [data-cp="U+4E2D"][data-winner="donor-0"] .ch');
      await expect(glyph).toHaveCSS("font-family", new RegExp(family));
      await waitForFontsReady(page);
      // Hold the baseline fixed. A pixel difference can be invisible to
      // the bounding box, ink-area and centroid checks below.
      return glyph.evaluate(async el => {
        const face = getComputedStyle(el).fontFamily.split(",")[0]!;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        const images: Record<string, string> = {};
        for (const size of [12, 13.5, 14, 16, 17.6, 18, 22, 44]) {
          ctx.font = size + "px " + face;
          if (!(await document.fonts.load(ctx.font, "中")).length) throw Error("Missing test face");
          ctx.clearRect(0, 0, 64, 64);
          ctx.fillText("中", 5, 48);
          if (!ctx.getImageData(0, 0, 64, 64).data.some(Boolean)) throw Error("Empty glyph");
          images[size] = canvas.toDataURL();
        }
        return images;
      });
    };

    const paired = await raster("AlloyKai.*Preview");
    await build(page, "ttf");
    await page.reload();
    await upload(page, "cjk", saved[0]!);
    const reopened = await raster("ChHsich");
    expect(Object.keys(paired).filter(px => paired[px] !== reopened[px])).toEqual([]);
  });

  for (const mode of ["grid", "auto"]) {
    test(`${mode} keeps grid and popup ink in place when the saved TTF opens alone`, async ({ page }) => {
      test.setTimeout(60_000);
      const donor = await generateKaiDonor(root);
      await upload(page, "en", service.baseFont);
      await upload(page, "cjk", donor);
      const row = page.locator(".settings-rows [data-setting='baseline']");
      await pointerClick(page, row.locator(".kit-csel"));
      await pointerClick(page, row.locator(`.kit-cso[data-value='${mode}']`));

      // Read actual painted ink. Checking the size of the enclosing box
      // misses a shifted baseline or an incorrect advance inside the box.
      const capture = async () => {
        const locate = page.locator(".kit-modebar [data-role='goto']");
        await locate.fill("中");
        await locate.press("Enter");
        const cell = page.locator('.charmap-grid [data-cp="U+4E2D"][data-winner="donor-0"]');
        await pointerClick(page, cell);
        const popup = page.locator("[data-role='char-glyph']");
        await expect(popup).toHaveText("中");
        await page.mouse.move(0, 0);
        await waitForFontsReady(page);
        // The output scale must already be in the contours. Changing CSS
        // font size rounds to a different ppem even at an identical advance.
        for (const glyph of [cell.locator(".ch"), popup.locator(".ch")]) {
          expect(await glyph.evaluate(el => getComputedStyle(el).fontSize ===
            getComputedStyle(el.parentElement!).fontSize)).toBe(true);
        }
        const ink = async (target: typeof cell) => {
          const png = await target.screenshot({ animations: "disabled" });
          return page.evaluate(async (encoded) => {
            const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
            const { width: w, height: h } = image;
            const ctx = new OffscreenCanvas(w, h).getContext("2d")!;
            ctx.drawImage(image, 0, 0);
            image.close();
            const pixels = ctx.getImageData(0, 0, w, h).data;
            let mass = 0, left = 0, top = 0;
            // Ignore the selection border and the cell's rounded corners.
            for (let y = 6; y < h - 6; y++) for (let x = 6; x < w - 6; x++) {
              const darkness = 1 - pixels[4 * (y * w + x) + 1]! / 255;
              if (darkness < 0.15) continue;
              mass += darkness;
              left += darkness * (x - w / 2);
              top += darkness * (y - h / 2);
            }
            return { x: left / mass, y: top / mass, mass };
          }, png.toString("base64"));
        };
        const samples = { cell: await ink(cell), popup: await ink(popup) };
        await page.keyboard.press("Escape");
        return samples;
      };

      const goto = page.locator(".kit-modebar [data-role='goto']");
      await goto.fill("中");
      await goto.press("Enter");
      await expect.poll(() => page.evaluate(() =>
        [...document.fonts].some(face => face.status === "loaded" &&
          face.unicodeRange.split(/,\s*/).includes("U+4E2D")),
      ), { timeout: 12_000 }).toBe(true);
      const preview = await capture();
      await build(page, "ttf");
      await page.reload();
      await upload(page, "cjk", saved[0]!);
      const reopened = await capture();
      for (const view of ["cell", "popup"] as const) {
        const a = preview[view], b = reopened[view];
        expect(a.mass, view).toBeGreaterThan(20);
        expect(Math.abs(a.x - b.x), view + " horizontal shift").toBeLessThan(1);
        expect(Math.abs(a.y - b.y), view + " vertical shift").toBeLessThan(1);
        expect(Math.abs(a.mass / b.mass - 1), view + " ink area").toBeLessThan(0.05);
      }
    });
  }

  test("a visible build panel leaves character details readable and clickable", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Both inputs must cover the clicked glyph so the other side is actionable.
    const other = await mkdtemp(resolve(root, "second-"));
    const a = await generateFonts(root, { donorGlyphs: 480, donorName: "First Han" });
    const b = await generateFonts(other, { donorGlyphs: 480, donorName: "Second Han" });
    await upload(page, "en", a.donor);
    await upload(page, "cjk", b.donor);
    await pointerClick(page, page.locator(".kit-cat-g[data-group='cjk']"));
    await pointerClick(page, page.locator(".kit-cat-s[data-block='cjk-unified']"));
    await build(page, "ttf");
    const panel = page.locator(".build-panel");
    await expect(panel).toBeVisible();
    // The default placement below this cell would cover the task panel.
    // Pick by geometry so a different number of columns also exercises it.
    const cells = page.locator('.charmap-grid [data-winner="base"]');
    for (const expanded of [false, true]) {
      if (expanded) {
        await pointerClick(page, panel.locator(".report-details > summary"));
        await expect(panel).toHaveClass(/is-report-open/);
      }
      const cp = await cells.evaluateAll((els, expanded) => {
        const task = document.querySelector(".build-panel")!.getBoundingClientRect();
        return els.find(el => {
          const r = el.getBoundingClientRect();
          if (!el.contains(document.elementFromPoint(r.x + 15, r.y + 15))) return false;
          return expanded
            ? r.right < task.left && r.right > task.left - 100 && r.top > task.top + 40
            : r.left > task.left && r.bottom < task.top && r.bottom > task.top - 130
              && r.bottom < innerHeight - 255;
        })?.getAttribute("data-cp");
      }, expanded);
      expect(cp).toBeTruthy();
      const cell = page.locator(`.charmap-grid [data-cp="${cp}"]`);
      await pointerClick(page, cell);
      const popup = page.locator("[data-char-popup]");
      await expect(popup.locator('[data-role="char-code"]')).toHaveText(cp!);
      await expect.poll(() => popup.evaluate(el => {
        const box = el.getBoundingClientRect();
        const task = document.querySelector(".build-panel")!.getBoundingClientRect();
        return box.bottom <= task.top || box.right <= task.left;
      })).toBe(true);
      await pointerClick(page, popup.locator('[data-role="char-donor"]'));
      await expect(popup).toBeHidden();
      await expect(cell).toHaveAttribute("data-winner", "donor-0");
      await expect(panel).toBeVisible();
    }
  });

  test("a failed paired preview warns until the output can be rendered again", async ({ page }) => {
    const donor = await generateKaiDonor(root);
    await upload(page, "en", service.baseFont);
    await upload(page, "cjk", donor);
    const row = page.locator(".settings-rows [data-setting='baseline']");
    const goto = page.locator(".kit-modebar [data-role='goto']");
    await goto.fill("中");
    await goto.press("Enter");
    const ink = page.locator('.kit-cell[data-cp="U+4E2D"] .ch');
    await page.route(url => url.searchParams.has("scale"), route => route.abort("connectionrefused"));
    await pointerClick(page, row.locator(".kit-csel"));
    await pointerClick(page, row.locator(".kit-cso[data-value='grid']"));
    const warning = page.locator(".statsbar").getByText(/预览.*可能与成品不同/);
    await expect(warning).toBeVisible({ timeout: 12_000 });
    await expect(ink).toHaveCSS("font-family", /AlloyKai/);
    await expect(ink).not.toHaveCSS("font-family", /Preview/);
    expect(await ink.evaluate(el => getComputedStyle(el).fontSize !==
      getComputedStyle(el.parentElement!).fontSize)).toBe(true);
    await pointerClick(page, row.locator(".kit-csel"));
    await pointerClick(page, row.locator(".kit-cso[data-value='plain']"));
    await expect(warning).toBeHidden();
    await expect(ink).toHaveCSS("font-family", /Preview/);
  });

  test("a long adjusted paragraph wraps at the same glyph when the TTF opens alone", async ({ page }) => {
    test.setTimeout(60_000);
    await upload(page, "en", service.baseFont);
    await upload(page, "cjk", service.donorFont);
    const row = page.locator(".settings-rows [data-setting='baseline']");
    await pointerClick(page, row.locator(".kit-csel"));
    await pointerClick(page, row.locator(".kit-cso[data-value='auto']"));

    await checkWrapping(page, ["中".repeat(60), "R".repeat(120), "R中".repeat(40), "中R".repeat(40)]);
  });

  test("a changed letter and a borrowed weight keep the saved line breaks", async ({ page }) => {
    test.setTimeout(60_000);
    const bold = await generateWeightedFace(root, "Only Bold", "OnlyBold", 700, "Bold");
    const { donor } = await generateFonts(root, { donorGlyphs: 120, donorAscii: 26 });
    await upload(page, "en", bold);
    await upload(page, "cjk", donor);
    const select = async (key: string, value: string) => {
      const row = page.locator(`.settings-rows [data-setting='${key}']`);
      await pointerClick(page, row.locator(".kit-csel"));
      await pointerClick(page, row.locator(`.kit-cso[data-value='${value}']`));
    };
    await select("weightMode", "base");
    // The first automatic alignment measures both files in workers.
    // An earlier plain response can also paint A with the base font.
    const [measured] = await Promise.all([
      page.waitForResponse(response => {
        if (!response.url().endsWith("/precedence-resolve") || response.request().method() !== "POST") return false;
        const { preview } = response.request().postDataJSON();
        return preview?.weight_mode === "base" && preview.normalization?.mode === "auto";
      }, { timeout: 12_000 }),
      select("baseline", "auto"),
    ]);
    expect(measured.status()).toBe(200);
    expect((await measured.json()).preview).toMatchObject({
      weight: 700,
      faces: { base: { weight: 700 }, "donor-0": { weight: 400 } },
    });
    // Both fonts contain A and R. Change only A. The 700 slot borrows
    // the donor's real 400 contours for A and for the missing Han glyph.
    const a = page.locator('.charmap-grid [data-cp="U+0041"]');
    await expect(a).toHaveAttribute("data-winner", "base");
    await pointerClick(page, a);
    await pointerClick(page, page.locator("[data-char-popup] [data-role=char-donor]"));
    await expect(a).toHaveAttribute("data-winner", "donor-0");
    await expect(page.locator('.charmap-grid [data-cp="U+0052"]')).toHaveAttribute("data-winner", "base");
    await checkWrapping(page, [
      "AR".repeat(60), "RA".repeat(60), "A中".repeat(40), "R中".repeat(40), "中R".repeat(40),
    ]);
  });

  async function checkWrapping(page: Page, lines: string[]) {
    const paragraph = async (winner: string) => {
      await pointerClick(page, page.locator(".kit-modebar button[data-value='scene']"));
      const line = page.locator(".kit-doc p").first();
      const text = page.locator('[data-role="preview-text"]');
      await text.fill("中".repeat(60));
      await expect(line.locator('[data-cp~="U+4E2D"][data-winner="donor-0"]').first())
        .toBeVisible({ timeout: 12_000 });
      // At 13.5 px, 60 wide or 120 narrow advances occupy exactly 972 px.
      const width = await line.evaluate(el => el.getBoundingClientRect().width);
      await page.setViewportSize({ width: page.viewportSize()!.width + 972 - Math.round(width), height: 800 });
      const samples = [];
      for (const sample of lines) {
        await text.fill(sample);
        const run = line.locator("span[data-winner]");
        await expect(run).toHaveText([sample]);
        const sources = [...sample].map(ch => ch === "R" ? winner : "donor-0");
        await expect(run).toHaveAttribute("data-winner",
          new Set(sources).size === 1 ? sources[0]! : sources.join(" "));

        await waitForFontsReady(page);
        samples.push(await line.evaluate(el => {
          const box = el.getBoundingClientRect();
          const run = el.querySelector("span")!;
          const node = run.firstChild!;
          const rect = (i: number) => {
            const range = document.createRange();
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            return range.getBoundingClientRect();
          };
          const first = rect(0);
          const last = rect(node.textContent!.length - 1);
          return { width: box.width, height: box.height, advance: first.width,
            end: last.right - first.x, lastY: last.y - first.y };
        }));
      }
      return samples;
    };
    const paired = await paragraph("base");
    await build(page, "ttf");
    await page.reload();
    await upload(page, "cjk", saved[0]!);
    const reopened = await paragraph("donor-0");
    expect(paired).toEqual(reopened);

    // A shared rounding error in the two previews can pass that equality.
    // Lay the actual saved bytes out as plain text without any app spans.
    const plain = await page.evaluate(async ({ encoded, lines }) => {
      const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      const face = await new FontFace("StandaloneLine", bytes).load();
      document.fonts.add(face);
      const el = document.createElement("p");
      el.style.cssText = "position:fixed;visibility:hidden;width:972px;font:13.5px/1.7 StandaloneLine;" +
        "text-rendering:geometricPrecision;overflow-wrap:anywhere";
      document.body.append(el);
      try {
        return lines.map(sample => {
          el.textContent = sample;
          const range = document.createRange();
          range.selectNodeContents(el);
          return [...range.getClientRects()].map(r => r.width);
        });
      } finally {
        el.remove();
        document.fonts.delete(face);
      }
    }, { encoded: (await readFile(saved[0]!)).toString("base64"), lines });
    expect(plain).toEqual(lines.map(() => [972]));
    for (const [i, row] of paired.entries()) {
      expect(row.width).toBe(972);
      expect(row.advance).toBeCloseTo(lines[i]!.startsWith("中") ? 16.2 : 8.1, 1);
      expect(row.lastY).toBe(0);
      expect(row.end).toBeCloseTo(plain[i]![0]!, 1);
    }
  }

  test("the live terminal agrees with the advances of the saved font", async ({ page }) => {
    test.setTimeout(90_000);
    await upload(page, "en", service.baseFont);
    await upload(page, "cjk", service.donorFont);
    await pointerClick(page, page.locator(".kit-modebar .kit-mseg button[data-value='scene']"));
    const terminal = page.locator(".kit-sc[data-scene='terminal']");
    const han = terminal.locator('span[data-cp~="U+4E2D"][data-winner="donor-0"]').first();
    // Sample one render. Changing normalization can temporarily remove both
    // winners while the worker measures the newly selected grid.
    const widths = () => terminal.evaluate(async (root) => {
      await document.fonts.ready;
      const a = root.querySelector('span[data-cp~="U+0052"][data-winner="base"]');
      const b = root.querySelector('span[data-cp~="U+4E2D"][data-winner="donor-0"]');
      if (!a || !b) return NaN;
      // A fallback can have the same advance as the fixture. Require the
      // primary family of each visible run to have actually loaded.
      for (const glyph of [a, b]) {
        const { fontFamily, fontWeight, fontStyle, fontSize } = getComputedStyle(glyph);
        const primary = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily.split(",")[0]}`;
        const text = glyph.textContent!;
        if (!document.fonts.check(primary, text)) return NaN;
        const matched = await document.fonts.load(primary, text);
        if (!matched.some(face => face.weight === fontWeight && face.style === fontStyle)) return NaN;
      }
      const width = (run: Element, ch: string) => {
        const offset = run.textContent!.indexOf(ch);
        const range = document.createRange();
        range.setStart(run.firstChild!, offset);
        range.setEnd(run.firstChild!, offset + 1);
        return range.getBoundingClientRect().width;
      };
      return width(b, "中") / width(a, "R");
    });
    const choose = async (key: string, option: string) => {
      const row = page.locator(`.settings-rows [data-setting='${key}']`);
      await pointerClick(page, row.locator(".kit-csel"));
      await pointerClick(page, row.locator(`.kit-cso[data-value='${option}']`));
    };
    await expect(han).toBeVisible({ timeout: 12_000 });
    const widthNote = page.getByText("直接组合时保留原宽", { exact: true });
    await expect(widthNote).toBeVisible();
    await expect.poll(widths, { timeout: 12_000 }).toBeCloseTo(1, 2);
    const subsets: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname === "/local-fonts/face" && url.searchParams.has("chars")) {
        subsets.push(url.searchParams.get("chars")!);
      }
    });
    await choose("baseline", "grid");
    await expect(widthNote).toBeHidden();
    await expect.poll(widths, { timeout: 12_000 }).toBeCloseTo(2, 2);
    // The terminal, code and document cards share this donor and scale.
    // They fit in one subset. A separate worker per card delays the last
    // preview while the earlier requests run in the service queue.
    expect(subsets).toHaveLength(1);
    expect(subsets[0]!.split(".")).toContain("4E2D");
    await choose("cjkWidth", "1.5");
    await expect.poll(widths, { timeout: 12_000 }).toBeCloseTo(1.5, 2);
    await build(page, "ttf");
    const comparisons = await terminal.evaluate(async (root, encoded) => {
      const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
      const face = await new FontFace("SavedGrid", bytes).load();
      document.fonts.add(face);
      // Compare real layout at body sizes. A 100px canvas hides the integer
      // advance rounding that matters at 13px on Linux.
      const probe = document.createElement("div");
      probe.style.cssText = "position:fixed;top:0;left:0;visibility:hidden";
      root.querySelector(".kit-term")!.append(probe);
      try {
        return [13, 13.5, 16, 23, 48].flatMap((size) =>
          ["U+0052", "U+4E2D"].map((cp) => {
            const sample = root.querySelector(`span[data-cp~="${cp}"][data-winner]`)!;
            const preview = sample.cloneNode(true) as HTMLElement;
            const output = document.createElement("span");
            output.dataset.cp = cp;
            preview.textContent = output.textContent = String.fromCodePoint(parseInt(cp.slice(2), 16));
            output.style.fontFamily = "SavedGrid";
            probe.style.fontSize = `${size}px`;
            probe.replaceChildren(preview, output);
            return {
              cp, size, preview: preview.getBoundingClientRect().width,
              output: output.getBoundingClientRect().width,
            };
          }),
        );
      } finally {
        probe.remove();
      }
    }, (await readFile(saved[0]!)).toString("base64"));
    for (const { cp, size, preview, output } of comparisons) {
      expect(output, `${cp} at ${size}px`).toBeCloseTo(size * (cp === "U+0052" ? 0.6 : 0.9), 1);
      expect(preview, `${cp} at ${size}px`).toBeCloseTo(output, 1);
    }
    await choose("baseline", "plain");
    await expect(widthNote).toBeVisible();
    await expect.poll(widths, { timeout: 12_000 }).toBeCloseTo(1, 2);
    await expect(page.locator(".statsbar")).not.toContainText("可能与成品不同");
  });

  test("a donor-only weight triggers collection output in auto mode", async ({ page }) => {
    const bold = await generateWeightedFace(root, "Only Bold", "OnlyBold", 700, "Bold");
    await upload(page, "en", service.baseFont);
    await upload(page, "cjk", bold);
    const faces = await build(page, "ttc");
    expect(faces.map((f) => f.weight).sort()).toEqual([400, 700]);
    await pointerClick(page, page.locator("[data-build-saveas]").first());
    await expect(page.locator("body")).toHaveAttribute("data-export-name", "ChHsich.ttc");
  });

  test("donor mode retains a weight that only exists on the Chinese side", async ({ page }) => {
    const bold = await generateWeightedFace(root, "Only Bold", "OnlyBold", 700, "Bold");
    await upload(page, "en", service.baseFont);
    await upload(page, "cjk", bold);
    const row = page.locator(".settings-rows [data-setting='weightMode']");
    await pointerClick(page, row.locator(".kit-csel"));
    await pointerClick(page, row.locator(".kit-cso[data-value='donor']"));
    const cell = page.locator(".kit-cell[data-cp='U+0041']");
    await expect(cell).toHaveAttribute("data-winner", "base");
    await pointerClick(page, cell);
    const detail = page.locator("[data-char-popup]");
    await expect(detail.locator("[data-role='char-face']")).toHaveText(
      "预览字重 700 常规，借用 400 常规字形",
    );
    // The base has no 700 outline. The 700 output keeps its 400 ink.
    await expect(detail.locator("[data-role='char-glyph'] .ch")).toHaveCSS("font-weight", "400");
    await page.keyboard.press("Escape");
    const faces = await build(page, "ttf");
    expect(faces.map((face) => face.weight)).toEqual([700]);
  });

  test("locating a cell keeps the entire glyph clear of the import messages", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 600 });
    test.setTimeout(60_000);
    // Keep the six-second countdown independent of server / CI speed.
    const now = new Date("2026-01-01T12:00:00Z");
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 1_000));
    await upload(page, "en", service.baseFont, true);
    await upload(page, "cjk", service.donorFont, true);
    const cards = page.locator(".kit-msgs [data-role='message']");
    const locate = page.locator(".kit-modebar [data-role='goto']");
    const checkCell = async (ch: string, code: string, count: number) => {
      await locate.fill(ch);
      await locate.press("Enter");
      await page.clock.runFor(64);
      const cell = page.locator(`.kit-cell.cur[data-cp='${code}']`);
      await expect(cell).toBeInViewport({ ratio: 1 });
      await expect(cards).toHaveCount(count);
      // A center hit can slip through an 8px gap between two cards.
      // The edges of the glyph still need to be visible.
      await expect.poll(() => cell.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const stack = document.querySelector(".kit-msgs")!.getBoundingClientRect();
        return box.bottom <= stack.top || box.left >= stack.right || box.right <= stack.left;
      }), { timeout: 1_500 }).toBe(true);
      await pointerClick(page, cell);
      await expect(page.locator("[data-role='char-code']")).toHaveText(code);
      await expect(cards).toHaveCount(count);
      await page.keyboard.press("Escape");
    };
    // A lands near the middle. The tilde is on the very last row.
    await checkCell("A", "U+0041", 2);
    await checkCell("~", "U+007E", 2);
    await upload(page, "en", service.donorFont, true);
    await upload(page, "cjk", service.baseFont, true);
    await checkCell("A", "U+0041", 4);
    await checkCell("I", "U+0049", 4);
    await page.clock.fastForward(6_500);
    await page.clock.runFor(320);
    await expect(cards).toHaveCount(0);
  });

  test("an upright donor keeps its shape inside an italic output", async ({ page }) => {
    test.setTimeout(60_000);
    const [, , italic] = await generateFamily(root);
    await upload(page, "en", italic!);
    await upload(page, "cjk", service.donorFont);

    const inspect = async (reopened: boolean) => {
      const locate = page.locator(".kit-modebar [data-role='goto']");
      await locate.fill("中");
      await locate.press("Enter");
      const cell = page.locator(".kit-cell[data-cp='U+4E2D'][data-winner='donor-0']");
      await pointerClick(page, cell);
      const detail = page.locator("[data-role='char-glyph']");
      await expect(detail).toHaveText("中");
      await expect(page.locator("[data-role='char-face']")).toHaveText(
        reopened ? "预览字重 400 斜体" : "预览字重 400 斜体，借用 400 常规字形",
      );
      await waitForFontsReady(page);
      for (const glyph of [cell.locator(".ch"), detail.locator(".ch")]) {
        await expect(glyph).toHaveCSS("font-style", reopened ? "italic" : "normal");
        await expect(glyph).toHaveCSS("font-synthesis", "none");
      }
      const ink = await detail.screenshot({ animations: "disabled" });
      await page.keyboard.press("Escape");
      return ink;
    };

    const preview = await inspect(false);
    const faces = await build(page, "ttf");
    expect(faces).toMatchObject([{ weight: 400, italic: true, coverage: { cjk: true } }]);
    await page.reload();
    await upload(page, "cjk", saved[0]!);
    expect((await inspect(true)).equals(preview)).toBe(true);
  });

  test("different files with the same family name stay independent across slots", async ({ page }) => {
    const [regular, bold] = await generateFamily(root, "Pair Fixture", "PairFixture");
    await upload(page, "en", regular!);
    await upload(page, "cjk", bold!);
    const selected = await page.locator(".kit-hd .kit-hdc b").evaluateAll((labels) =>
      labels.map((el) => (el as HTMLElement).style.fontFamily),
    );
    expect(selected).toHaveLength(2);
    expect(selected[0]).not.toEqual(selected[1]);
    const faces = await build(page, "ttc");
    expect(faces.map((f) => f.weight).sort()).toEqual([400, 700]);
  });

  test("a font with punctuation in its family name actually loads and renders", async ({ page }) => {
    const [regular] = await generateFamily(root, "Pair (Extra) 2.0", "Special");
    await upload(page, "en", regular!);
    const name = page.locator("[data-role='picker-en'] .kit-hd .kit-hdc b");
    await expect(name).toHaveText("Pair (Extra) 2.0");
    const status = await name.evaluate((el) => {
      const family = getComputedStyle(el).fontFamily.split(",")[0]!.replace(/^"|"$/g, "");
      return [...document.fonts].find((f) => f.family.replace(/^"|"$/g, "") === family)?.status;
    });
    expect(status).toBe("loaded");
  });

  test("document headings wait for weight resolution without blocking navigation", async ({ page }) => {
    const scene = page.locator(".kit-modebar button[data-value='scene']");
    const card = page.locator(".kit-sc[data-scene='document']");
    const zoom = page.locator(".kit-zf");
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/precedence-resolve", async route => {
      await hold;
      await route.continue();
    });
    try {
      await upload(page, "en", service.baseFont);
      await pointerClick(page, scene);
      await pointerClick(page, card.locator(".kit-zb"));
      await expect(zoom.locator("h2 span").first()).toHaveCSS("visibility", "hidden");
      await expect(zoom.locator("[data-font-loading]")).toBeVisible();
      await pointerClick(page, zoom.getByRole("button", { name: "上一项" }));
      await expect(zoom.locator(".kit-code")).toBeVisible();
      await expect(zoom.locator("[data-font-loading]")).toHaveCount(0);
    } finally {
      release();
    }
    await expect(card.locator("h2 [data-winner=base]").first()).toBeVisible();
    await expect(card.locator("[data-font-loading]")).toHaveCount(0);
    await pointerClick(page, zoom.getByRole("button", { name: "下一项" }));
    await expect(zoom.locator("h2 [data-winner=base]").first()).toHaveCSS("font-weight", "400");
  });

  test("fullscreen discloses a failed resolution until a real retry lands", async ({ page }) => {
    const scene = page.locator(".kit-modebar button[data-value='scene']");
    const zoom = page.locator(".kit-zf");
    const warning = zoom.getByText(/预览解析失败/);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let attempts = 0;
    await page.route("**/precedence-resolve", async route => {
      if (++attempts === 1) {
        await route.fulfill({ status: 400, json: { error: "Cold scan" } });
        return;
      }
      await hold;
      await route.continue();
    });
    try {
      await upload(page, "cjk", service.baseFont);
      await expect(page.locator(".statsbar [role=alert]")).toContainText("Cold scan");
      await pointerClick(page, scene);
      await pointerClick(page, page.locator(".kit-sc[data-scene='document'] .kit-zb"));
      await expect(warning).toBeVisible();
      await expect(zoom.locator("[data-font-loading]")).toHaveCount(0);
      await pointerClick(page, zoom.getByRole("button", { name: "上一项" }));
      await expect(zoom.locator(".kit-code")).toBeVisible();
      await expect(warning).toBeVisible();
    } finally {
      release();
    }
    await expect(zoom.locator("[data-winner=donor-0]").first()).toBeVisible({ timeout: 10_000 });
    await expect(warning).toHaveCount(0);
    await expect(page.locator(".statsbar [role=alert]")).toBeHidden();
    expect(attempts).toBe(2);
  });

  test("a slow TTC weight never shows a fallback title in the card or fullscreen", async ({ page }) => {
    // The picker needs 400 and 600. Only the built-in document requests
    // Bold (index 12 in the 16-face collection). Hold the real response.
    const mode = page.locator(".kit-modebar");
    const scene = mode.locator("button[data-value='scene']");
    const input = mode.locator("[data-role='preview-text']");
    await pointerClick(page, scene);
    await input.fill("AAA");
    await pointerClick(page, mode.locator("button[data-value='charmap']"));
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let requests = 0;
    await page.route(/\/local-fonts\/face\?/, async route => {
      if (new URL(route.request().url()).searchParams.get("index") === "12") {
        requests++;
        await hold;
      }
      await route.continue();
    });
    const card = page.locator(".kit-sc[data-scene='document']");
    const zoom = page.locator(".kit-zf");
    const face = () => page.evaluate(() => [...document.fonts].find(f =>
      f.family.includes("Alloy Wide") && f.weight === "700" && f.style === "normal")?.status);
    const letter = "h2 [data-cp~='U+0046']";
    try {
      // The comma belongs to the family, not to a fallback list.
      await upload(page, "en", await generateBigTtc(root, "Alloy Wide, UI"));
      await pointerClick(page, scene);
      await expect(card.locator("p [data-winner=base]")).toHaveText("AAA");
      expect(await face()).toBe("unloaded");
      await input.clear();
      await expect.poll(() => requests).toBe(1);
      await pointerClick(page, card.locator(".kit-zb"));
      await expect(zoom.locator(letter)).toHaveCSS("font-weight", "700");
      expect(await face()).toBe("loading");
      for (const view of [card, zoom]) {
        await expect(view.locator(letter)).toHaveCSS("visibility", "hidden");
        await expect(view.locator("p").first()).toBeVisible();
        await expect(view.locator("[data-font-loading]")).toBeVisible();
      }
      await pointerClick(page, zoom.getByRole("button", { name: "上一项" }));
      await expect(zoom.locator("[data-font-loading]")).toHaveCount(0);
      await pointerClick(page, zoom.getByRole("button", { name: "下一项" }));
      await expect(zoom.locator(letter)).toHaveCSS("visibility", "hidden");
    } finally {
      release();
    }
    await expect.poll(face).toBe("loaded");
    for (const view of [card, zoom]) {
      await expect(view.locator(letter)).toBeVisible();
      await expect(view.locator("[data-font-loading]")).toHaveCount(0);
    }
    expect(requests).toBe(1);
  });

  for (const transient of [true, false]) {
    test(`a ${transient ? "temporary" : "persistent"} bold face failure cannot silently replace the title`, async ({ page }) => {
      const [regular, bold] = await generateFamily(root, "Missing Bold", "MissingBold");
      let attempts = 0;
      await page.route(/\/local-fonts\/face\?/, async route => {
        const path = new URL(route.request().url()).searchParams.get("path");
        if (path?.endsWith("MissingBold-Bold.ttf") && (++attempts === 1 || !transient)) {
          await route.abort("connectionrefused");
        } else await route.continue();
      });
      await upload(page, "en", [regular!, bold!]);
      await pointerClick(page, page.locator(".kit-modebar button[data-value='scene']"));
      const title = page.locator(".kit-doc h2 [data-cp~='U+0046']").first();
      await expect(title).toHaveAttribute("data-winner", "base");
      await expect(title).toHaveCSS("font-weight", "700");
      // CSS can still say 700 when the browser draws a fallback.
      const faces = () => page.evaluate(() => [...document.fonts]
        .filter(face => face.family.includes("Missing Bold"))
        .map(face => face.weight + "/" + face.status).sort());
      const warning = page.locator(".statsbar [role=alert]");
      if (!transient) {
        await expect(warning).toBeVisible();
        await expect(warning).toContainText("700");
        expect(await faces()).toEqual(["400/loaded", "700/error"]);
        const card = page.locator(".kit-sc[data-scene='document']");
        await pointerClick(page, card.locator(".kit-zb"));
        const zoom = page.locator(".kit-zf");
        await expect(zoom.getByText(/字重加载失败/)).toBeVisible();
        await expect(zoom.locator("[data-font-loading]")).toHaveCount(0);
        await pointerClick(page, zoom.locator("[data-role=fullscreen-close]"));
        await expect(zoom).toBeHidden();
        await page.unroute(/\/local-fonts\/face\?/);
        await upload(page, "en", [regular!, bold!]);
      }
      await expect.poll(faces).toEqual(["400/loaded", "700/loaded"]);
      expect(attempts).toBe(2);
      const actual = await title.evaluate(async el => {
        const css = getComputedStyle(el);
        const loaded = await document.fonts.load(
          css.fontWeight + " " + css.fontSize + " " + css.fontFamily.split(",")[0], "F",
        );
        return loaded.map(face => face.weight + "/" + face.status);
      });
      expect(actual).toEqual(["700/loaded"]);
      await expect(warning).toBeHidden();
      await expect(page.getByText(/字重加载失败/)).toHaveCount(0);
    });
  }

  test("a broken second local family cannot replace a working preview", async ({ page }) => {
    const second = await generateWeightedFace(root, "Second Family", "Second", 400);
    let rejected = 0;
    await page.route(/\/local-fonts\/face\?/, async route => {
      const path = new URL(route.request().url()).searchParams.get("path");
      if (path?.endsWith("Second-Regular.ttf")) {
        rejected++;
        await route.abort("connectionrefused");
      } else await route.continue();
    });
    // Scanning succeeds for both files. Only the second face's bytes
    // fail to load, possibly while its row is rendering in its own font.
    await upload(page, "en", [service.baseFont, second]);
    const header = page.locator("[data-role='picker-en'] .kit-hd");
    const cell = page.locator(".kit-cell[data-cp='U+0041'] .ch");
    await expect(header).toContainText("AlloyBase");
    await expect(cell).toHaveCSS("font-family", /AlloyBase/);
    await pointerClick(page, header);
    const row = page.locator("[data-picker-popup='en'] .kit-fp", { hasText: "Second Family" });
    await pointerClick(page, row);
    await expect.poll(() => rejected).toBeGreaterThan(0);
    await expect(header).toContainText("AlloyBase");
    await expect(page.locator(".kit-msgs")).toContainText("无法载入本地字体");
    await expect(header).toContainText("AlloyBase");
    await expect(cell).toHaveCSS("font-family", /AlloyBase/);
    // Closed pickers keep their existing rows until the next open.
    await pointerClick(page, header);
    await expect(row).toHaveCount(0);
    await page.unroute(/\/local-fonts\/face\?/);
    await page.keyboard.press("Escape");
    await upload(page, "en", second);
    await expect(header).toContainText("Second Family");
    await expect(cell).toHaveCSS("font-family", /Second Family/);
  });

  test("unloading a local family with quotes and a backslash releases its face", async ({ page }) => {
    const name = 'Example "Mono" \\ Test';
    const regular = await generateWeightedFace(root, name, "Escaped", 400);
    const faces = () => page.evaluate(() => [...document.fonts]
      .filter(f => f.family.includes("Example") && f.family.includes("Mono"))
      .map(f => f.status));
    await upload(page, "en", regular);
    const header = page.locator("[data-role='picker-en'] .kit-hd");
    await expect(header).toContainText(name);
    expect(await faces()).toEqual(["loaded"]);
    await pointerClick(page, header);
    await pointerClick(page, page.locator("[data-picker-popup='en'] .kit-fp", { hasText: name }));
    await expect(header).not.toContainText(name);
    expect(await faces()).toEqual([]);
  });

  test("multi-file upload keeps every selected style without pulling in siblings", async ({ page }) => {
    const [regular, bold] = await generateFamily(root);
    await upload(page, "en", [bold!, regular!]);
    await upload(page, "cjk", service.donorFont);
    const faces = await build(page, "ttc");
    expect(faces.map((f) => f.weight).sort()).toEqual([400, 700]);
    expect(faces.every((f) => !f.italic && f.coverage.cjk)).toBe(true);
  });

  test("a selected family in a mixed TTC contributes exactly its own glyphs", async ({ page }) => {
    await upload(page, "en", await generateTtc(root));
    const card = page.locator('[data-role="picker-en"] .kit-hd');
    if (!(await card.textContent())?.includes("Alloy TTC One")) {
      await pointerClick(page, card);
      await pointerClick(page, page.locator('[data-picker-popup="en"] .kit-fp', { hasText: "Alloy TTC One" }));
    }
    await pointerClick(page, page.locator('[data-role="picker-cjk"] .kit-hd'));
    await pointerClick(page, page.locator('[data-picker-popup="cjk"] .kit-fp', { hasText: "Alloy TTC CJK" }));
    const faces = await build(page, "ttf");
    expect(faces).toHaveLength(1);
    expect(faces[0]!.coverage).toMatchObject({ latin: true, cjk: true });
  });

  test("a single-family TTC keeps all its weights and styles", async ({ page }) => {
    await upload(page, "en", await generateBigTtc(root));
    // Index zero is Thin. Check which face is actually shown on its own.
    const cell = page.locator(".kit-cell[data-cp='U+0041']");
    await expect(cell).toHaveAttribute("data-winner", "base");
    await pointerClick(page, cell);
    const face = page.locator("[data-role='char-face']");
    await expect(face).toBeVisible();
    await expect(face).toHaveText("预览字重 400 常规");
    await expect(page.locator("[data-role='char-glyph'] .ch")).toHaveCSS("font-weight", "400");
    await page.keyboard.press("Escape");
    await pointerClick(page, page.locator(".kit-cell[data-cp='U+0021']"));
    await expect(page.locator("[data-role='char-from']")).toContainText("不含该字形");
    await expect(face).toBeHidden();
    await page.keyboard.press("Escape");
    await upload(page, "cjk", service.donorFont);
    const faces = await build(page, "ttc");
    expect(faces).toHaveLength(16);
    expect(faces.filter((f) => f.italic)).toHaveLength(8);
  });
});
