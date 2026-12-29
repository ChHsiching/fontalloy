/**
 * The live precedence document (ticket #35, spec #25): the effective
 * table AS THE SERVE RESOLVES IT — one `POST /precedence-resolve` per
 * picks/rules change, the response's compressed runs answering every
 * local lookup (binary search per cell, never per-cell requests). The
 * grid pages, the scenes render, the 已调整 counters, and the char
 * popup all read the SAME landed document; nothing resolves
 * client-side anymore (the TS mirror and its memo layer are deleted).
 *
 * Pull-based like the memo layer it replaces: renderers call
 * `liveDocument()` on every render; a cheap synchronous key (the
 * picks' identity + the rules' wire form) gates the async work, so
 * paging the grid or moving the cursor never resolves ownership again.
 * CFF and scaled previews can request a new page of visible outlines.
 * When the key changes, the request fires and
 * the landed document bumps `precedenceStore` — subscribers re-render
 * with fresh runs.
 *
 * A second, derived document rides along while single-codepoint
 * overrides exist: the resolve of the rules MINUS every codepoint rule
 * — for any one codepoint that is exactly the layers beneath its own
 * override (codepoint rules cover a single codepoint each), i.e. the
 * popup's revert/恢复默认 verdict. Without codepoint rules the
 * effective document IS the deeper answer.
 */

import { store, createStore, type LoadedFont } from "../state";
import { pickRefs, refFont, type PickRefs } from "./picks";
import type { EditorRule } from "./model";
import { applyRulesToDraft } from "./serialize";
import { defaultDraft, fontRef, type FontSlot } from "../recipe/model";
import { synthStore } from "../service/state";
import { cssFamily } from "../kit/pickerPopup";
import { documentSamples } from "../kit/documentText";
import { bindPreviewFaces, type PreviewBinding, type PreviewSurface } from "../fonts/registry";
import type { PrecedenceDocument, PrecedenceRun, PreviewFace } from "../service/client";

/** The landed-document state the renderers subscribe to. */
interface PrecedenceState {
  /** Monotonic bump per applied change (render signatures key on it). */
  version: number;
  /** The last landed effective document (null until one resolves). */
  document: PrecedenceDocument | null;
  /**
   * The live pull's failure reason, VERBATIM (the serve's own 400
   * message), null while a document is landed or no pull has failed.
   * Round 31: a transient resolve failure (the first-run catalog sync
   * racing the pull) used to vanish silently AND never retry — the
   * table blanked until the picks changed. The message now surfaces
   * (statsbar) and the catalog-state subscription below retries.
   */
  error: string | null;
  /** A derived face failed to load. The source can still be previewed. */
  previewFallback: boolean;
  /**
   * The deeper-layer document (rules minus codepoint rules). Null when
   * no codepoint rule exists (the effective document is the deeper
   * answer) or while its request is still in flight.
   */
  deeper: PrecedenceDocument | null;
}

export const precedenceStore = createStore<PrecedenceState>({
  version: 0,
  document: null,
  deeper: null,
  error: null,
  previewFallback: false,
});

let bindings = new Map<PreviewFace, PreviewBinding>();

// A base-first CSS stack can handle ordinary fills. When a rule displaces
// a mapped glyph, or the donor must supply a different weight or style,
// put a single, range-limited donor face first. It cannot steal adjacent
// characters or select another cut from the donor family.
function needsDonorScope(doc: PrecedenceDocument): boolean {
  const base = doc.preview?.faces.base;
  const donor = doc.preview?.faces["donor-0"];
  return !!base && !!donor && (
    base.weight !== donor.weight || base.italic !== donor.italic ||
    base.placeholder_intervals.length > 0 ||
    doc.runs.some(run => run.winner === "donor-0" && run.kind === "override")
  );
}

/** The registered stack for one continuous paragraph, including overrides. */
export function mixedTextStyle(doc: PrecedenceDocument, picks: PickRefs): GlyphStyle | undefined {
  const base = doc.preview?.faces.base;
  const donor = doc.preview?.faces["donor-0"];
  if (!base || !donor || !picks.base || !picks.donor) return;
  const primary = bindings.get(base)?.family ?? cssFamily(picks.base.cssFamily);
  const fill = bindings.get(donor);
  const raw = cssFamily(picks.donor.cssFamily);
  // A failed derived font must fall back to the individually pinned
  // spans. Using the base first would silently cancel a manual choice.
  if (!fill?.priorityFamily && needsDonorScope(doc)) return;
  return {
    fontFamily: fill?.priorityFamily
      ? `${fill.priorityFamily},${primary},${raw}`
      : `${primary},${fill?.family ?? raw}`,
    fontWeight: String(base.weight),
    fontStyle: base.italic ? "italic" : "normal",
    fontSynthesis: "none",
  };
}

/** Apply a state change with the version bump consumers key on. */
function apply(patch: Partial<PrecedenceState>): void {
  if ("document" in patch) {
    for (const binding of new Set(bindings.values())) binding.dispose();
    const docs = [patch.document, ...Object.values(patch.document?.samples ?? {})];
    const picks = pickRefs();
    const selections = [];
    for (const doc of docs) {
      for (const [key, face] of Object.entries(doc?.preview?.faces ?? {})) {
        const font = refFont(key, picks);
        const scope = doc && doc === patch.document && key === "donor-0" && needsDonorScope(doc)
          ? doc.runs.filter(run => run.winner === key) : undefined;
        if (font && (face.graft || scope?.length)) {
          faceStyles.delete(face);
          selections.push({ family: font.cssFamily, face, scope: scope?.length ? scope : undefined });
        }
      }
    }
    patch.previewFallback = false;
    bindings = bindPreviewFaces(selections, (failed) => {
      failed.dispose();
      for (const [face, binding] of bindings) {
        if (binding !== failed) continue;
        bindings.delete(face);
        faceStyles.delete(face);
      }
      // Restore the CSS scale for raw outlines and keep the warning
      // visible until a fresh preview replaces this document.
      apply({ previewFallback: true });
    });
  }
  precedenceStore.set({
    ...patch,
    version: precedenceStore.get().version + 1,
  });
}

/** The last landed effective document (pulling the refresh in flight). */
export function liveDocument(): PrecedenceDocument | null {
  return syncDocument(pickRefs());
}

function syncDocument(picks: PickRefs, retry = false): PrecedenceDocument | null {
  // Re-importing the same path can change the ink. Keep undo results
  // only for these exact records, and drop them on the last unload.
  const changed = picks.base !== cachedPair?.base || picks.donor !== cachedPair?.donor;
  const key = pullSignature(picks);
  if (changed || key !== pullKey) {
    if (changed) {
      cache.clear();
      cachedPair = picks;
    }
    pullKey = key;
    resetRetry();
    if (precedenceStore.get().document || precedenceStore.get().error) {
      apply({ document: null, deeper: null, error: null });
    }
    void refresh();
  } else if (retry) {
    void refresh();
  }
  return precedenceStore.get().document;
}

/** Coverage of the actual output slot, falling back during a cold scan. */
export function previewPicks(): PickRefs {
  const picks = pickRefs();
  const faces = syncDocument(picks)?.preview?.faces;
  if (!faces) return picks;
  const supply = (font: LoadedFont | null, ref: string): LoadedFont | null => {
    const face = faces[ref];
    return font && face ? {
      ...font,
      intervals: face.intervals,
      placeholderIntervals: face.placeholder_intervals,
    } : font;
  };
  return { ...picks, base: supply(picks.base, "base"), donor: supply(picks.donor, "donor-0") };
}

// A face has one style in plain mode. Normalized runs also distinguish
// narrow and wide advances. Share those styles across all preview surfaces.
type GlyphStyle = Partial<CSSStyleDeclaration>;
const faceStyles = new WeakMap<object, Map<number | undefined, GlyphStyle>>();

/** A donor's ink scales relative to its em. Its advance uses the base em. */
export function glyphStyle(
  doc: PrecedenceDocument | null,
  run: PrecedenceRun | null,
  cp: number,
  surface: PreviewSurface,
): GlyphStyle | undefined {
  if (!run) return;
  const face = doc?.preview?.faces[run.winner];
  if (!face) return;
  const binding = bindings.get(face);
  binding?.include?.(cp, surface);
  const styles = faceStyles.get(face) ?? new Map<number | undefined, GlyphStyle>();
  const cached = styles.get(run.advance_em);
  if (cached) return cached;
  // Pin even regular weight. Inherited heading styles could otherwise
  // select a source face that the output matrix excludes.
  const style: GlyphStyle = {
    fontWeight: String(face.weight),
    fontStyle: face.italic ? "italic" : "normal",
    fontSynthesis: "none",
  };
  if (binding) style.fontFamily = binding.family;
  if (run.advance_em !== undefined && !(binding && face.grid)) {
    // Current subsets carry native advances. Reserve space in CSS only
    // for an older service or when the subset failed to load.
    const scale = binding && face.target_em !== undefined ? 1 : face.scale;
    style.display = "inline-block";
    style.width = `${run.advance_em / scale}em`;
    style.fontSize = `${scale}em`;
    style.textAlign = "left";
  }
  styles.set(run.advance_em, style);
  faceStyles.set(face, styles);
  return style;
}

export function precedenceVersion(): number {
  return precedenceStore.get().version;
}

/**
 * The live pull's failure reason (null when a document is landed):
 * the serve's own message, verbatim — the honest-error contract.
 */
export function precedenceError(): string | null {
  return precedenceStore.get().error;
}

/**
 * The run covering `cp`, or null when no font of the merge covers it —
 * the grid's per-cell read (binary search over the compressed runs).
 */
export function lookupEntry(
  doc: PrecedenceDocument,
  cp: number,
): PrecedenceRun | null {
  const runs = doc.runs;
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const run = runs[mid]!;
    if (cp < run.start) hi = mid - 1;
    else if (cp > run.end) lo = mid + 1;
    else return run;
  }
  return null;
}

/**
 * The winner under the layers BENEATH single-codepoint overrides — the
 * prototype's `layC`: block assignments and custom ranges included,
 * the per-character override excluded (the popup's revert decision
 * and the 恢复默认 gate). Null when nothing resolves it.
 */
export function deeperWinner(cp: number): string | null {
  const state = precedenceStore.get();
  if (state.deeper !== null) {
    return lookupEntry(state.deeper, cp)?.winner ?? null;
  }
  // No deeper document: without codepoint rules the effective document
  // IS the deeper answer; with them still in flight there is no honest
  // answer yet.
  const hasOverride = store.get().rules.some(
    (rule) => rule.target.kind === "codepoint" && rule.target.cp !== null,
  );
  if (!hasOverride && state.document !== null) {
    return lookupEntry(state.document, cp)?.winner ?? null;
  }
  return null;
}

/**
 * The document for a HYPOTHETICAL rule state under the current picks
 * (the assignment announcements diff two documents). Memoized through
 * the same cache the live pull reads — committing those rules makes
 * the next pull a cache hit, never a second request.
 */
export async function documentFor(
  rules: readonly EditorRule[],
): Promise<PrecedenceDocument | null> {
  const pair = cachedPair;
  const slots = await resolveSlots();
  if (!slots || pair !== cachedPair) return null;
  const { document } = await resolvePreview(slots, rules);
  return pair === cachedPair ? document : null;
}

/* ------------------------------ refresh ------------------------------ */

/** The pull key the renderers last saw (null before the first pull). */
let pullKey: string | null = null;

/** Guards stale lands: only the newest refresh may apply its document. */
let pullSeq = 0;

async function refresh(): Promise<void> {
  const mine = ++pullSeq;
  // Unloading the last pick invalidates the previous request. The pull
  // has already cleared its verdict. No empty scan or timer is needed.
  if (!pickRefs().refs.length) return;
  const { rules } = store.get();
  const slots = await resolveSlots();
  if (slots === null) {
    if (mine !== pullSeq) return;
    scheduleRetry(); // the slot may resolve once the serve settles
    return;
  }
  if (mine !== pullSeq) return;
  const { document, error } = await resolvePreview(slots, rules);
  if (mine !== pullSeq) return;
  // The deeper-layer document — only while codepoint overrides exist.
  const deeperRules = rules.filter(
    (rule) => rule.target.kind !== "codepoint" || rule.target.cp === null,
  );
  const deeper =
    deeperRules.length !== rules.length
      ? (await resolvePreview(slots, deeperRules)).document
      : null;
  if (mine !== pullSeq) return;
  if (document !== null) resetRetry();
  if (document !== null || error !== precedenceError()) {
    apply({ document, deeper, error });
  }
  if (document === null) scheduleRetry();
}

/** Only the settings and rules can change the request for a given pair. */
function pullSignature(picks: PickRefs): string {
  if (!picks.refs.length) return "none";
  const hasDonor = picks.donor !== null;
  return JSON.stringify([previewOptions(hasDonor), rulesSig(store.get().rules, hasDonor)]);
}

function previewOptions(hasDonor: boolean): Record<string, unknown> {
  if (!hasDonor) return {};
  const { weightMode, baseline, cjkWidth } = store.get().settings;
  return {
    weight_mode: weightMode === "nearest" ? "union" : weightMode,
    normalization: { mode: baseline, width_factor: cjkWidth },
  };
}

function rulesSig(rules: readonly EditorRule[], hasDonor: boolean): string {
  return JSON.stringify(rulesWire(rules, hasDonor));
}

/** The pick slots a build submission would resolve (null: unresolvable). */
interface PreviewSlots {
  en: FontSlot;
  cjk: FontSlot | null;
  loneDonor: boolean;
}

async function resolveSlots(): Promise<PreviewSlots | null> {
  const picks = pickRefs();
  if (picks.refs.length === 0) return null;
  if (synthStore.get().service.client === null) return null;
  // The synthesize module owns slot resolution (and imports the UI's
  // message surfaces); the dynamic import keeps this module's graph
  // acyclic at load time.
  const { resolvePickSlot } = await import("../service/synthesize");
  if (picks.base === null) {
    const only = await resolvePickSlot(picks.donor!, "donor");
    return only && { en: only, cjk: null, loneDonor: true };
  }
  const en = await resolvePickSlot(picks.base, "base");
  if (en === null) return null;
  const cjk =
    picks.donor !== null ? await resolvePickSlot(picks.donor, "donor") : null;
  if (picks.donor !== null && cjk === null) return null;
  return { en, cjk, loneDonor: false };
}

// The core treats a single face set as a base. Keep its actual coverage,
// metrics and chosen slot, changing only the label for the CJK picker.
async function resolvePreview(
  slots: PreviewSlots,
  rules: readonly EditorRule[],
): Promise<Resolution> {
  const result = await fetchDocument(bodyFor(
    slots.en, slots.cjk, slots.loneDonor ? [] : rules,
  ));
  const doc = result.document;
  if (!slots.loneDonor || !doc) return result;
  return { ...result, document: asLoneDonor(doc) };
}

function asLoneDonor(doc: PrecedenceDocument): PrecedenceDocument {
  const face = doc.preview?.faces.base;
  return {
    ...doc,
    fonts: ["donor-0"],
    runs: doc.runs.map((run) => ({ ...run, winner: "donor-0" })),
    ...(doc.preview && face ? {
      preview: { ...doc.preview, faces: { "donor-0": face } },
    } : {}),
    ...(doc.samples ? { samples: Object.fromEntries(
      Object.entries(doc.samples).map(([weight, sample]) => [weight, asLoneDonor(sample)]),
    ) } : {}),
  };
}

/** The request body over resolved slots (picks/rules/sets, recipe schema). */
function bodyFor(
  en: FontSlot,
  cjk: FontSlot | null,
  rules: readonly EditorRule[],
): Record<string, unknown> {
  const wire = rulesWire(rules, cjk !== null);
  const body: Record<string, unknown> = {
    picks: {
      base: fontRef(en),
      ...(cjk !== null ? { donors: [fontRef(cjk)] } : {}),
    },
    rules: wire.rules,
    preview: { ...previewOptions(cjk !== null), samples: documentSamples },
  };
  if (Object.keys(wire.sets).length > 0) body.sets = wire.sets;
  return body;
}

/** Uppercase `0x`-prefixed hex (the interval string syntax). */
function hex(value: number): string {
  return `0x${value.toString(16).toUpperCase()}`;
}

/**
 * The GUI rule state in the recipe schema, with font refs the merge
 * cannot carry dropped — a rule naming `donor-0` while no donor is
 * picked behaves exactly as the deleted mirror treated the absent
 * font (skipped; a rule left with no refs cannot supply). Incomplete
 * rows and unknown presets never serialize (`applyRulesToDraft`).
 */
function rulesWire(
  rules: readonly EditorRule[],
  hasDonor: boolean,
): { rules: Array<Record<string, unknown>>; sets: Record<string, string[]> } {
  const available = new Set<string>(["base", ...(hasDonor ? ["donor-0"] : [])]);
  const draft = defaultDraft();
  applyRulesToDraft(draft, rules);
  const out: Array<Record<string, unknown>> = [];
  for (const rule of draft.rules) {
    const fonts = rule.fonts.filter((ref) => available.has(ref));
    if (fonts.length === 0) continue;
    const target = rule.target;
    const entry: Record<string, unknown> = {};
    if (target.kind === "preset") {
      entry.set = target.name;
    } else if (target.kind === "range") {
      entry.range = `${hex(target.start)}-${hex(target.end)}`;
    } else {
      entry.codepoint = target.cp;
    }
    entry.fonts = fonts;
    out.push(entry);
  }
  return { rules: out, sets: draft.sets };
}

/* ------------------------------- cache ------------------------------- */

type Resolution = { document: PrecedenceDocument | null; error: string | null };
let cachedPair: PickRefs | undefined;
const cache = new Map<string, Promise<Resolution>>();

/** Share in-flight pulls and undo history within the same pick identities. */
function fetchDocument(body: Record<string, unknown>): Promise<Resolution> {
  const key = JSON.stringify(body);
  const hit = cache.get(key);
  if (hit) return hit;
  const client = synthStore.get().service.client;
  if (!client) return Promise.resolve({ document: null, error: null });
  const promise = client.resolvePrecedence(body).then(
    (document) => ({ document, error: null }),
    (err: unknown) => ({ document: null, error: err instanceof Error ? err.message : String(err) }),
  );
  cache.set(key, promise);
  void promise.then(({ document }) => {
    if (document === null && cache.get(key) === promise) cache.delete(key);
    if (cache.size > 24) {
      for (const k of cache.keys()) {
        if (cache.size <= 16) break;
        cache.delete(k);
      }
    }
  });
  return promise;
}

/* --------------------------- late unblocks --------------------------- */

// A retry is for the same inputs. Invalidating the key here would make
// rendering the result clear it and immediately issue another request.
function retryPending(signal?: "index" | "catalog"): void {
  if (precedenceStore.get().document) return;
  const picks = pickRefs();
  if (!picks.refs.length) return;
  // A late directory listing cannot change an explicit file path.
  // An unrelated catalog download cannot unblock a local pick either.
  if (signal && ![picks.base, picks.donor].some((font) => font && (
    signal === "index" ? font.path === undefined : font.origin === "catalog"
  ))) return;
  syncDocument(picks, true);
}

// Connection changes can unblock any pick. Only consult a fresh
// /fonts index for a pick that still needs a path lookup.
let lastService = synthStore.get().service;
synthStore.subscribe(({ service }) => {
  const previous = lastService;
  lastService = service;
  if (service.client === null) return;
  if (service.client !== previous.client) retryPending();
  else if (service.fontsIndex !== previous.fontsIndex) retryPending("index");
});

/**
 * Round 31: a resolve that fired while the serve's catalog was still
 * syncing (the first-run zip fetch racing the pick) fails as a
 * transient 400 — and used to stick: the pull key had already
 * advanced, so no later render re-pulled, and the blanked table held
 * until the picks changed. The catalog's own settle (per-family
 * progress, the status machine) re-arms the pull under the same
 * contract: picks exist, no document ever landed.
 */
let lastCatalogSig = "";
store.subscribe((state) => {
  const catalog = state.catalog;
  const sig = `${catalog.status}:${catalog.documents.length}:${catalog.progress
    .map((entry) => entry.state)
    .join(",")}`;
  if (sig === lastCatalogSig) return;
  lastCatalogSig = sig;
  retryPending("catalog");
});

/**
 * Round 31: the serve's lazy boot can outrun BOTH store signals — a
 * coloring serve spawned mid-journey answers /catalog EMPTY for its
 * scan's duration, and the resolve then no-ops (no slot, no request,
 * no document) with nothing left to re-arm it. A bounded heartbeat
 * retries while picks exist and no document has landed: one attempt
 * every 3 s, a 25-attempt budget per picks/rules signature (the
 * budget resets when the signature changes), stopping at the first
 * landed document. The fetch memo dedupes in-flight attempts.
 */
const RETRY_MS = 3_000;
const RETRY_BUDGET = 25;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempts = 0;

function resetRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  retryAttempts = 0;
}

function scheduleRetry(): void {
  if (retryTimer !== null || retryAttempts >= RETRY_BUDGET) return;
  retryAttempts += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryPending();
  }, RETRY_MS);
}
