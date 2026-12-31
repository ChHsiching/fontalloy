import { test, expect, type Locator, type Page } from "@playwright/test";
import { writeFile, copyFile, mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import {
  scanMeta,
  spawnServeOverFonts,
  startServeFixture,
  generateFamily,
  generateFonts,
  type ServeFixture,
} from "./serve";
import { SimCatalog, injectCatalogConfig, makeZip, sha256hex } from "./catalog-fixtures";
import { buildServeCatalogSite } from "./catalog-serve-site";
import {
  assertNoJsErrors,
  collectJsErrors,
  fixtureFontPaths,
  pointerClick,
  realCatalogFontPaths,
  tagGeometry,
  waitForFontsReady,
} from "./helpers";

/**
 * Issue #16: sidecar synthesis in the GUI. The suite drives the REAL
 * merge flow end to end — a real `fontalloy serve` subprocess (the same
 * contract the Tauri sidecar speaks), real fixture fonts through the
 * real pickers, the synthesize action, a native-save stand-in injected
 * through the config bootstrap, and the verification report rendered
 * from the machine JSON.
 *
 * Serial in-file: every test runs its own service; builds serialize on
 * the service's single worker, so CPU contention between parallel
 * tests would only add flake to the mid-build observations.
 */

/** The oracle helpers (ticket #36): the serve's own scan reads the
 * fonts' identity and coverage — the parse mirror is deleted. */
const coverageCount = (intervals: number[][]): number =>
  intervals.reduce((sum, [start, end]) => sum + (end - start + 1), 0);

const covers = (intervals: number[][], cp: number): boolean =>
  intervals.some(([start, end]) => cp >= start && cp <= end);

function expectSavedFaces(
  meta: Awaited<ReturnType<typeof scanMeta>>,
  slots: Array<[number, boolean]>,
  codepoints: number[],
): void {
  expect(meta.faces.map((face) => [face.face_index, face.weight, face.italic]))
    .toEqual(slots.map(([weight, italic], index) => [index, weight, italic]));
  for (const face of meta.faces) {
    expect(face.family).toBe(meta.family);
    for (const cp of codepoints) {
      const label = `face ${face.face_index} must cover U+${cp.toString(16).toUpperCase()}`;
      expect(covers(face.coverage.intervals, cp), label).toBe(true);
    }
  }
}

/** The typed-path seam (localload.spec's shape): the config stand-in
 * for the shell's `read_font_path`, resolving files and directories
 * into font file PATHS — installed before the page opens. */
async function installPathSeam(page: Page): Promise<void> {
  const { readdir, stat } = await import("node:fs/promises");
  await page.exposeFunction(
    "__fontalloyTestReadFontPath",
    async (path: string): Promise<{ isDirectory: boolean; paths: string[] }> => {
      const info = await stat(path);
      if (info.isFile()) return { isDirectory: false, paths: [path] };
      if (info.isDirectory()) {
        const names = (await readdir(path)).filter((name) =>
          /\.(ttf|otf|ttc|woff2)$/i.test(name),
        );
        names.sort();
        return { isDirectory: true, paths: names.map((n) => resolve(path, n)) };
      }
      throw new Error("no such file or directory");
    },
  );
  await page.addInitScript(() => {
    const config = window as unknown as {
      __FONTALLOY_CONFIG__: Record<string, unknown>;
    };
    config.__FONTALLOY_CONFIG__ ??= {};
    config.__FONTALLOY_CONFIG__.readFontPath = async (
      path: string,
    ): Promise<{ isDirectory: boolean; paths: string[] }> =>
      (
        window as unknown as {
          __fontalloyTestReadFontPath: (
            p: string,
          ) => Promise<{ isDirectory: boolean; paths: string[] }>;
        }
      ).__fontalloyTestReadFontPath(path);
  });
}

/** Commit one absolute path through the picker's typed-path field. */
async function commitPath(
  page: Page,
  role: "en" | "cjk",
  path: string,
): Promise<void> {
  await pointerClick(page, page.locator(`[data-role="picker-${role}"] .kit-hd`));
  const input = page.locator(
    `[data-picker-popup="${role}"] input[data-role='font-path']`,
  );
  await input.fill(path);
  await input.press("Enter");
  await expect(page.locator(`[data-picker-popup="${role}"]`)).toBeHidden({
    timeout: 30_000,
  });
}

test.describe("sidecar synthesize", () => {
  test.describe.configure({ mode: "serial" });
  const jsErrors: string[] = [];

  test.beforeEach(() => {
    jsErrors.length = 0;
  });

  test.afterEach(() => assertNoJsErrors(jsErrors));

  /** Load one font file into a picker through its file input. */
  async function loadIntoPicker(
    page: Page,
    role: "en" | "cjk",
    path: string,
  ): Promise<void> {
    await pointerClick(
      page,
      page.locator(`[data-role="picker-${role}"] .kit-hd`),
    );
    const popup = page.locator(`[data-picker-popup="${role}"]`);
    await expect(popup).toBeVisible();
    await page.locator("input[data-role='font-file']").setInputFiles(path);
    // Round 4: a successful local load CLOSES the picker (prototype
    // parity — the closed card shows the new pick).
    await expect(popup).toBeHidden();
  }

  /** The page with the injected service config + a real save stand-in. */
  async function openWithService(
    page: Page,
    service: ServeFixture,
    saved: string[],
  ): Promise<string> {
    const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
    await page.exposeFunction(
      "__fontalloyTestSave",
      async (name: string, bytesB64: string): Promise<string | null> => {
        const bytes = Buffer.from(bytesB64, "base64");
        const target = resolve(saveDir, name);
        await writeFile(target, bytes);
        saved.push(target);
        return target;
      },
    );
    await page.addInitScript(() => {
      const config = window as unknown as {
        __FONTALLOY_CONFIG__: Record<string, unknown>;
      };
      // MERGE, never assign: a seam an earlier init script seeded
      // (the typed-path reader) must survive this bootstrap.
      config.__FONTALLOY_CONFIG__ ??= {};
      Object.assign(config.__FONTALLOY_CONFIG__, {
        saveArtifact: async (
          name: string,
          bytes: Uint8Array,
        ): Promise<{ saved: boolean; path: string | null }> => {
          const b64 = btoa(
            Array.from(bytes, (b) => String.fromCharCode(b)).join(""),
          );
          const path = await window.__fontalloyTestSave(name, b64);
          return path === null ? { saved: false, path: null } : { saved: true, path };
        },
      });
    });
    await page.addInitScript((url: string) => {
      const config = window as unknown as {
        __FONTALLOY_CONFIG__: Record<string, unknown>;
      };
      config.__FONTALLOY_CONFIG__ ??= {};
      config.__FONTALLOY_CONFIG__.serveUrl = url;
    }, service.url);
    collectJsErrors(page, jsErrors);
    await page.goto("/");
    await waitForFontsReady(page);
    return saveDir;
  }

  async function checkNativeSave(page: Page, failFirst: boolean): Promise<void> {
    test.setTimeout(120_000);
    const service = await startServeFixture();
    const downloads: string[] = [];
    const writes: unknown[] = [];
    try {
      await installPathSeam(page);
      await page.exposeFunction("recordNativeSave", (args: unknown) => writes.push(args));
      await page.addInitScript(({ serveUrl, failFirst }) => {
        const w = window as unknown as Record<string, unknown>;
        w.__FONTALLOY_CONFIG__ = {
          ...(w.__FONTALLOY_CONFIG__ as object), serveUrl, catalogBootstrapUrl: null,
        };
        const dir = "/example/output";
        let dialog = 0;
        w.__TAURI_INTERNALS__ = {
          async invoke(command: string, args: Record<string, unknown>) {
            switch (command) {
              case "default_output_dir": return dir;
              case "artifact_exists": return [false, dir + "/" + args.name];
              case "park_save_path": return { path: dir + "/" + args.name, token: "first" };
              case "prepare_save": return { path: dir + "/copy.ttf", token: "copy" + ++dialog };
              case "discard_save": return;
              case "save_artifact": {
                const record = w.recordNativeSave as (args: unknown) => Promise<void>;
                await record(ArrayBuffer.isView(args) ? "buffer" : args);
                if (failFirst && args.token !== "copy2") throw new Error("disk full " + args.token);
                return true;
              }
              default: throw new Error("Unexpected native command " + command);
            }
          },
        };
      }, { serveUrl: service.url, failFirst });
      page.on("request", (req) => {
        if (/\/builds\/[^/]+\/font$/.test(req.url())) downloads.push(req.url());
      });
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      await waitForFontsReady(page);
      await commitPath(page, "en", service.baseFont);
      await commitPath(page, "cjk", service.donorFont);
      const report = page.waitForResponse((res) => /\/builds\/[^/]+\/report$/.test(res.url()));
      await pointerClick(page, page.locator(".topbar [data-role='synthesize']"));
      const saved = page.locator("[data-build-saved-path]").first();
      const saveAs = page.locator("[data-build-saveas]").first();
      const notice = page.locator("[data-build-notice]").first();
      const error = page.locator("[data-build-error]").first();
      const stage = page.locator("[data-build-stage]").first();
      const saving = page.locator('.build-step[title="保存输出"]').first();
      await expect(saveAs).toBeVisible({ timeout: 60_000 });
      const response = await report;
      const buildId = new URL(response.url()).pathname.split("/")[2];
      const sha256 = (await response.json()).output.sha256;
      expect(sha256).toMatch(/^[a-f0-9]{64}$/);
      if (failFirst) {
        await expect(page.locator("[data-build-saved-label]").first()).toHaveText("未保存");
        await expect(page.locator("[data-build-report]").first()).toBeVisible();
        await expect(stage).toHaveText("保存失败");
        await expect(stage).not.toHaveClass(/is-done/);
        await expect(saving).toHaveClass(/is-failed/);
        await expect(saving).not.toHaveClass(/is-passed/);
        await expect(page.locator(".build-step.is-passed")).toHaveCount(6);
        await expect(saved).toHaveCSS("display", "none");
        await expect(error).toBeVisible();
        await expect(error).toHaveText("无法保存：disk full first");
        await pointerClick(page, saveAs);
        await expect(error).toHaveText("无法另存：disk full copy1");
        await expect(error).toBeVisible();
        await expect(stage).toHaveText("保存失败");
        await expect(saved).toBeHidden();
      } else {
        await expect(saved).toHaveAttribute("title", "/example/output/ChHsich.ttf");
      }
      await pointerClick(page, saveAs);
      await expect(saved).toHaveAttribute("title", "/example/output/copy.ttf");
      await expect(stage).toHaveText("完成");
      await expect(saving).toHaveClass(/is-passed/);
      await expect(saving).not.toHaveClass(/is-failed/);
      await expect(error).toBeHidden();
      await expect(notice).toBeHidden();
      if (failFirst) {
        await pointerClick(page, saveAs);
        await expect(notice).toHaveText("无法另存：disk full copy3");
        await expect(notice).toBeVisible();
        await expect(saved).toHaveAttribute("title", "/example/output/copy.ttf");
      }
      expect(downloads).toEqual([]);
      const tokens = failFirst ? ["first", "copy1", "copy2", "copy3"] : ["first", "copy1"];
      expect(writes).toEqual(tokens.map(token => ({ token, buildId, sha256 })));
    } finally {
      await service.dispose();
    }
  }

  test("native saves pass only the build identity to the shell, including Save As", async ({ page }) => {
    await checkNativeSave(page, false);
  });

  test("native saves keep the report and allow retry after a failed write", async ({ page }) => {
    await checkNativeSave(page, true);
  });

  test("synthesizes a font over the real service, saves it, and renders the report", async ({
    page,
  }) => {
    // A REAL graft over the synthetic pair — the same budget class as
    // the file's other real-build tests (the 30s fixture default
    // cannot cover a full merge on a loaded box).
    test.setTimeout(180_000);
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      const saveDir = await openWithService(page, service, saved);

      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);

      // Connected service + full pick pair => the action is enabled.
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      // The build panel appears with a visible stage, then completes.
      // Round 6: stage names follow report-copy §1 (规划字重 / 移植字形 /
      // 改写名称表 …), and a running build with no stage yet says 正在合成.
      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      // Round 7 (logo adoption): the panel head carries the brand mark.
      await expect(
        panel.locator(".build-panel-title .kit-brand-mark"),
      ).toBeVisible();
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        /(读取字体|规划字重|解析规则|移植字形|改写名称表|保存输出|生成报告|完成|排队中|正在合成)/,
      );

      // Round 13 (owner item 5): living progress — the elapsed timer
      // (mm:ss, ticking) renders right-aligned in the live column
      // while the build runs (the ~2s fixture build keeps the window
      // open).
      await expect(
        panel.locator("[data-build-elapsed]").first(),
      ).toHaveText(/用时 \d+:\d{2}/);

      // Round 10 (no flicker), round 11 (content sizing): sample the
      // panel's clientHeight and the rows region's scrollbar state
      // every frame for the REST of the build — the poll must never
      // move the height frame to frame. The panel is content-sized now,
      // so ONE real transition is sanctioned (the row settling:
      // running content → saved line + collapsed disclosure); what must
      // never happen is an oscillation (an A→B→A poll-driven bounce)
      // or a scrollbar toggle (the reserved gutter).
      await page.evaluate(() => {
        const record = { samples: [] as string[], done: false };
        (window as unknown as { __panelSamples: typeof record }).__panelSamples =
          record;
        const panelEl = document.querySelector('[data-testid="build-panel"]')!;
        const rows = panelEl.querySelector(".build-rows")!;
        const started = performance.now();
        const tick = (): void => {
          record.samples.push(
            `${panelEl.clientHeight}:${rows.scrollHeight > rows.clientHeight ? 1 : 0}`,
          );
          if (performance.now() - started < 4500) requestAnimationFrame(tick);
          else record.done = true;
        };
        tick();
      });
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );

      // The artifact was saved and states where, as page text.
      await expect(panel).toContainText("已保存");
      expect(saved.length).toBe(1);

      // The flicker ledger: at most ONE height change (the settle), no
      // scrollbar frames.
      await page.waitForFunction(
        () =>
          (window as unknown as { __panelSamples: { done: boolean } })
            .__panelSamples.done,
      );
      const ledger = await page.evaluate(
        () =>
          (window as unknown as { __panelSamples: { samples: string[] } })
            .__panelSamples.samples,
      );
      expect(ledger.length).toBeGreaterThan(60);
      const heights = ledger.map((s) => Number(s.split(":")[0]));
      const changes = heights.filter((h, i) => i > 0 && h !== heights[i - 1]);
      expect(changes.length).toBeLessThanOrEqual(1);
      expect(ledger.some((s) => s.endsWith(":1"))).toBe(false);

      // Round 6: at save EVERY stepper step is lit-solid (never
      // all-gray) — the model is upcoming faint / current active /
      // done lit-solid.
      const stepStates = await panel
        .locator(".build-step")
        .evaluateAll((steps) =>
          steps.map((step) => ({
            passed: step.classList.contains("is-passed"),
            current: step.classList.contains("is-current"),
            failed: step.classList.contains("is-failed"),
          })),
        );
      expect(stepStates.length).toBe(7);
      for (const state of stepStates) {
        expect(state.passed).toBe(true);
        expect(state.current).toBe(false);
        expect(state.failed).toBe(false);
      }
      // The ONE current-stage line is gone once settled (it shows only
      // while a stage is actually current).
      await expect(
        panel.locator("[data-build-stage-line]").first(),
      ).toBeHidden();
      // Round 10: the vertical journal list is GONE — the stepper is
      // the progress.
      await expect(
        panel.locator("[data-build-journal]"),
      ).toHaveCount(0);

      // The saved artifact parses as a font: sfnt magic, the output
      // family, and the merged coverage read back from its cmap.
      const bytes = readFileSync(saved[0]);
      expect(bytes[0]).toBe(0x00);
      expect(bytes[1]).toBe(0x01);
      const meta = await scanMeta(await service.url, saved[0]);
      expect(meta.family).toBe("ChHsich");
      expect(coverageCount(meta.intervals)).toBe(30_026);

      // The verification report renders behind the 查看报告 disclosure
      // (round 10: a settled row stays calm — saved line first, the
      // report on demand), under the report-copy §3.1 labels.
      const disclosure = panel.locator(".report-details > summary");
      await expect(disclosure).toHaveText("查看报告");
      // Round 11 (panel sizing): while calm the panel is COMPACT —
      // content-sized, strictly under the ceiling — and it is NOT in
      // the expanded state. The ceiling mirrors app.css's
      // .build-panel max-height min(64vh, 560px) (raised from 60vh/520
      // by the f27→f28 fold-cue round).
      const ceiling = await page.evaluate(
        () => Math.min(window.innerHeight * 0.64, 560),
      );
      const compactHeight = await panel.evaluate((el) => el.clientHeight);
      expect(compactHeight).toBeLessThan(ceiling);
      await expect(panel).not.toHaveClass(/is-report-open/);
      await pointerClick(page, disclosure);
      // Opening the disclosure buys the full ceiling (the expanded
      // state exists only while a report is open); clientHeight sits at
      // the ceiling modulo the panel's own 2px of border.
      await expect(panel).toHaveClass(/is-report-open/);
      const openHeight = await panel.evaluate((el) => el.clientHeight);
      expect(openHeight).toBeGreaterThan(compactHeight);
      expect(openHeight).toBeGreaterThanOrEqual(ceiling - 2);
      expect(openHeight).toBeLessThanOrEqual(ceiling);
      await expect(panel).toContainText("验证报告");
      await expect(panel).toContainText("成品文件");
      await expect(panel).toContainText("参与合并的码位");
      await expect(panel).toContainText("30,026");
      await expect(panel).toContainText("英文字体提供");
      await expect(panel).toContainText("26");
      await expect(panel).toContainText("中文字体补充");
      await expect(panel).toContainText("30,000");
      // v2 sections: coverage scope and before/after metrics render too.
      await expect(panel).toContainText("覆盖检查");
      await expect(panel).toContainText("字体尺寸对比");
      await expect(panel).toContainText("行高保持不变");
      // Round 18 (owner item 5): that fact is 「是」 plus the qualifier
      // TAG — the colon-qualifier value text 「是：完全沿用英文字体」
      // is gone.
      const lineHeightFact = panel
        .locator(".report-fact")
        .filter({ hasText: "行高保持不变" });
      await expect(
        lineHeightFact.locator(".report-fact-value-text"),
      ).toHaveText("是");
      await expect(
        lineHeightFact
          .locator('[data-role="report-tag"]')
          .filter({ hasText: "完全沿用英文字体" }),
      ).toHaveCount(1);
      // Round 19 (owner items 4a+4b): the qualifier rides INLINE after
      // the value on the SAME line, flush to the value container's
      // right edge — 「是 完全沿用英文字体」 is one line, both hugging
      // the right (never the tag under the value, left of it).
      const lineHeightGeometry = await tagGeometry(lineHeightFact);
      expect(lineHeightGeometry).not.toBeNull();
      expect(lineHeightGeometry?.rowDisplay).toBe("flex");
      expect(lineHeightGeometry?.sameLine).toBe(true);
      expect(lineHeightGeometry?.rightFlush).toBe(true);
      // The output format is the same shape: 「ttf 通用」 one line.
      const formatGeometry = await tagGeometry(
        panel.locator(".report-fact").filter({ hasText: "输出格式" }),
      );
      expect(formatGeometry).not.toBeNull();
      expect(formatGeometry?.sameLine).toBe(true);
      expect(formatGeometry?.rightFlush).toBe(true);
      // Round 13 (owner item 6): the metrics render as a real TABLE —
      // the 合并前 / 合并后 data columns stated ONCE in a header row,
      // values column-aligned, 「无」 stays, zero · separators in the
      // section (the fact-pair rows 「UPM · 合并前」 are gone).
      const metricsTable = panel.locator(".report-mtable").first();
      await expect(metricsTable).toBeVisible();
      const columnHeaders = (
        await metricsTable.locator("thead th").allTextContents()
      ).filter((h) => h === "合并前" || h === "合并后");
      expect(columnHeaders).toEqual(["合并前", "合并后"]);
      await expect(metricsTable.locator("tbody tr").first()).toContainText(
        "UPM",
      );
      await expect(metricsTable).not.toContainText("·");
      await expect(metricsTable).not.toContainText("—");
      // Round 16 (owner): the weight grid states the source ONCE when
      // every slot borrows the same — the per-slot 「N ← …」 borrow
      // lines are gone. Round 17 (owner item 2): the via qualifier
      // rides a TAG beside the sentence, never bracket text.
      await expect(panel).toContainText(/\d+ 档全部取自 .+/);
      await expect(
        panel
          .locator('[data-role="report-tag"]')
          .filter({ hasText: /自动取最近|指定字重|锁定/ }),
      ).toHaveCount(1);
      // Round 19 (owner items 4a+4b): a tag rides INLINE after the
      // value text, flush right, wrapping to its own NEXT line (still
      // flush right, as a group) only when the line cannot fit — the
      // round-18 own-line-under rule is gone. The source sentence is
      // long (its family name wraps freely; font names never
      // ellipsize), so only the flush-right edge is pinned here; the
      // vertical position is wherever the wrap left it.
      const sourceFact = panel
        .locator(".report-fact")
        .filter({ hasText: /档全部取自/ });
      const sourceGeometry = await tagGeometry(sourceFact);
      expect(sourceGeometry).not.toBeNull();
      expect(sourceGeometry?.rowDisplay).toBe("flex");
      expect(sourceGeometry?.rightFlush).toBe(true);
      // Round 12 (owner item 1): NO dash-joins anywhere in the panel —
      // nothing relies on an em-dash to separate.
      await expect(panel).not.toContainText("—");
      // Round 11 (owner item 2): the single-donor source list reads the
      // fonts' real names only — no 基底/供体/role wording, no numbering.
      await expect(panel).not.toContainText("基底");
      await expect(panel).not.toContainText("供体");
      // Round 18 (owner item 2b): CLEAN fixtures carry no placeholder
      // note — the dim line renders only when the heuristic suspected
      // fake coverage (placeholder.spec.ts drives that side).
      await expect(
        panel.locator('[data-role="report-placeholder-note"]'),
      ).toHaveCount(0);
      await expect(panel).not.toContainText("疑似占位");
      // Round 10: the raw JSON report is GONE from the UI — the
      // machine schema string only ever rendered inside the deleted
      // <pre>, and rendering it froze the app for tens of seconds.
      await expect(panel).not.toContainText(
        "fontalloy/verification-report",
      );

      // Round 10 (? affordances): exactly ONE ? per section heading
      // (the fact lines carry none), each circle optically centered
      // with its heading text, and every popover stacks ABOVE the
      // panel (the topmost element at the popover's center is the
      // popover, never the panel).
      const headings = panel.locator(".report-heading, .report-section-title");
      const headingCount = await headings.count();
      expect(headingCount).toBeGreaterThanOrEqual(7);
      for (const heading of await headings.all()) {
        expect(await heading.locator(".kit-qh").count()).toBe(1);
      }
      expect(await panel.locator(".report-fact .kit-qh").count()).toBe(0);
      const offsets = await panel.evaluate(() => {
        const center = (el: Element): number => {
          const r = el.getBoundingClientRect();
          return (r.top + r.bottom) / 2;
        };
        return [...document.querySelectorAll(
          '[data-testid="build-panel"] .report-heading, [data-testid="build-panel"] .report-section-title',
        )].map((h) => Math.abs(center(h.firstElementChild!) - center(h.lastElementChild!)));
      });
      expect(Math.max(...offsets)).toBeLessThanOrEqual(2);

      for (const anchor of await panel.locator(".kit-qh").all()) {
        await pointerClick(page, anchor);
        const pop = page.locator(".kit-pop.open");
        await expect(pop).toBeVisible();
        const hit = await page.evaluate(() => {
          const open = document.querySelector(".kit-pop.open")!;
          const r = open.getBoundingClientRect();
          const el = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          return {
            hitsPopover: el !== null && el.closest(".kit-pop") !== null,
            hitsPanel: el !== null && el.closest(".build-panel") !== null,
          };
        });
        expect(hit.hitsPopover).toBe(true);
        expect(hit.hitsPanel).toBe(false);
        await page.keyboard.press("Escape");
        await expect(pop).toBeHidden();
      }

      // Round 11 (items 4–5): the section popovers carry FULL content —
      // the title explanation plus every sub-item of the section as a
      // compact table — and the notation legend lives in its own
      // section's popover (A → B with the metrics; the grid's ✓ / 无
      // legend with the weight slots).
      const openHelp = async (label: string): Promise<Locator> => {
        const anchor = panel.locator(`.kit-qh[aria-label='${label}']`);
        await pointerClick(page, anchor);
        const pop = page.locator(".kit-pop.open");
        await expect(pop).toBeVisible();
        return pop;
      };
      const metricsPop = await openHelp("字体尺寸对比是什么");
      await expect(metricsPop).toContainText(
        "描述字体高矮、深浅、行距的一组数值",
      );
      // Round 13 (owner item 6): the legend explains the table's two
      // data COLUMNS once — the 「A → B」 pair notation is gone with
      // the pair rows; 无 stays, explained.
      await expect(metricsPop).toContainText("合并之前，英文字体自己的数值");
      await expect(metricsPop).toContainText("合并之后，从成品文件读回的数值");
      await expect(metricsPop).toContainText("该项在合并前没有数值");
      await expect(metricsPop).not.toContainText("A → B");
      await expect(metricsPop).toContainText("UPM");
      await expect(metricsPop).toContainText("中英宽度比");
      await expect(metricsPop).toContainText("行高保持不变");
      await page.keyboard.press("Escape");
      await expect(metricsPop).toBeHidden();
      const slotPop = await openHelp("字重档位是什么");
      await expect(slotPop).toContainText("常规 / 斜体");
      await expect(slotPop).toContainText("这一档的中文字形取自来源行写的字体");
      await expect(slotPop).toContainText("中文 400 常规");
      await expect(slotPop).toContainText("自动取最近");
      await expect(slotPop).toContainText("锁定");
      await page.keyboard.press("Escape");
      await expect(slotPop).toBeHidden();
      const sourcesPop = await openHelp("来源字体是什么");
      await expect(sourcesPop).toContainText(
        "英文字体作合并容器，中文字体提供补充字形",
      );
      await expect(sourcesPop).toContainText("作为合并容器的字体");
      await page.keyboard.press("Escape");
      await expect(sourcesPop).toBeHidden();
      const reportPop = await openHelp("验证报告是什么");
      for (const part of ["成品文件", "来源字体", "合并统计", "规则优先级", "覆盖检查", "字体尺寸对比", "字重档位"]) {
        await expect(reportPop).toContainText(part);
      }
      await page.keyboard.press("Escape");
      await expect(reportPop).toBeHidden();

      // An open-overlay screenshot of the completed build: the panel with
      // the rendered report is this feature's overlay state (seam-3 rule).
      const { mkdirSync } = await import("node:fs");
      const { join } = await import("node:path");
      const dir = join(process.cwd(), "test-results", "screenshots");
      mkdirSync(dir, { recursive: true });
      await page.screenshot({
        path: join(dir, "synthesize-build-report.png"),
        animations: "disabled",
      });
      void saveDir;
    } finally {
      await service.dispose();
    }
  });

  // Round 20 (owner item 6): the 「中文字形来源」 fact's value area
  // STRETCHES — one long-family build pins the wrapped geometry against
  // the PANEL's right edge (the details element spans the report's
  // content width), never against the value box's own edge. A
  // content-sized box (its width = its longest line) let the wrapped
  // tag's margin-left: auto stop at the box edge, a large blank short
  // of the panel.
  test("round 20: a wrapped source tag hugs the panel's right edge, not the value box's", async ({
    page,
  }) => {
    // The owner's shape: a family name long enough that the SENTENCE
    // ITSELF wraps to a second line (round 22 strengthens the premise —
    // every TEXT line, not just the tag, must hug the right edge).
    const service = await startServeFixture({
      donorGlyphs: 2000,
      donorName: "LXGW WenKai GB Screen Professional Extended",
    });
    const saved: string[] = [];
    try {
      await openWithService(page, service, saved);
      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);
      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );
      await pointerClick(page, panel.locator(".report-details > summary"));
      const sourceFact = panel
        .locator(".report-fact")
        .filter({ hasText: /档全部取自/ });
      await expect(sourceFact).toBeVisible();

      const geo = await sourceFact.evaluate((el) => {
        const rect = (x: Element) => {
          const b = x.getBoundingClientRect();
          return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
        };
        // The TEXT's own LINE boxes (a wrapping span's bounding rect is
        // full-width and hides the alignment; the lines are the truth).
        const textEl = el.querySelector(".report-fact-value-text")!;
        const range = document.createRange();
        range.selectNodeContents(textEl);
        const lineRects = [...range.getClientRects()]
          .filter((r) => r.width > 1 && r.height > 1)
          .map((r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom }));
        const valueEl = el.querySelector(".report-fact-value")!;
        return {
          details: rect(el.closest(".report-details")!),
          label: rect(el.querySelector(".report-fact-label")!),
          value: rect(valueEl),
          valueText: rect(textEl),
          tagRow: rect(el.querySelector(".report-tag-row")!),
          textAlign: getComputedStyle(valueEl).textAlign,
          lineRects,
        };
      });
      // The premise: the TEXT itself wrapped to a second line (the
      // owner's exact defect shape — a wrapped value, not just a tag).
      expect(geo.lineRects.length).toBeGreaterThanOrEqual(2);
      // TRUE right alignment (round 22): the value area right-aligns
      // its TEXT — computed style, then every LINE box of the text
      // ends within 2px of the PANEL's edge (never left-parked lines
      // inside a right-positioned container).
      expect(geo.textAlign).toBe("right");
      for (const [i, line] of geo.lineRects.entries()) {
        expect(
          Math.abs(line.right - geo.details.right),
          `text line ${i} ends on the panel edge`,
        ).toBeLessThanOrEqual(2);
      }
      // The value area STRETCHES: the box starts right after the fixed
      // label (the row's 10px gap) and ends on the PANEL's edge — its
      // width is the row's value area, never its longest line.
      expect(Math.abs(geo.value.left - (geo.label.right + 10))).toBeLessThanOrEqual(2);
      expect(Math.abs(geo.value.right - geo.details.right)).toBeLessThanOrEqual(2);
      // The wrapped TAG lands within 2px of the panel's right edge
      // (margin-left: auto reaches the PANEL, not the box).
      expect(Math.abs(geo.tagRow.right - geo.details.right)).toBeLessThanOrEqual(2);
      // Round 22 (owner item 2): the LABEL locks to the value's FIRST
      // line — never sinking between wrapped lines (first-baseline
      // alignment; 4px tolerance for line-height rounding).
      expect(Math.abs(geo.label.top - geo.lineRects[0]!.top)).toBeLessThanOrEqual(4);
      // Evidence shot for the vision gate.
      await sourceFact.screenshot({
        path: test.info().outputPath("r22-align-source.png"),
      });
      // Round 22 (owner item 2), the second named row: 行高保持不变's
      // label sits level with its value's first line too.
      const lineHeightFact = panel
        .locator(".report-fact")
        .filter({ hasText: "行高保持不变" });
      await expect(lineHeightFact).toBeVisible();
      const lhGeo = await lineHeightFact.evaluate((el) => {
        const top = (x: Element) => x.getBoundingClientRect().top;
        const label = el.querySelector(".report-fact-label")!;
        const valueEl = el.querySelector(".report-fact-value")!;
        const range = document.createRange();
        range.selectNodeContents(valueEl);
        const firstLine = [...range.getClientRects()].find((r) => r.width > 1)!;
        return { labelTop: top(label), firstLineTop: firstLine.top };
      });
      expect(Math.abs(lhGeo.labelTop - lhGeo.firstLineTop)).toBeLessThanOrEqual(4);
      assertNoJsErrors(jsErrors);
    } finally {
      await service.dispose();
    }
  });

  test("round 12: the save handoff needs no dialog, keeps the stepper lit, and offers 另存为", async ({
    page,
  }) => {
    // The real-pair build rides a 2-core CI runner: the whole journey
    // (upload both binaries, graft, save) needs more than the default
    // 30 s there (it passes locally well inside it).
    test.setTimeout(180_000);
    const service = await startServeFixture();
    const saved: string[] = [];
    const dialogCalls: string[] = [];
    try {
      const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
      // The DEFAULT-save stand-in, GATED: the handoff stays open exactly
      // as long as a user might keep a native dialog open, and the test
      // decides when it ends.
      let releaseGate: () => void = () => {};
      const gate = new Promise<void>((resolveGate) => {
        releaseGate = resolveGate;
      });
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          await gate;
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      // The DIALOG seam (另存为): a spy that writes an as- copy. The
      // automatic save must NEVER touch it (the no-dialog contract).
      await page.exposeFunction(
        "__fontalloyTestSaveAs",
        async (name: string, bytesB64: string): Promise<string | null> => {
          dialogCalls.push(name);
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, `as-${name}`);
          await writeFile(target, bytes);
          return target;
        },
      );
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        const toB64 = (bytes: Uint8Array): string =>
          btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
        config.__FONTALLOY_CONFIG__ = {
          saveArtifact: async (
            name: string,
            bytes: Uint8Array,
          ): Promise<{ saved: boolean; path: string | null }> => {
            const path = await window.__fontalloyTestSave(name, toB64(bytes));
            return path === null ? { saved: false, path: null } : { saved: true, path };
          },
          saveArtifactAs: async (
            name: string,
            bytes: Uint8Array,
          ): Promise<{ saved: boolean; path: string | null }> => {
            const path = await window.__fontalloyTestSaveAs(name, toB64(bytes));
            return path === null ? { saved: false, path: null } : { saved: true, path };
          },
        };
      });
      await page.addInitScript((url: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = url;
      }, service.url);
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      await waitForFontsReady(page);

      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      // Mid-handoff (the gated stand-in stands in for the open dialog):
      // the row narrates 正在保存 and the stepper KEEPS its lit
      // segments — 读取字体…改写名称表 stay passed, 保存输出 pulses,
      // 生成报告 stays faint (owner round 12, item 2: never a blank
      // stepper while the save is pending).
      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "正在保存",
        { timeout: 30_000 },
      );
      // Round 12/13: the handoff narrates itself as TWO lines (stage
      // name + dim note, never a dash-join) and carries NO live column
      // (the save handoff is not pipeline time).
      const stageLine = panel.locator("[data-build-stage-line]").first();
      await expect(
        stageLine.locator("[data-build-stage-name]"),
      ).toHaveText("正在保存");
      await expect(
        stageLine.locator("[data-build-stage-note]"),
      ).toHaveText("把成品字体写入磁盘。");
      await expect(stageLine.locator("[data-build-elapsed]")).toBeHidden();
      await expect(stageLine.locator("[data-build-stage-live]")).toBeHidden();
      const stepStates = await panel
        .locator(".build-step")
        .evaluateAll((steps) =>
          steps.map((step) => ({
            passed: step.classList.contains("is-passed"),
            current: step.classList.contains("is-current"),
            failed: step.classList.contains("is-failed"),
          })),
        );
      expect(stepStates).toEqual([
        ...Array.from({ length: 5 }, () => ({
          passed: true,
          current: false,
          failed: false,
        })),
        { passed: false, current: true, failed: false }, // 保存输出 pulses
        { passed: false, current: false, failed: false }, // 生成报告 waits
      ]);
      // The dialog seam was not touched by the automatic save.
      expect(dialogCalls).toEqual([]);

      // Release the handoff: the row settles. Round 13 (owner item 4):
      // the saved line is TWO rows — 「已保存」 on the first, the FULL
      // path on the second (middle-ellipsized when it overflows; the
      // whole path rides the title attribute).
      releaseGate();
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );
      const savedBlock = panel.locator("[data-build-saved]").first();
      await expect(
        savedBlock.locator("[data-build-saved-label]"),
      ).toHaveText("已保存");
      const savedPath = panel.locator("[data-build-saved-path]").first();
      // The exact saved location, derived from the save stand-in's own
      // directory: the seam returns resolve(saveDir, name) verbatim,
      // so the full path pins by equality — platform-shaped (a
      // Windows drive root locally, /tmp under the Linux CI) without
      // a drive-letter regex.
      await expect(savedPath).toHaveAttribute(
        "title",
        resolve(saveDir, "ChHsich.ttf"),
      );
      await expect(savedPath).toHaveText(/ChHsich\.ttf$/);
      expect(saved.length).toBe(1);
      expect(dialogCalls).toEqual([]);
      const saveAs = panel.locator("[data-build-saveas]").first();
      await expect(saveAs).toBeVisible();
      await expect(saveAs).toHaveText("另存为");

      // The settled stepper lights every segment (never all-gray).
      const settledStates = await panel
        .locator(".build-step")
        .evaluateAll((steps) =>
          steps.map((step) => step.classList.contains("is-passed")),
        );
      expect(settledStates).toEqual(Array.from({ length: 7 }, () => true));

      // 另存为: the DIALOG seam engages and the saved line moves to the
      // chosen location (a real second file on disk).
      await pointerClick(page, saveAs);
      await expect(savedPath).toHaveAttribute(
        "title",
        /[\\/]as-ChHsich\.ttf$/,
        { timeout: 30_000 },
      );
      await expect(savedPath).toHaveText(/as-ChHsich\.ttf$/, {
        timeout: 30_000,
      });
      expect(dialogCalls).toEqual(["ChHsich.ttf"]);
      expect(readFileSync(resolve(saveDir, "as-ChHsich.ttf")).length).toBeGreaterThan(
        0,
      );
      // A successful 另存为 leaves no notice.
      await expect(panel.locator("[data-build-notice]").first()).toBeHidden();
    } finally {
      await service.dispose();
    }
  });

  test("round 12: a 另存为 dialog that cannot open falls back to the default path with a plain notice", async ({
    page,
  }) => {
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      // The headless-Linux stand-in: the dialog command itself REJECTS.
      await page.exposeFunction("__fontalloyTestSaveAs", async (): Promise<never> => {
        throw new Error("dialog backend unavailable");
      });
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        const toB64 = (bytes: Uint8Array): string =>
          btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
        config.__FONTALLOY_CONFIG__ = {
          saveArtifact: async (
            name: string,
            bytes: Uint8Array,
          ): Promise<{ saved: boolean; path: string | null }> => {
            const path = await window.__fontalloyTestSave(name, toB64(bytes));
            return path === null ? { saved: false, path: null } : { saved: true, path };
          },
          saveArtifactAs: async (
            name: string,
            bytes: Uint8Array,
          ): Promise<{ saved: boolean; path: string | null }> => {
            await window.__fontalloyTestSaveAs(name, toB64(bytes));
            return { saved: true, path: null };
          },
        };
      });
      await page.addInitScript((url: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = url;
      }, service.url);
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      await waitForFontsReady(page);

      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );
      const savedPath = panel.locator("[data-build-saved-path]").first();
      await expect(savedPath).toHaveText(/ChHsich\.ttf$/);

      // The broken dialog falls back: the row stays settled, the
      // completion line still names the DEFAULT location, and the
      // plain notice explains the fallback (no modal, no toast-only).
      await pointerClick(page, panel.locator("[data-build-saveas]").first());
      await expect(panel.locator("[data-build-notice]").first()).toBeVisible({
        timeout: 30_000,
      });
      await expect(panel.locator("[data-build-notice]").first()).toHaveText(
        "保存对话框不可用，已保存到默认位置。",
      );
      await expect(savedPath).toHaveText(/ChHsich\.ttf$/);
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
      );
      // The fallback wrote the artifact through the default saver again.
      expect(saved.length).toBe(2);
    } finally {
      await service.dispose();
    }
  });

  // A desktop path admits the scanned siblings of its family. The build
  // must receive exactly the files and face indices registered for preview.
  test("round 13: a local file from a multi-face directory builds the family's whole matrix as ttc", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const fontsDir = await mkdtemp(resolve(tmpdir(), "fontalloy-localfam-"));
    const familyFaces = await generateFamily(fontsDir);
    const donorDir = await mkdtemp(resolve(tmpdir(), "fontalloy-localdon-"));
    const { donor } = await generateFonts(donorDir);
    const service = await spawnServeOverFonts(fontsDir, [
      "--font-dir",
      donorDir,
    ]);

    const saved: string[] = [];
    const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
    try {
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ = {
          saveArtifact: async (
            name: string,
            bytes: Uint8Array,
          ): Promise<{ saved: boolean; path: string | null }> => {
            const b64 = btoa(
              Array.from(bytes, (b) => String.fromCharCode(b)).join(""),
            );
            const path = await window.__fontalloyTestSave(name, b64);
            return path === null ? { saved: false, path: null } : { saved: true, path };
          },
        };
      });
      const serveUrl = await service.url;
      await page.addInitScript((url: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = url;
      }, serveUrl);
      collectJsErrors(page, jsErrors);
      // The family loads by TYPED PATH (the flow that pools the
      // same-dir faces server-side): the typed-path seam stands in for
      // the shell's `read_font_path`, exactly like localload.spec.
      await installPathSeam(page);
      await page.goto("/");
      await waitForFontsReady(page);

      // The DIRECTORY pools the family's three faces server-side (the
      // round-13 semantics: the pick is the family, not the one file).
      await commitPath(page, "en", fontsDir);
      await loadIntoPicker(page, "cjk", donor);

      // UX parity (unchanged): the pair tag and the picker card read
      // the loaded family's own name — the representative, never a
      // sibling weight.
      await expect(
        page.locator("[data-role='font-pair'] [data-pair='base']"),
      ).toHaveText("Alloy Family");

      // The URL-face discipline (ticket #34): one FontFace per
      // (weight, style) slot of the pooled family — three faces, one
      // css family, no byte ever in the page.
      await page.waitForTimeout(600);
      const faceCount = await page.evaluate(
        () =>
          [...document.fonts].filter(
            (face) => face.family.replace(/["']/g, "") === "Alloy Family",
          ).length,
      );
      expect(faceCount).toBe(3);

      // The picker lists ONE local row for the family — the sweep's
      // data-only siblings never surface as ghost rows.
      await pointerClick(
        page,
        page.locator('[data-role="picker-en"] .kit-hd'),
      );
      const popup = page.locator('[data-picker-popup="en"]');
      await expect(popup).toBeVisible();
      await expect(
        popup.locator(".kit-fp", { hasText: "Alloy Family" }),
      ).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(popup).toBeHidden();

      const bodyPromise = page
        .waitForRequest(
          (request) =>
            request.method() === "POST" &&
            new URL(request.url()).pathname.endsWith("/builds"),
        )
        .then((request) => request.postDataJSON() as Record<string, unknown>);
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);
      const body = await bodyPromise;
      const selected = (body.base as { faces: { path: string; face: number }[] }).faces;
      const expected = await Promise.all(familyFaces.map((path) => realpath(path)));
      const actual = await Promise.all(selected.map((f) => realpath(f.path)));
      expect(actual.sort()).toEqual(expected.sort());
      expect(selected.every((f) => f.face === 0)).toBe(true);
      expect(body.donors).toEqual([
        expect.stringMatching(/donor\.ttf$/),
      ]);
      // The auto format tier resolves the multi-face family as ttc.
      expect(body.output).toEqual({ format: "ttc", family: "ChHsich" });

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 60_000 },
      );
      await expect(panel).toContainText("已保存");
      expect(saved.length).toBe(1);

      // The report's 字重档位 grid (round 16): the family's whole
      // matrix, one ROW per weight ascending (400 carries both styles,
      // 700 upright only), the single source stated once above.
      const disclosure = panel.locator(".report-details > summary");
      await pointerClick(page, disclosure);
      const weightSection = panel
        .locator(".report-section")
        .filter({ hasText: "字重档位" });
      await expect(weightSection).toBeVisible();
      await expect(weightSection).toContainText(/3 档全部取自 .+/);
      await expect(
        weightSection
          .locator('[data-role="report-tag"]')
          .filter({ hasText: "自动取最近" }),
      ).toHaveCount(1);
      const weightGrid = weightSection.locator(".report-mtable");
      expect(
        await weightGrid.locator("tbody tr th").allTextContents(),
      ).toEqual(["400", "700"]);
      expect(
        await weightGrid.locator("tbody td").allTextContents(),
      ).toEqual(["✓", "中文 400 常规", "中文 400", "无"]);

      // Reopen every face and require both sides of the pair.
      const savedPath = saved[0]!;
      expect(savedPath.endsWith("ChHsich.ttc")).toBe(true);
      const bytes = readFileSync(savedPath);
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("ttcf");
      const meta = await scanMeta(await service.url, savedPath);
      expect(meta.family).toBe("ChHsich");
      expectSavedFaces(meta, [[400, false], [400, true], [700, false]], [0x4e2d, 0x41]);

      // A single-face export uses the original completed job, even if
      // the workspace has since changed. Exercise the real download.
      const chooser = panel.getByRole("button", { name: "选择成品字重" });
      await expect(chooser).toHaveText("400 常规");
      // The report owns this menu. Keep it next to its trigger even
      // though floating menus elsewhere must avoid covering the panel.
      const choices = panel.getByRole("listbox", { name: "选择成品字重" });
      await pointerClick(page, chooser);
      await expect(choices).toBeVisible();
      const anchor = (await chooser.boundingBox())!;
      const menu = (await choices.boundingBox())!;
      expect(Math.abs(menu.x - anchor.x)).toBeLessThanOrEqual(8);
      await panel.locator(".build-rows").evaluate((el) => { el.scrollTop += 40; });
      await expect(choices).toBeHidden();
      await expect(chooser).toHaveAttribute("aria-expanded", "false");
      const builds: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/builds") {
          builds.push(request.url());
        }
      });
      for (const [weight, italic] of [[400, true], [700, false], [400, false]] as const) {
        const label = weight + (italic ? " 斜体" : " 常规");
        await pointerClick(page, chooser);
        await pointerClick(page, page.getByRole("option", { name: label, exact: true }));
        await expect(chooser).toHaveText(label);
        const pending = page.waitForEvent("download");
        await pointerClick(page, panel.getByRole("button", { name: "另存单个字重" }));
        const download = await pending;
        expect(download.suggestedFilename()).toBe(
          `ChHsich-${weight}${italic ? "-Italic" : ""}.ttf`,
        );
        const copy = resolve(saveDir, download.suggestedFilename());
        await download.saveAs(copy);
        expect(readFileSync(copy).subarray(0, 4)).toEqual(Buffer.from([0, 1, 0, 0]));
        expectSavedFaces(await scanMeta(serveUrl, copy), [[weight, italic]], [0x4e2d, 0x41]);
        await expect(panel.locator("[data-build-face-notice]")).toContainText(download.suggestedFilename());
        await expect(panel).toContainText("ChHsich.ttc");
        expect(readFileSync(savedPath)).toEqual(bytes);
      }
      expect(builds).toEqual([]);
    } finally {
      await service.dispose();
    }
  });

  test("shows progress while building and stays usable, queueing a second build", async ({
    page,
  }) => {
    // Round 11: the close × adds a third full build to this test —
    // three real merges plus browsing exceed the 30s default.
    test.setTimeout(120_000);
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      await openWithService(page, service, saved);
      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);

      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      // A ~2s build: catch it mid-flight (not yet 完成).
      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel.locator("[data-build-stage]").first()).not.toHaveText(
        "完成",
      );

      // The app stays usable while the build runs: browsing categories
      // and pages keeps working (the panel is inline, never a modal).
      // The stats bar reports the WHOLE MERGE (covered + the declared
      // scope's gaps), consistent across categories.
      await pointerClick(page, page.locator(".kit-cat-g[data-group='all']"));
      const mergeTotals = await page.evaluate(() => ({
        total: document.querySelector("[data-stat='total']")?.textContent ?? "",
        en: document.querySelector("[data-stat='en']")?.textContent ?? "",
        cjk: document.querySelector("[data-stat='cjk']")?.textContent ?? "",
        missing: document.querySelector("[data-stat='missing']")?.textContent ?? "",
      }));
      const num = (t: string) => Number(t.replace(/,/g, ""));
      expect(num(mergeTotals.total)).toBe(
        num(mergeTotals.en) + num(mergeTotals.cjk) + num(mergeTotals.missing),
      );
      expect(num(mergeTotals.total)).toBeGreaterThan(0);
      expect(num(mergeTotals.total)).toBeLessThan(1_112_032);
      const next = page.locator(".kit-toolrow .kit-pgc button[aria-label='下一页']");
      await pointerClick(page, next);
      // Round 5: the aggregate pages the VISIBLE codepoints in whole
      // rows — the count follows the live page size, never a constant.
      await expect(page.locator("[data-pager-label]")).toHaveText(
        /第 2\/\d+ 页/,
      );
      // The whole-merge counters did not move with the page.
      await expect(page.locator("[data-stat='total']")).toHaveText(
        mergeTotals.total,
      );

      // Queue a second build while the first one runs.
      await pointerClick(page, synthesize);
      await expect(panel.locator("[data-build-row]")).toHaveCount(2);
      for (const row of await panel.locator("[data-build-row]").all()) {
        await expect(row.locator("[data-build-stage]")).toHaveText("完成", {
          timeout: 30_000,
        });
      }
      expect(saved.length).toBe(2);

      // Round 11 (owner item 6): the panel's own close × — the kit
      // close glyph in the title row — clears every row and hides the
      // panel any time; the next synthesize re-opens it fresh.
      const close = panel.locator(".build-close");
      await expect(close).toHaveAttribute("aria-label", "关闭面板");
      await expect(close.locator("svg")).toBeVisible();
      await pointerClick(page, close);
      await expect(panel).toBeHidden();
      await expect(panel.locator("[data-build-row]")).toHaveCount(0);
      await pointerClick(page, synthesize);
      await expect(panel).toBeVisible();
      await expect(panel.locator("[data-build-row]")).toHaveCount(1);
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );
      expect(saved.length).toBe(3);
    } finally {
      await service.dispose();
    }
  });

  test("a file the service never saw uploads, names itself, and builds (ticket #36)", async ({
    page,
  }) => {
    // The old failure mode (a host font outside every --font-dir that
    // the byte fallback loaded pathless) died with the fallback: an
    // uploaded file's bytes land in the SERVE's scratch, the scan
    // names that path, and the recipe resolves it like any local
    // pick. The build succeeds; the inline-error path stays covered by
    // the deleted-between-pick-and-submit test below.
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      await openWithService(page, service, saved);
      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);

      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 30_000 },
      );
      expect(saved.length).toBe(1);

      // The workspace underneath keeps responding (the whole-merge
      // counters, whatever they are for THIS pick pair).
      await pointerClick(page, page.locator(".kit-cat-g[data-group='all']"));
      const totals = await page.evaluate(
        () => document.querySelector("[data-stat='total']")?.textContent ?? "",
      );
      expect(Number(totals.replace(/,/g, ""))).toBeGreaterThan(0);
    } finally {
      await service.dispose();
    }
  });

  test("a build that fails in the pipeline surfaces its error inline", async ({
    page,
  }) => {
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      await installPathSeam(page);
      await openWithService(page, service, saved);
      await loadIntoPicker(page, "en", service.baseFont);
      // The donor picks by TYPED PATH: an uploaded pick's bytes live in
      // the serve's scratch (immune to source deletion), but a PATH
      // pick names the real file — deleting it between pick and submit
      // fails the pipeline at the loading stage, the inline-error path.
      await commitPath(page, "cjk", service.donorFont);

      const { rm } = await import("node:fs/promises");
      await rm(service.donorFont);

      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel).toContainText("失败");
      await expect(panel).toContainText(/donor\.ttf|字体/);
      expect(saved.length).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  // Ticket #29 (core unification): the client-side recipe validation
  // mirror is gone — the serve's submit-time validation is the gate.
  // An output name the core rejects (non-ASCII, exactly what a CJK
  // user might type) must not be blocked locally: the action stays
  // enabled, the recipe is submitted as declared, and the serve's own
  // rejection surfaces in the build row as page text. No local
  // pre-validation pretending to be the truth.
  test("a name the serve rejects submits anyway and surfaces the serve's error in the row", async ({
    page,
  }) => {
    const service = await startServeFixture();
    const saved: string[] = [];
    try {
      await openWithService(page, service, saved);
      await loadIntoPicker(page, "en", service.baseFont);
      await loadIntoPicker(page, "cjk", service.donorFont);

      // A non-ASCII family name: the core's strict parser rejects it
      // at submit; nothing client-side does.
      await page.locator("input[data-role='font-name']").fill("合金字体");

      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      // The submission really happened (the strict gate answered), and
      // its message — the serve's own words — renders in the row.
      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(panel).toContainText("失败");
      await expect(panel).toContainText("output.family");
      await expect(panel).toContainText("ASCII");
      expect(saved.length).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  test("without a service the synthesize action stays disabled and explains so", async ({
    page,
  }) => {
    collectJsErrors(page, jsErrors);
    await page.goto("/");
    await waitForFontsReady(page);

    const synthesize = page.locator(".topbar [data-role='synthesize']");
    await expect(synthesize).toHaveAttribute("aria-disabled", "true");
    await pointerClick(page, synthesize);
    const notice = page.locator(".synthesize-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("本地");
  });

  test("the minimal path: two REAL catalog fonts picked, no other settings, builds and saves", async ({
    page,
  }) => {    // Real-shape fonts take a real while to graft (~40s on this
    // machine); the suite's 30s default cannot cover the full merge.
    test.setTimeout(180_000);
    // Round 5, owner item 7 — the flagship flow, exactly as an owner
    // runs it: pick JetBrainsMono NF + a CJK family from the catalog
    // rows, touch nothing else, press 合成字体. Real-shape fonts (the
    // same binaries the dev catalog serves), the real recipe the GUI
    // builds (boot zh_cn preset included), the real service.
    const real = realCatalogFontPaths();
    // Ticket #30's boot: the picks come from ROWS, and rows only exist
    // over a CONFIGURED serve catalog — a bare serve over a font dir
    // reports configured:false and lists no families. Build the
    // file:// release site over the real pair (unload.spec's template)
    // and sync it into the serve's catalog cache.
    const site = await buildServeCatalogSite([
      {
        family: "JetBrainsMono",
        faces: [{ file: basename(real.base), fontPath: real.base }],
        manifestEntries: [{ variant: "Nerd Font", file: "JetBrainsMono.zip" }],
      },
      {
        family: "MapleMono",
        faces: [{ file: basename(real.donor), fontPath: real.donor }],
        manifestEntries: [{ variant: "Regular", file: "MapleMono.zip" }],
      },
    ]);
    const service = await spawnServeOverFonts(site.catalogDir, [
      "--catalog-release-origin",
      site.originUri,
      "--catalog-dir",
      site.catalogDir,
      "--manifest",
      site.manifestPath!,
    ]);

    const saved: string[] = [];
    const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
    try {
      const serveUrl = await service.url;
      await page.addInitScript((serve: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = serve;
      }, serveUrl);
      // The page may probe GitHub for stars; keep it hermetic and
      // quiet (a fulfilled count logs nothing).
      await page.route("https://api.github.com/repos/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ stargazers_count: 1234 }),
        }),
      );
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__.saveArtifact = async (
          name: string,
          bytes: Uint8Array,
        ): Promise<{ saved: boolean; path: string | null }> => {
          const b64 = btoa(
            Array.from(bytes, (b) => String.fromCharCode(b)).join(""),
          );
          const path = await window.__fontalloyTestSave(name, b64);
          return path === null ? { saved: false, path: null } : { saved: true, path };
        };
      });
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      // The documents sweep must land before the row clicks: the real
      // pair's fontTools-cold family documents fill AFTER the sync
      // counts settle — a picker opened in between sits rowless
      // (unload.spec's boot contract).
      await page.waitForFunction(
        () => document.documentElement.dataset.catalogSweep === "done",
        undefined,
        { timeout: 120_000 },
      );
      await waitForFontsReady(page);
      await expect(page.locator(".catalog-screen")).toBeHidden({
        timeout: 30_000,
      });

      // The slot split (round 5, item 2): the EN slot lists the NF
      // coding family, the CJK slot the CJK family. Round 9 (owner
      // item 2): rows read the faces' OWN name-table names.
      const [baseName, donorName] = await Promise.all([
        scanMeta(serveUrl, real.base),
        scanMeta(serveUrl, real.donor),
      ]).then((scans) => scans.map((scan) => scan.display));
      await pointerClick(page, page.locator('[data-role="picker-en"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="en"] .kit-fp', { hasText: baseName })
          .first(),
      );
      await pointerClick(page, page.locator('[data-role="picker-cjk"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="cjk"] .kit-fp', { hasText: donorName })
          .first(),
      );
      await waitForFontsReady(page);

      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(
        panel.locator("[data-build-stage]").first(),
      ).toHaveText("完成", { timeout: 60_000 });
      await expect(panel).toContainText("已保存");
      expect(saved.length).toBe(1);

      // The saved artifact parses as the merged font.
      const bytes = readFileSync(saved[0]!);
      expect(bytes[0]).toBe(0x00);
      expect(bytes[1]).toBe(0x01);
      const meta = await scanMeta(serveUrl, saved[0]!);
      expect(meta.family).toBe("ChHsich");
      // JetBrains Mono NF (~4.4k+) and the Maple donor hanzi both present.
      expect(coverageCount(meta.intervals)).toBeGreaterThan(6_000);
      expectSavedFaces(meta, [[400, false]], [0x4e2d, 0xe0b0]);
    } finally {
      await service.dispose();
      await rm(site.root, { recursive: true, force: true });
    }
  });

  // Round 6, owner item 5 — the P0: catalog-picked fonts must submit
  // CATALOG-FAMILY references, not bare file names. The owner's serve
  // (:7777) runs with a manifest over the FETCHED catalog layout
  // (assets/fonts/<Family>/<faces>.ttf + the pinned zips); its /fonts
  // top-level scan does not list the extracted faces, so the old
  // basename matching died with 无法定位字体文件路径. This test builds
  // exactly that layout and proves the flow green end to end.
  //
  // Both styles must come from the served release even when the
  // directory index is empty and the manifest files are elsewhere.
  test("catalog picks submit every verified face with an empty /fonts index", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const real = realCatalogFontPaths();

    // The owner's layout: assets/fonts.manifest.json + LICENSE +
    // per-variant zips and their extracted faces beside them.
    const root = await mkdtemp(resolve(tmpdir(), "fontalloy-catalogref-"));
    const assetsDir = resolve(root, "assets");
    const fontsDir = resolve(assetsDir, "fonts");
    await mkdir(resolve(fontsDir, "JetBrainsMono"), { recursive: true });
    await mkdir(resolve(fontsDir, "MapleMono-NF-CN"), { recursive: true });
    const baseFace = "JetBrainsMonoNerdFont-Regular.ttf";
    const boldFace = "JetBrainsMonoNerdFont-Bold.ttf";
    const donorFace = "MapleMono-NF-CN-Regular.ttf";
    // Round 23: the bold face must carry the SAME name-table family
    // as the real Regular (the base multi-family guard is loud) — the
    // generator names the family and stem to match the real release.
    const [, boldPath] = await generateFamily(
      await mkdtemp(resolve(tmpdir(), "fontalloy-bold-")),
      "JetBrainsMono Nerd Font",
      "JetBrainsMonoNerdFont",
    );
    await copyFile(real.base, resolve(fontsDir, "JetBrainsMono", baseFace));
    await copyFile(boldPath, resolve(fontsDir, "JetBrainsMono", boldFace));
    await copyFile(real.donor, resolve(fontsDir, "MapleMono-NF-CN", donorFace));
    const baseBytes = readFileSync(real.base);
    const boldBytes = readFileSync(boldPath);
    const donorBytes = readFileSync(real.donor);
    const baseZip = makeZip([
      { name: baseFace, data: baseBytes },
      { name: boldFace, data: boldBytes },
    ]);
    const donorZip = makeZip([{ name: donorFace, data: donorBytes }]);
    await writeFile(resolve(fontsDir, "JetBrainsMono.zip"), baseZip);
    await writeFile(resolve(fontsDir, "MapleMono-NF-CN.zip"), donorZip);
    await writeFile(
      resolve(assetsDir, "LICENSE.txt"),
      "Test-only license placeholder.\n",
    );
    const entry = (family: string, variant: string, file: string, sha: string) => ({
      family,
      variant,
      file,
      version: "v3.5.1",
      upstream_url: "file://localhost/catalog",
      sha256: sha,
      license_spdx: "OFL-1.1-no-RFN",
      rfn: false,
      rfn_names: [],
      copyright: null,
      license_file: "LICENSE.txt",
      checksum_source: "self-computed",
    });
    await writeFile(
      resolve(assetsDir, "fonts.manifest.json"),
      JSON.stringify(
        {
          schema: "fontalloy/font-catalog@v1",
          families: [
            entry("JetBrainsMono", "Nerd Font", "JetBrainsMono.zip", sha256hex(baseZip)),
            entry("MapleMono", "NF-CN", "MapleMono-NF-CN.zip", sha256hex(donorZip)),
          ],
        },
        null,
        1,
      ),
    );
    // Round 14: the /fonts scan now descends one level, so a font-dir
    // over this nested layout would list the extracted faces and the
    // picks would resolve through the PATH form (pinned by the sibling
    // test below). This test pins the CATALOG-FAMILY form, so the serve
    // watches an EMPTY local-fonts view — exactly the consumer whose
    // layout the listing cannot see. Ticket #30's boot still needs the
    // ROWS: the fetched layout's own zips double as a file:// release
    // origin the serve syncs into a scratch catalog cache.
    const emptyFontsDir = await mkdtemp(resolve(tmpdir(), "fontalloy-blind-"));
    const catalogCache = await mkdtemp(resolve(tmpdir(), "fontalloy-catcache-"));
    await writeFile(
      resolve(fontsDir, "catalog-release.json"),
      JSON.stringify(
        {
          schema: "fontalloy/catalog-release@v1",
          tag: "font-catalog-e2e",
          origins: [{ id: "primary", base_url: pathToFileURL(fontsDir).href }],
          families: [
            {
              family: "JetBrainsMono",
              zip: "JetBrainsMono.zip",
              sha256: sha256hex(baseZip),
              files: [
                { file: baseFace, sha256: sha256hex(baseBytes) },
                { file: boldFace, sha256: sha256hex(boldBytes) },
              ],
            },
            {
              family: "MapleMono",
              zip: "MapleMono-NF-CN.zip",
              sha256: sha256hex(donorZip),
              files: [{ file: donorFace, sha256: sha256hex(donorBytes) }],
            },
          ],
        },
        null,
        1,
      ) + "\n",
    );
    const service = await spawnServeOverFonts(emptyFontsDir, [
      "--manifest",
      resolve(assetsDir, "fonts.manifest.json"),
      "--catalog-release-origin",
      pathToFileURL(fontsDir).href,
      "--catalog-dir",
      catalogCache,
    ]);

    const saved: string[] = [];
    const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
    try {
      // The catalog release names the manifest variants (round 6), so
      // the GUI can emit {family, variant} references. The base family
      // carries BOTH faces of its cut (round 12) — the GUI registers
      // the set, the recipe preserves the exact members.
      const serveUrl = await service.url;
      await page.addInitScript((serve: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = serve;
      }, serveUrl);
      await page.route("https://api.github.com/repos/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ stargazers_count: 1234 }),
        }),
      );
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__.saveArtifact = async (
          name: string,
          bytes: Uint8Array,
        ): Promise<{ saved: boolean; path: string | null }> => {
          const b64 = btoa(
            Array.from(bytes, (b) => String.fromCharCode(b)).join(""),
          );
          const path = await window.__fontalloyTestSave(name, b64);
          return path === null ? { saved: false, path: null } : { saved: true, path };
        };
      });
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      // The documents sweep must land before the row clicks: the real
      // pair's fontTools-cold family documents fill AFTER the sync
      // counts settle — a picker opened in between sits rowless
      // (unload.spec's boot contract).
      await page.waitForFunction(
        () => document.documentElement.dataset.catalogSweep === "done",
        undefined,
        { timeout: 120_000 },
      );
      await waitForFontsReady(page);
      await expect(page.locator(".catalog-screen")).toBeHidden({
        timeout: 30_000,
      });

      // Round 9 (owner item 2): rows read the faces' own names.
      const [baseName2, donorName2] = await Promise.all([
        scanMeta(serveUrl, real.base),
        scanMeta(serveUrl, real.donor),
      ]).then((scans) => scans.map((scan) => scan.display));
      await pointerClick(page, page.locator('[data-role="picker-en"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="en"] .kit-fp', { hasText: baseName2 })
          .first(),
      );
      await pointerClick(page, page.locator('[data-role="picker-cjk"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="cjk"] .kit-fp', { hasText: donorName2 })
          .first(),
      );
      await waitForFontsReady(page);

      // The exact base and donor picks are independent of the directory index.
      const bodyPromise = page
        .waitForRequest(
          (request) =>
            request.method() === "POST" &&
            new URL(request.url()).pathname.endsWith("/builds"),
        )
        .then((request) => request.postDataJSON() as Record<string, unknown>);
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);
      const body = await bodyPromise;
      expect(body.base).toEqual({
        faces: [
          { path: resolve(catalogCache, "JetBrainsMono", baseFace), face: 0 },
          { path: resolve(catalogCache, "JetBrainsMono", boldFace), face: 0 },
        ],
      });
      expect(body.donors).toEqual([{
        faces: [{ path: resolve(catalogCache, "MapleMono-NF-CN", donorFace), face: 0 }],
      }]);
      expect(body.output).toEqual({ format: "ttc", family: "ChHsich" });

      // Unload the base before the real service returns. The finished
      // report still belongs to the pair selected at submission.
      await pointerClick(page, page.locator('[data-role="picker-en"] .kit-hd'));
      const selectedBase = page.locator('[data-picker-popup="en"] .kit-fp', { hasText: baseName2 }).first();
      await expect(selectedBase.locator(".kit-chk")).toHaveCount(1);
      await pointerClick(page, selectedBase);
      await expect(page.locator('[data-pair="base"]')).toBeHidden();

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel).toBeVisible();
      await expect(
        panel.locator("[data-build-stage]").first(),
      ).toHaveText("完成", { timeout: 120_000 });
      await expect(panel).toContainText("已保存");
      expect(saved.length).toBe(1);

      // The report lists the family's whole weight matrix (round 12):
      // Bold's 700 upright and the Regular cut's 400 upright, each
      // nearest-matched — round 16 renders them as one ROW per weight
      // with the single source stated once above.
      const disclosure = panel.locator(".report-details > summary");
      await pointerClick(page, disclosure);
      const weightSection = panel
        .locator(".report-section")
        .filter({ hasText: "字重档位" });
      await expect(weightSection).toBeVisible();
      // The staged T12 donor's own name-table family (「Maple Mono NF
      // CN」) names the sentence — the same donor swap countertruth's
      // conversion accepted.
      await expect(weightSection).toContainText("2 档全部取自 Maple Mono NF CN");
      const names = panel.locator(".report-section").filter({ hasText: "来源字体" });
      await expect(names.locator(".report-fact-label")).toHaveText([baseName2!, donorName2!]);
      await expect(panel).toContainText("首个字面 400 常规");
      await expect(
        weightSection
          .locator('[data-role="report-tag"]')
          .filter({ hasText: "自动取最近" }),
      ).toHaveCount(1);
      const weightGrid = weightSection.locator(".report-mtable");
      expect(
        await weightGrid.locator("tbody tr th").allTextContents(),
      ).toEqual(["400", "700"]);
      expect(
        await weightGrid.locator("tbody td").allTextContents(),
      ).toEqual(["✓", "无", "中文 400", "无"]);

      // Both weights must include Han and the Nerd Font powerline glyph.
      const savedPath = saved[0]!;
      expect(savedPath.endsWith("ChHsich.ttc")).toBe(true);
      const bytes = readFileSync(savedPath);
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("ttcf");
      const meta = await scanMeta(serveUrl, savedPath);
      expect(meta.family).toBe("ChHsich");
      expectSavedFaces(meta, [[400, false], [700, false]], [0x4e2d, 0xe0b0]);
    } finally {
      await service.dispose();
    }
  });

  // The index and release cache contain identically named files. Only
  // the latter are the faces the user actually previewed.
  test("a matching /fonts basename does not divert the pick from the verified cache", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const real = realCatalogFontPaths();

    // The owner's fetched layout, watched by /fonts: the zips' faces
    // extracted one level down, exactly what the round-14 scan lists.
    const root = await mkdtemp(resolve(tmpdir(), "fontalloy-pathpat-"));
    const assetsDir = resolve(root, "assets");
    const fontsDir = resolve(assetsDir, "fonts");
    await mkdir(resolve(fontsDir, "JetBrainsMono"), { recursive: true });
    await mkdir(resolve(fontsDir, "MapleMono-NF-CN"), { recursive: true });
    const baseFace = "JetBrainsMonoNerdFont-Regular.ttf";
    const boldFace = "JetBrainsMonoNerdFont-Bold.ttf";
    const donorFace = "MapleMono-NF-CN-Regular.ttf";
    // Round 23: the bold face must carry the SAME name-table family
    // as the real Regular (the base multi-family guard is loud) — the
    // generator names the family and stem to match the real release.
    const [, boldPath] = await generateFamily(
      await mkdtemp(resolve(tmpdir(), "fontalloy-bold-")),
      "JetBrainsMono Nerd Font",
      "JetBrainsMonoNerdFont",
    );
    await copyFile(real.base, resolve(fontsDir, "JetBrainsMono", baseFace));
    await copyFile(boldPath, resolve(fontsDir, "JetBrainsMono", boldFace));
    await copyFile(real.donor, resolve(fontsDir, "MapleMono-NF-CN", donorFace));
    const baseZip = makeZip([
      {
        name: baseFace,
        data: readFileSync(resolve(fontsDir, "JetBrainsMono", baseFace)),
      },
      {
        name: boldFace,
        data: readFileSync(resolve(fontsDir, "JetBrainsMono", boldFace)),
      },
    ]);
    const donorZip = makeZip([
      {
        name: donorFace,
        data: readFileSync(resolve(fontsDir, "MapleMono-NF-CN", donorFace)),
      },
    ]);
    await writeFile(resolve(fontsDir, "JetBrainsMono.zip"), baseZip);
    await writeFile(resolve(fontsDir, "MapleMono-NF-CN.zip"), donorZip);
    await writeFile(
      resolve(assetsDir, "LICENSE.txt"),
      "Test-only license placeholder.\n",
    );
    const entry = (family: string, variant: string, file: string, sha: string) => ({
      family,
      variant,
      file,
      version: "v3.5.1",
      upstream_url: "file://localhost/catalog",
      sha256: sha,
      license_spdx: "OFL-1.1-no-RFN",
      rfn: false,
      rfn_names: [],
      copyright: null,
      license_file: "LICENSE.txt",
      checksum_source: "self-computed",
    });
    await writeFile(
      resolve(assetsDir, "fonts.manifest.json"),
      JSON.stringify(
        {
          schema: "fontalloy/font-catalog@v1",
          families: [
            entry("JetBrainsMono", "Nerd Font", "JetBrainsMono.zip", sha256hex(baseZip)),
            entry("MapleMono", "NF-CN", "MapleMono-NF-CN.zip", sha256hex(donorZip)),
          ],
        },
        null,
        1,
      ),
    );
    // Ticket #30's boot: the ROWS come from the serve's configured
    // catalog (a manifest-only serve lists none) — the fetched
    // layout's own zips double as the file:// release origin, synced
    // into a scratch cache, while /fonts keeps watching this nested
    // layout so the picks resolve through the PATH form (the pin).
    const catalogCache = await mkdtemp(resolve(tmpdir(), "fontalloy-catcache-"));
    await writeFile(
      resolve(fontsDir, "catalog-release.json"),
      JSON.stringify(
        {
          schema: "fontalloy/catalog-release@v1",
          tag: "font-catalog-e2e",
          origins: [{ id: "primary", base_url: pathToFileURL(fontsDir).href }],
          families: [
            {
              family: "JetBrainsMono",
              zip: "JetBrainsMono.zip",
              sha256: sha256hex(baseZip),
              files: [
                { file: baseFace, sha256: sha256hex(readFileSync(real.base)) },
                { file: boldFace, sha256: sha256hex(readFileSync(boldPath)) },
              ],
            },
            {
              family: "MapleMono",
              zip: "MapleMono-NF-CN.zip",
              sha256: sha256hex(donorZip),
              files: [
                { file: donorFace, sha256: sha256hex(readFileSync(real.donor)) },
              ],
            },
          ],
        },
        null,
        1,
      ) + "\n",
    );
    const service = await spawnServeOverFonts(fontsDir, [
      "--manifest",
      resolve(assetsDir, "fonts.manifest.json"),
      "--catalog-release-origin",
      pathToFileURL(fontsDir).href,
      "--catalog-dir",
      catalogCache,
    ]);

    const saved: string[] = [];
    const saveDir = await mkdtemp(resolve(tmpdir(), "fontalloy-save-"));
    const captureBody = (): Promise<Record<string, unknown>> =>
      page
        .waitForRequest(
          (request) =>
            request.method() === "POST" &&
            new URL(request.url()).pathname.endsWith("/builds"),
        )
        .then((request) => request.postDataJSON() as Record<string, unknown>);
    try {
      const serveUrl = await service.url;
      await page.addInitScript((serve: string) => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__ ??= {};
        config.__FONTALLOY_CONFIG__.serveUrl = serve;
      }, serveUrl);
      await page.route("https://api.github.com/repos/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ stargazers_count: 1234 }),
        }),
      );
      await page.exposeFunction(
        "__fontalloyTestSave",
        async (name: string, bytesB64: string): Promise<string | null> => {
          const bytes = Buffer.from(bytesB64, "base64");
          const target = resolve(saveDir, name);
          await writeFile(target, bytes);
          saved.push(target);
          return target;
        },
      );
      await page.addInitScript(() => {
        const config = window as unknown as {
          __FONTALLOY_CONFIG__: Record<string, unknown>;
        };
        config.__FONTALLOY_CONFIG__.saveArtifact = async (
          name: string,
          bytes: Uint8Array,
        ): Promise<{ saved: boolean; path: string | null }> => {
          const b64 = btoa(
            Array.from(bytes, (b) => String.fromCharCode(b)).join(""),
          );
          const path = await window.__fontalloyTestSave(name, b64);
          return path === null ? { saved: false, path: null } : { saved: true, path };
        };
      });
      collectJsErrors(page, jsErrors);
      await page.goto("/");
      // The documents sweep must land before the row clicks: the real
      // pair's fontTools-cold family documents fill AFTER the sync
      // counts settle — a picker opened in between sits rowless
      // (unload.spec's boot contract).
      await page.waitForFunction(
        () => document.documentElement.dataset.catalogSweep === "done",
        undefined,
        { timeout: 120_000 },
      );
      await waitForFontsReady(page);
      await expect(page.locator(".catalog-screen")).toBeHidden({
        timeout: 30_000,
      });

      const [baseName, donorName] = await Promise.all([
        scanMeta(serveUrl, real.base),
        scanMeta(serveUrl, real.donor),
      ]).then((scans) => scans.map((scan) => scan.display));
      await pointerClick(page, page.locator('[data-role="picker-en"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="en"] .kit-fp', { hasText: baseName })
          .first(),
      );
      await pointerClick(page, page.locator('[data-role="picker-cjk"] .kit-hd'));
      await pointerClick(
        page,
        page
          .locator('[data-picker-popup="cjk"] .kit-fp', { hasText: donorName })
          .first(),
      );
      await waitForFontsReady(page);

      // Both members survive the pick, so the result is a collection.
      const bodyPromise = captureBody();
      const synthesize = page.locator(".topbar [data-role='synthesize']");
      await expect(synthesize).toHaveAttribute("aria-disabled", "false");
      await pointerClick(page, synthesize);
      const body = await bodyPromise;
      expect(body.base).toEqual({
        faces: [
          { path: resolve(catalogCache, "JetBrainsMono", baseFace), face: 0 },
          { path: resolve(catalogCache, "JetBrainsMono", boldFace), face: 0 },
        ],
      });
      expect(body.donors).toEqual([{
        faces: [{ path: resolve(catalogCache, "MapleMono-NF-CN", donorFace), face: 0 }],
      }]);
      expect(body.output).toEqual({ format: "ttc", family: "ChHsich" });

      const panel = page.locator('[data-testid="build-panel"]');
      await expect(panel.locator("[data-build-stage]").first()).toHaveText(
        "完成",
        { timeout: 120_000 },
      );

      // Donor mode follows the donor's sole weight, 400.
      const weightRow = page.locator(
        ".settings-rows [data-setting='weightMode']",
      );
      await pointerClick(page, weightRow.locator(".kit-csel"));
      await expect(weightRow.locator(".kit-csel-pk")).toBeVisible();
      await pointerClick(
        page,
        weightRow.locator(".kit-cso[data-value='donor']"),
      );
      await expect(weightRow.locator(".kit-csel")).toContainText(
        "仅保留中文字体提供的字重",
      );
      const modeBodyPromise = captureBody();
      await pointerClick(page, synthesize);
      const modeBody = await modeBodyPromise;
      expect(modeBody.base).toEqual(body.base);
      expect(modeBody.weight_mode).toBe("donor");
      expect(modeBody.output).toMatchObject({ format: "ttf" });
      await expect(
        panel.locator("[data-build-stage]").last(),
      ).toHaveText("完成", { timeout: 120_000 });

      // The narrowed build's report keeps exactly the shared slot.
      const rows = panel.locator(".build-row");
      await expect(rows.last()).toContainText("已保存");
      await pointerClick(page, rows.last().locator(".report-details > summary"));
      const weightSection = rows
        .last()
        .locator(".report-section")
        .filter({ hasText: "字重档位" });
      await expect(weightSection).toBeVisible();
      // Round 16: the narrowed single-slot build renders one weight row.
      const singleGrid = weightSection.locator(".report-mtable");
      expect(
        await singleGrid.locator("tbody tr th").allTextContents(),
      ).toEqual(["400"]);
      expect(
        await singleGrid.locator("tbody td").allTextContents(),
      ).toEqual(["✓", "无"]);
    } finally {
      await service.dispose();
    }
  });
});
