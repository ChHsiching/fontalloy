// Compare two verified catalog families to a fresh session with only
// the saved TTC. The Latin pair has two weights. The CJK donor has one
// weight and different line metrics. Check source selection, heading
// widths and the layout the browser actually gives the mixed lines.
import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pointerClick, waitForFontsReady } from "./helpers";
import { spawnServeOverFonts } from "./serve";
import {
  buildServeCatalogSite,
  type ServeCatalogSite,
} from "./catalog-serve-site";

test.setTimeout(300_000);

/** The scene text's character ranges the fixtures must really cover. */
const LATIN_RANGE: [number, number] = [0x20, 0x7e];
const CJK_RANGES: [number, number][] = [
  [0x2e80, 0x9fff],
  [0xf900, 0xfaff],
  [0xff00, 0xffef],
];

/**
 * Generate the parity fixtures (one python run, temp dir only):
 * - SceneParityMono: the EN-side family with a REAL weight matrix
 *   (Regular 400 + Bold 700, shared name-table family);
 * - LXGWWenKai: the CJK-side single-weight donor family (the curated
 *   group row's Regular cut), covering the scene's CJK text.
 */
async function generateParityFixtures(
  outdir: string,
): Promise<{ monoRegular: string; monoBold: string; kai: string }> {
  const script = `
import sys
from pathlib import Path
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

out = Path(sys.argv[1])

def box(x0, y0, x1, y1):
    pen = TTGlyphPen(None)
    pen.moveTo((x0, y0)); pen.lineTo((x1, y0)); pen.lineTo((x1, y1)); pen.lineTo((x0, y1)); pen.closePath()
    return pen.glyph()

def build(path, family, style, weight, ranges):
    glyphs = {".notdef": box(0, 0, 500, 700)}
    metrics = {".notdef": (600, 40)}
    cmap = {}
    for start, end in ranges:
        for cp in range(start, end + 1):
            name = "uni%04X" % cp
            width = 820 if weight == 700 else 600
            glyphs[name] = box(40, 0, width - 40, 700)
            metrics[name] = (width, 40)
            cmap[cp] = name
    b = FontBuilder(unitsPerEm=1000, isTTF=True)
    b.setupGlyphOrder(list(glyphs))
    b.setupCharacterMap(cmap)
    b.setupGlyf(glyphs)
    b.setupHorizontalMetrics(metrics)
    # Same ink, different line metrics. A real browser sizes its line
    # boxes from these even when every span has identical CSS leading.
    asc, desc = (1210, 100) if family == "Scene Parity Kai" else (800, 200)
    b.setupHorizontalHeader(ascent=asc, descent=-desc)
    b.setupOS2(sTypoAscender=asc, sTypoDescender=-desc, usWinAscent=asc,
               usWinDescent=desc, usWeightClass=weight)
    b.setupNameTable({"familyName": family, "styleName": style})
    b.setupPost()
    b.setupHead()
    b.save(path)

latin = [(${LATIN_RANGE[0]}, ${LATIN_RANGE[1]})]
cjk = [${CJK_RANGES.map(([a, b]) => `(${a}, ${b})`).join(", ")}]
build(out / "SceneParityMono-Regular.ttf", "Scene Parity Mono", "Regular", 400, latin)
# The title's first Han character exists in the base's bold face only.
build(out / "SceneParityMono-Bold.ttf", "Scene Parity Mono", "Bold", 700, latin + [(0x4F7F, 0x4F7F)])
build(out / "LXGWWenKai-Regular.ttf", "Scene Parity Kai", "Regular", 400, latin + cjk)
print("ok")
`;
  await mkdir(outdir, { recursive: true });
  const scriptPath = resolve(outdir, "_gen_parity.py");
  await writeFile(scriptPath, script, "utf8");
  const python = process.env.FONTALLOY_PYTHON ?? "python";
  await new Promise<void>((resolvePromise, rejectPromise) => {
    execFile(python, [scriptPath, outdir], { cwd: outdir, windowsHide: true }, (err, _so, stderr) => {
      if (err) rejectPromise(new Error(`${python}: ${err}\n${stderr}`));
      else resolvePromise();
    });
  });
  return {
    monoRegular: resolve(outdir, "SceneParityMono-Regular.ttf"),
    monoBold: resolve(outdir, "SceneParityMono-Bold.ttf"),
    kai: resolve(outdir, "LXGWWenKai-Regular.ttf"),
  };
}

async function pickCatalogRow(
  page: import("@playwright/test").Page,
  role: "en" | "cjk",
  name: string,
) {
  await pointerClick(page, page.locator(`[data-role="picker-${role}"] .kit-hd`));
  const popup = page.locator(`[data-picker-popup="${role}"]`);
  await popup.locator(".kit-fp", { hasText: name }).first().click();
  await expect(popup).toBeHidden({ timeout: 60_000 });
}

async function loadViaPath(page: import("@playwright/test").Page, path: string, role: "en" | "cjk") {
  await pointerClick(page, page.locator(`[data-role="picker-${role}"] .kit-hd`));
  const popup = page.locator(`[data-picker-popup="${role}"]`);
  const input = popup.locator("input[data-role='font-path']");
  await input.fill(path);
  await input.press("Enter");
  await expect(popup).toBeHidden({ timeout: 120_000 });
}

async function measure(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const term = document.querySelector<HTMLElement>(".kit-term")!;
    // An empty inline block sits on the actual baseline. Text ranges
    // measure the ink box of each run and cannot tell us the line pitch.
    const lines = [13, 36].map((size) => {
      const probe = term.cloneNode(true) as HTMLElement;
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font-size:${size}px`;
      const anchors = [...probe.querySelectorAll("br")].map((br) => {
        const marker = document.createElement("i");
        marker.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
        br.before(marker);
        return marker;
      });
      term.after(probe);
      const { top, height } = probe.getBoundingClientRect();
      const baselines = anchors.map((marker) => marker.getBoundingClientRect().top - top);
      probe.remove();
      return { height, baselines };
    });

    const spanOf = (re: RegExp, scope: string): HTMLElement | undefined =>
      [...document.querySelectorAll<HTMLElement>(`${scope} span`)].find((s) =>
        re.test(s.textContent ?? ""),
      );
    const cjkSpan = spanOf(/[\u4E00-\u9FFF]/, ".kit-term");
    const latinSpan = spanOf(/[A-Za-z]/, ".kit-term");
    // Use DOM styles here so synthetic browser weights cannot pass as
    // real faces. The heading width probe checks distinct source ink.
    const probe = (el?: HTMLElement): Record<string, string> =>
      el
        ? {
            fontSize: getComputedStyle(el).fontSize,
            fontWeight: getComputedStyle(el).fontWeight,
            synthesis: getComputedStyle(el).fontSynthesis,
          }
        : {};
    const spanStyles = { cjk: probe(cjkSpan), latin: probe(latinSpan) };
    const cjkFamily = cjkSpan ? cjkSpan.style.fontFamily : "";
    const latinFamily = latinSpan ? latinSpan.style.fontFamily : "";
    const facesOf = (stack: string): string[] => {
      const m = /"?([^",]+)"?/.exec(stack);
      const family = m ? m[1]!.trim() : "";
      return [
        ...new Set(
          [...document.fonts]
            .filter((f) => f.family === family)
            .map((f) => {
              const w =
                f.weight === "normal"
                  ? "400"
                  : f.weight === "bold"
                    ? "700"
                    : f.weight;
              return `${w}${f.style === "italic" ? "i" : ""}`;
            }),
        ),
      ].sort();
    };
    return {
      lines,
      spanStyles,
      cjkFamily,
      latinFamily,
      cjkFaces: facesOf(cjkFamily),
      latinFaces: facesOf(latinFamily),
    };
  });
}

test("scene parity v2: catalog picks vs synthesized output", async ({ page }) => {
  const root = await mkdtemp(resolve(tmpdir(), "fontalloy-parity-"));
  const gen = await generateParityFixtures(resolve(root, "gen"));
  const site: ServeCatalogSite = await buildServeCatalogSite([
    {
      family: "SceneParityMono",
      faces: [
        { file: "SceneParityMono-Regular.ttf", fontPath: gen.monoRegular },
        { file: "SceneParityMono-Bold.ttf", fontPath: gen.monoBold },
      ],
    },
    {
      family: "LXGWWenKai",
      faces: [{ file: "LXGWWenKai-Regular.ttf", fontPath: gen.kai }],
      manifestEntries: [{ variant: "Regular", file: "LXGWWenKai.zip" }],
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
  try {
    const serviceUrl = await service.url;

    // The build: the base family's whole weight matrix (the family-cut
    // pattern), the single-weight donor — the shape that exposed the
    // round-28 defect.
    const submitted = await fetch(`${serviceUrl}/builds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        base: {
          path: gen.monoRegular,
          pattern: "SceneParityMono-*.ttf",
        },
        donors: [{ path: gen.kai }],
        output: { family: "sceneparityv2", format: "ttc" },
      }),
    });
    expect(submitted.status).toBe(202);
    const { href } = (await submitted.json()) as { href: string };
    let build: Record<string, unknown> = {};
    for (let i = 0; i < 240; i++) {
      await page.waitForTimeout(1000);
      const doc = (await (await fetch(`${serviceUrl}${href}`)).json()) as Record<
        string,
        unknown
      >;
      build = doc;
      if (String(doc.status) !== "running" && String(doc.status) !== "queued") break;
    }
    expect(build.status, JSON.stringify(build)).toBe("done");
    const report = (await (await fetch(`${serviceUrl}${href}/report`)).json()) as {
      output: { faces: { weight: number; subfamily: string }[] };
    };
    const reportWeights = report.output.faces
      .map((face) => face.weight)
      .sort((a, b) => a - b);
    expect(reportWeights).toEqual([400, 700]);
    const artifact = resolve(root, "parity-single.ttc");
    const fontResponse = await fetch(`${serviceUrl}${href}/font`);
    await writeFile(artifact, Buffer.from(await fontResponse.arrayBuffer()));

    // The merged artifact reaches the page through the readFontPath
    // seam — the PATHS-ONLY shape (ticket #34: no bytes cross the
    // seam; the serve's local-font scan reads the real artifact file
    // off the same absolute path, exactly like localload's seam).
    await page.exposeFunction(
      "__fontalloyTestReadFontPath",
      async (path: string): Promise<{ isDirectory: boolean; paths: string[] }> => {
        const info = await stat(path);
        if (!info.isFile()) throw new Error(`not a file: ${path}`);
        return { isDirectory: false, paths: [path] };
      },
    );
    await page.addInitScript((serve: string) => {
      const w = window as unknown as { __FONTALLOY_CONFIG__?: Record<string, unknown> };
      w.__FONTALLOY_CONFIG__ ??= {};
      w.__FONTALLOY_CONFIG__.serveUrl = serve;
      w.__FONTALLOY_CONFIG__.readFontPath = async (path: string) =>
        (
          window as unknown as {
            __fontalloyTestReadFontPath: (
              p: string,
            ) => Promise<{ isDirectory: boolean; paths: string[] }>;
          }
        ).__fontalloyTestReadFontPath(path);
    }, serviceUrl);
    await page.goto("/");
    await waitForFontsReady(page);
    await expect(page.locator(".catalog-screen")).toBeHidden({ timeout: 60_000 });
    await expect
      .poll(
        () =>
          page.evaluate(
            () => document.documentElement.dataset.catalogSweep ?? "running",
          ),
        { timeout: 120_000 },
      )
      .toBe("done");

    await pointerClick(
      page,
      page.locator(".kit-modebar .kit-mseg button[data-value='scene']"),
    );
    await page
      .locator(".content-stage[data-mode='scene'] .kit-term")
      .first()
      .waitFor({ timeout: 30_000 });

    // PRE: catalog picks — the multi-face base by URL (its whole
    // weight matrix registers), the single-weight donor by its row.
    await pickCatalogRow(page, "en", "Scene Parity Mono");
    // The WenKai manifest families collapse into ONE curated group
    // row, and the fixture catalog carries only the Regular cut of
    // only one member — a single-cut row renders NO variant chips
    // (picker.ts lists chips only for more than one cut), so the ROW
    // click is the pick: it resolves the group's one cut exactly like
    // the member chip would, and the popup closes on completion.
    await pickCatalogRow(page, "cjk", "Scene Parity Kai");
    await expect(page.locator('[data-role="picker-cjk"] .kit-hd .kit-hdc b')).toContainText(
      "Scene Parity Kai",
      { timeout: 30_000 },
    );
    await waitForFontsReady(page);
    // The resolve document must LAND before measuring: the scene
    // spans resolve through it (a URL pick carries no client-side
    // cmap, so the serve's own answer is what renders the preview).
    // The base-only resolve lands first (latin spans); measuring may
    // start only once the BOTH-PICKS resolve lands — a CJK span
    // carrying the donor (its css key = the manifest family id,
    // ticket #32) is that signal. Spans without doc entries fall to
    // the system tail by design.
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const spans = [
              ...document.querySelectorAll<HTMLElement>(".kit-term span"),
            ];
            const latin = spans.some((el) =>
              /SceneParityMono/.test(el.style.fontFamily),
            );
            const cjk = spans.some((el) =>
              /LXGWWenKai/.test(el.style.fontFamily),
            );
            return latin && cjk;
          }),
        { timeout: 30_000 },
      )
      .toBe(true);
    const title = (cp: string) => page.locator(`.kit-doc h2 span[data-cp~="${cp}"]`).first();
    const titleWidth = (cp: string) => title(cp).evaluate(async (el, cp) => {
      const ch = String.fromCodePoint(Number.parseInt(cp.slice(2), 16));
      if (!el.textContent?.includes(ch)) throw new Error(`Missing ${cp} in title`);
      const { fontWeight, fontFamily, fontStyle } = getComputedStyle(el);
      const font = `${fontStyle} ${fontWeight} 100px ${fontFamily}`;
      await document.fonts.load(font, ch);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.font = font;
      return Math.round(ctx.measureText(ch).width);
    }, cp);
    await expect(title("U+4F7F")).toHaveAttribute("data-winner", "base");
    await expect(title("U+7528")).toHaveAttribute("data-winner", "donor-0");
    expect(await titleWidth("U+4F7F")).toBe(82);
    expect(await titleWidth("U+7528")).toBe(60);
    const pre = await measure(page);

    // Start with empty picks. The English source must not rescue any
    // missing or incorrectly selected glyph in the saved collection.
    await page.reload();
    await expect(page.locator(".catalog-screen")).toBeHidden({ timeout: 60_000 });
    await waitForFontsReady(page);
    await loadViaPath(page, artifact, "cjk");
    await pointerClick(page, page.locator(".kit-modebar .kit-mseg button[data-value='scene']"));
    await expect(title("U+4F7F")).toHaveAttribute("data-winner", "donor-0");
    await expect(title("U+0046")).toHaveAttribute("data-winner", "donor-0");
    await waitForFontsReady(page);
    expect(await titleWidth("U+4F7F")).toBe(82);
    expect(await titleWidth("U+7528")).toBe(60);
    const post = await measure(page);

    // This scene deliberately disables synthetic styles.
    expect(pre.spanStyles.cjk?.synthesis).toBe("none");
    expect(post.spanStyles.cjk?.synthesis).toBe("none");
    // The physical baselines and total height must survive reimport.
    expect(pre.lines[0]!.baselines.length).toBeGreaterThan(10);
    expect(pre.lines).toEqual(post.lines);
    // The output has both weights even with a single-weight donor.
    expect(pre.cjkFaces).toEqual(["400"]);
    expect(pre.latinFaces).toEqual(["400", "700"]);
    expect(post.cjkFaces).toEqual(["400", "700"]);
    expect(post.cjkFamily).toContain("sceneparityv2");
    expect(post.latinFamily).toEqual(post.cjkFamily);
  } finally {
    await service.dispose();
    await rm(site.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
