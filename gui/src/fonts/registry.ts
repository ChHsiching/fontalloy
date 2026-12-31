import { store, type LoadedFont } from "../state";
import { readConfig } from "../platform/config";
import { cssFamily } from "../kit/pickerPopup";
import type { SceneKind } from "../kit/sceneCard";
import type { PrecedenceRun, PreviewFace } from "../service/client";

/**
 * The user-facing name of a registered font (round 9, owner item 2):
 * the name-table strings the SERVE's scan read, verbatim — never a
 * curated or constructed display name. The record's own `names.display`
 * (built from the document's identity fields) is what every surface
 * reads, falling back to the metadata family.
 */
export function fontDisplayName(font: LoadedFont): string {
  return font.names?.display ?? font.family;
}

/** Family names identify typography, not files. Keep two picks with the
 * same name independent, including a replacement still being loaded. */
export function availableCssFamily(name: string): string {
  const taken = new Set([
    ...store.get().fonts.map((font) => font.cssFamily.toLowerCase()),
    ...[...document.fonts].map((face) => reportedFamily(face).toLowerCase()),
  ]);
  let key = name;
  for (let n = 2; taken.has(key.toLowerCase()); n++) key = `${name} FA${n}`;
  return key;
}

/** One catalog/local/system face to register by URL: href + its slot. */
export interface CatalogFaceUrl {
  /** The serve's absolute face URL (streamed bytes, cache headers). */
  url: string;
  /** Allow a losslessly compressed transfer of the same catalog face. */
  preferWoff?: boolean;
  /** The face's OS/2 weight, as the family document reports it. */
  weight: number;
  style: "normal" | "italic";
}

// WebKitGTK can return a new JS wrapper for a face that is still in
// document.fonts. Track its URL by the unique CSS family and slot. No
// FontFace or font bytes need to stay reachable through this registry.
type Source = CatalogFaceUrl & { failed?: boolean };
const sources = new Map<string, Source[]>();

function urlFace(family: string, source: CatalogFaceUrl): FontFace {
  // Browsers can retain the encoded resource alongside the decoded face.
  // Keep the original as a CSS fallback if conversion or decoding fails.
  // A graft has its own raster settings and must never fall back to raw ink.
  const url = new URL(source.url);
  const packed = source.preferWoff && !url.searchParams.has("graft");
  if (packed) url.searchParams.set("webfont", "woff");
  const fallback = packed ? `, url(${JSON.stringify(source.url)})` : "";
  return new FontFace(family, `url(${JSON.stringify(url.href)})${fallback}`, {
    weight: String(source.weight),
    style: source.style,
  });
}

function attachSource(family: string, source: Source, retry = true): void {
  const entry = urlFace(family, source);
  document.fonts.add(entry);
  // The default face is validated before selection. Other weights can
  // fail much later, for example when a heading first requests Bold.
  // Replacing the failed object lets CSS request it once more on demand.
  void entry.loaded.catch(() => {
    if (!document.fonts.has(entry)) return;
    if (retry && Object.values(store.get().selected).includes(family)) {
      document.fonts.delete(entry);
      attachSource(family, source, false);
    } else {
      source.failed = true;
    }
  });
}

export function failedSource(family: string): CatalogFaceUrl | undefined {
  return sources.get(family)?.find(source => source.failed);
}

/**
 * Register a family's faces as URL FontFaces (ticket #32, the MEMORY
 * RED LINE): one FontFace per (weight, style) slot winner, each
 * carrying its descriptor and a `url(...)` source — the page holds NO
 * bytes; the browser fetches a face only when something actually
 * renders in that weight/style (lazy per used descriptor). Nothing is
 * awaited: load errors surface at use time, exactly like the preview
 * subsets' own lazy faces. This is the ONLY FontFace construction left
 * in the frontend (ticket #36: the byte fallback died with the upload
 * endpoint; the conformance guard pins a zero non-URL budget).
 *
 * The eviction counterpart is {@link evictCssFamily}.
 */
export function registerCatalogUrlFaces(
  cssFamily: string,
  faces: readonly CatalogFaceUrl[],
): void {
  // A local file group registers one slot at a time.
  const slots = sources.get(cssFamily) ?? [];
  for (const face of faces) {
    const source = { ...face };
    slots.push(source);
    attachSource(cssFamily, source);
  }
  sources.set(cssFamily, slots);
}

export type PreviewSurface = "grid" | SceneKind;

export interface PreviewBinding {
  family: string;
  /** A single selected face limited to its winning codepoints. */
  priorityFamily?: string;
  include?: (cp: number, surface: PreviewSurface) => void;
  dispose(): void;
}

// The picker and a font opened alone always use the original face. The
// paired view can fall back to it while the derived URL is loading.
function bindPreview(
  owner: string, source: CatalogFaceUrl, subset: boolean, onFailure: () => void,
  scope?: PrecedenceRun[],
): PreviewBinding {
  const name = availableCssFamily(`${owner} Preview ${++previewId}`);
  const family = `${cssFamily(name)},${cssFamily(owner)}`;
  const priorityFamily = scope ? cssFamily(name) : undefined;
  const register = (entry: FontFace) => {
    entry.display = "swap";
    document.fonts.add(entry);
    // A disposed face can reject after a new pick or page has landed.
    void entry.loaded.catch(() => {
      if (document.fonts.has(entry)) onFailure();
    });
  };
  if (!subset) {
    const entry = urlFace(name, source);
    // Full faces also need a scope mask when they precede the base.
    if (scope) {
      entry.unicodeRange = scope.map(({ start, end }) =>
        `U+${start.toString(16)}-${end.toString(16)}`,
      ).join(",");
    }
    register(entry);
    return { family, priorityFamily, dispose: () => document.fonts.delete(entry) };
  }

  // A page and the scene cards update independently. Cards using the
  // same face share one worker request, capped at 2048 codepoints.
  type Group = "grid" | "scenes";
  interface Part {
    entries: FontFace[];
    chars: Set<number>;
    latest?: Set<number>;
  }
  const parts = new Map<Group, Part>();
  const cards = new Map<PreviewSurface, Set<number>>();
  const pending = new Map<PreviewSurface, Set<number>>();
  const flush = async (group: Group, chars: Set<number>) => {
    const prior = parts.get(group);
    if (prior) {
      prior.latest = chars;
      if ([...chars].every(cp => prior.chars.has(cp))) return;
      // Coalesce rapid typing or paging while a conversion is running.
      const loading = prior.entries.filter(entry => entry.status === "loading");
      if (loading.length) {
        await Promise.allSettled(loading.map(entry => entry.loaded));
        if (parts.get(group) !== prior || prior.latest !== chars) return;
      }
      for (const entry of prior.entries) document.fonts.delete(entry);
    }
    const sorted = [...chars].sort((a, b) => a - b);
    const entries = [];
    for (let i = 0; i < sorted.length; i += 2048) {
      const codes = sorted.slice(i, i + 2048).map(cp => cp.toString(16).toUpperCase());
      const url = new URL(source.url);
      url.searchParams.set("chars", codes.join("."));
      // The rasterizer needs reference glyphs even on a short page.
      // Only the requested characters may participate in font selection.
      url.searchParams.set("context", "autohint");
      const entry = urlFace(name, { ...source, url: url.href });
      entry.unicodeRange = codes.map(code => `U+${code}`).join(",");
      register(entry);
      entries.push(entry);
    }
    parts.set(group, { entries, chars });
  };
  const collect = () => {
    const grid = pending.get("grid");
    if (grid) {
      pending.delete("grid");
      void flush("grid", grid);
    }
    if (!pending.size) return;
    // Typing can repaint the document alone. Keep code and terminal
    // characters available when replacing its previous subset.
    for (const [kind, chars] of pending) cards.set(kind, chars);
    pending.clear();
    const union = new Set<number>();
    for (const chars of cards.values()) for (const cp of chars) union.add(cp);
    void flush("scenes", union);
  };
  return {
    family, priorityFamily,
    include(cp, surface) {
      if (!pending.size) queueMicrotask(collect);
      let batch = pending.get(surface);
      if (!batch) {
        batch = new Set();
        pending.set(surface, batch);
      }
      batch.add(cp);
    },
    dispose() {
      pending.clear();
      cards.clear();
      for (const { entries } of parts.values()) {
        for (const entry of entries) document.fonts.delete(entry);
      }
      parts.clear();
    },
  };
}

let previewId = 0;

export function bindPreviewFaces(
  selections: Array<{ family: string; face: PreviewFace; scope?: PrecedenceRun[] }>,
  onFailure: (binding: PreviewBinding) => void,
): Map<PreviewFace, PreviewBinding> {
  const bindings = new Map<PreviewFace, PreviewBinding>();
  const active = new Map<string, PreviewBinding>();
  for (const { family, face, scope } of selections) {
    const style = face.italic ? "italic" : "normal";
    const source = sources.get(family)?.find(entry =>
      entry.weight === face.weight && entry.style === style,
    );
    if (!source) continue;
    const url = new URL(source.url);
    if (face.graft) url.searchParams.set("graft", face.graft);
    if (face.target_em !== undefined) {
      url.searchParams.set("em", String(face.target_em));
      url.searchParams.set("scale", String(face.scale));
      if (face.grid) url.searchParams.set("grid", face.grid);
    }
    // Headings can reuse a donor URL with a different set of winners.
    // Never mix their character ranges into a scoped paragraph face.
    let binding = scope ? undefined : active.get(url.href);
    if (!binding) {
      const created = bindPreview(
        family, { ...source, url: url.href }, !!face.subset, () => onFailure(created), scope,
      );
      if (!face.graft) created.family = cssFamily(family);
      binding = created;
      if (!scope) active.set(url.href, binding);
    }
    bindings.set(face, binding);
  }
  return bindings;
}

/**
 * The css family name as the FontFace API reports it. A URL-source
 * FontFace's ``family`` is re-serialized through the CSS grammar — a
 * spaced family like ``Alloy Wide`` reads back as ``"Alloy Wide"``
 * WITH quotes. Undo the escapes on literal quotes and backslashes
 * inside that string as well, or the face survives a repeat-click.
 */
function reportedFamily(face: FontFace): string {
  const name = face.family;
  return name.length > 1 && name.startsWith('"') && name.endsWith('"')
    ? name.slice(1, -1).replace(/\\(["\\])/g, "$1")
    : name;
}

/**
 * Evict one css family's registration (ticket #32): every face of the
 * family comes off document.fonts — the browser releases the native
 * font data behind them — and the store's records for the family drop,
 * so a re-pick re-registers from scratch. Repeat-click unload keeps
 * working across the whole cycle.
 *
 * Evict only this registration. Two selected files with the same
 * name-table family can have different CSS keys.
 */
export function evictCssFamily(cssFamily: string): void {
  sources.delete(cssFamily);
  for (const face of [...document.fonts]) {
    if (reportedFamily(face) === cssFamily) document.fonts.delete(face);
  }
  const before = store.get().fonts;
  const after = before.filter((font) => font.cssFamily !== cssFamily);
  if (after.length !== before.length) store.set({ fonts: after });
}

/**
 * The abort budget for a pick's default-slot font load (the round-30
 * hung-fetch lesson, applied to the one await the serve client cannot
 * reach): a URL-source FontFace's byte fetch rides the BROWSER's font
 * loader, not {@link ServeClient} — an endpoint that accepts the
 * connection and never answers leaves the face in ``loading`` forever,
 * parking `document.fonts.load` AND `document.fonts.ready` with it at
 * zero CPU (the J11.3 wedge, ticket #37 / spec #25). Every pick's
 * default-slot load runs under this budget: a service that cannot
 * deliver the face within it reads as a failed load, the family's
 * registration is evicted (a stuck-loading face must come OFF
 * document.fonts, or the set's ready promise stays parked for the rest
 * of the page's life), and the caller surfaces the error loudly.
 */
export const FONT_LOAD_BUDGET_MS = 30_000;

/**
 * The default-slot load's budget expired: the face's byte fetch never
 * settled within {@link FONT_LOAD_BUDGET_MS} and the family's
 * registration was evicted with it. Consumers treat it as a failed
 * load (their existing error surfaces state it); the local-load flow
 * additionally drops its representative pick, since the family it
 * would select no longer exists.
 */
export class FontLoadBudgetError extends Error {}

/**
 * Browser-native load-failure messages. A URL FontFace's byte fetch
 * rejects with the BROWSER's own English wording — Firefox's
 * NetworkError ``A network error occurred.``, its fetch twin
 * ``NetworkError when attempting to fetch resource.``, Chrome's
 * ``Failed to fetch``, WebKit's ``Load failed`` — and every consumer
 * of the default-slot load used to splice ``err.message`` into its
 * error surface verbatim, so a failed system-font pick showed the
 * untranslated runtime string (the fonts-errors round-2 finding).
 * These phrasings — and any DOMException named ``NetworkError`` —
 * map to one localized copy; everything else passes through.
 */
const NETWORK_LOAD_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
  "A network error occurred.",
  "NetworkError when attempting to fetch resource.",
  "Failed to fetch",
  "Load failed",
]);

/** The localized line the browser-native network failures render as. */
const NETWORK_LOAD_FAILURE_COPY = "网络错误：无法从服务获取字体数据。";

/**
 * Localize a font-load rejection's browser-native message: the
 * rejection of a URL FontFace's byte fetch is constructed by the
 * browser (``document.fonts.load``), so its message is runtime
 * English original no locale can translate after the fact. Known
 * network phrasings (and NetworkError DOMExceptions) come back as a
 * new Error carrying the localized copy with the original attached
 * as ``cause``; every other rejection is returned untouched, message
 * and identity both — the budget error above all.
 */
export function localizedFontLoadError(err: unknown): unknown {
  if (
    err instanceof Error &&
    (err.name === "NetworkError" ||
      NETWORK_LOAD_FAILURE_MESSAGES.has(err.message))
  ) {
    return new Error(NETWORK_LOAD_FAILURE_COPY, { cause: err });
  }
  return err;
}

/**
 * One font FILE's load failure as a structured card. The serve's scan
 * verdict for a rejected file is a wrapped, path-bearing string — the
 * scan pipeline formats ``file is not a valid font: <path> (<cause>)``
 * and wraps that template once more around the fontTools cause, so
 * the raw verdict names the file's scratch/temp path twice and nests
 * its parentheticals three deep; splicing it verbatim onto an error
 * line rendered a wall of raw red text. This object carries what a
 * failure surface actually renders: the file's bare display name, a
 * cleaned one-line reason (paths stripped, the duplicated wrapper
 * collapsed), and the ready summary line.
 */
export interface FontFileFailure {
  /** The file's display name — its basename, never a directory. */
  file: string;
  /** The cleaned reason: no paths, no duplicated wrapper nesting. */
  reason: string;
  /** The ready card line: 无法加载 file：reason */
  summary: string;
}

/** The scan verdict's leading phrase for a file that is not a font. */
const NOT_A_VALID_FONT = "file is not a valid font";

/** Basename of a path, Windows or POSIX separators. */
function failureBasename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] !== "" ? parts[parts.length - 1]! : path;
}

/**
 * Strip every path copy out of a scan verdict: the file's own
 * absolute path first (the verdict embeds it, twice over when the
 * template is self-wrapped), then any other absolute-path token — a
 * Windows drive path or a rooted POSIX path standing after a
 * boundary character. Mid-word slashes never match, so a phrase like
 * ``TrueType/OpenType`` survives intact.
 */
function stripVerdictPaths(text: string, path: string): string {
  let out = path.length > 0 ? text.split(path).join(" ") : text;
  out = out
    .replace(/([(\s:：]|^)[A-Za-z]:[\\/][^\s()]*/g, "$1")
    .replace(/([(\s:：]|^)\/[^\s()]*/g, "$1");
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Collapse the verdict's self-wrapping to one ``file is not a valid
 * font: <cause>`` line. The wrapper's opening paren is the text's
 * first and its close the text's last, so the peel stays balanced by
 * construction: while the text is ``M: … (M: … (…))`` the OUTER
 * marker-plus-path prefix is the duplicate and drops; the final
 * wrapper around the true cause keeps its marker and sheds the
 * decorative parens. A text that does not follow the template is
 * returned as-is.
 */
function unwrapVerdict(text: string): string {
  let reason = text;
  for (;;) {
    if (!reason.startsWith(NOT_A_VALID_FONT)) return reason;
    const open = reason.indexOf("(");
    if (open === -1) return reason;
    const close = reason.lastIndexOf(")");
    if (close <= open) return reason;
    const inner = reason.slice(open + 1, close);
    if (!inner.startsWith(NOT_A_VALID_FONT)) {
      return `${NOT_A_VALID_FONT}: ${inner}`;
    }
    reason = inner;
  }
}

/**
 * The failure card of one font file the scan rejected: the file's
 * basename plus the verdict cleaned to a single honest line — both
 * path copies gone, the self-wrapped ``file is not a valid font``
 * template collapsed to one prefix with its innermost cause intact
 * (``file is not a valid font: Not a TrueType or OpenType font (bad
 * sfntVersion)``). A verdict that follows no template is only
 * path-stripped, never dumped raw. The local-load failure surfaces
 * (the picker's error row, the outcome card's lines) render the
 * card instead of splicing the verdict verbatim.
 */
export function describeFontFileFailure(
  path: string,
  raw: string,
): FontFileFailure {
  const reason = unwrapVerdict(stripVerdictPaths(raw, path));
  const file = failureBasename(path);
  return { file, reason, summary: `无法加载 ${file}：${reason}` };
}

/**
 * Load one registered css family's default slot within
 * {@link FONT_LOAD_BUDGET_MS} (the spec the pick paths use:
 * ``16px <family>``). Resolves when the face renders; on budget expiry
 * the family's faces are evicted and the rejection carries the
 * timeout, so the caller's existing error handling (the picker's error
 * line, the outcome card) states it — the flow fails loudly instead of
 * hanging. A rejected FontFace also has a permanent error state.
 * Discard that registration so another pick can retry from the URL.
 */
export async function loadDefaultSlotWithBudget(cssKey: string): Promise<void> {
  const budgetMs = readConfig().testFontLoadBudgetMs ?? FONT_LOAD_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const loaded = await Promise.race([
      document.fonts.load(`16px ${cssFamily(cssKey)}`),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new FontLoadBudgetError(
                `字体载入超时，${Math.round(budgetMs / 1000)} 秒内服务未返回字体数据。`,
              ),
            ),
          budgetMs,
        );
      }),
    ]);
    if (loaded.length === 0) throw new Error("未找到可预览的字体。");
  } catch (err) {
    evictCssFamily(cssKey);
    throw localizedFontLoadError(err);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
