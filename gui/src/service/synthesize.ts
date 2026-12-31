/**
 * The synthesize flow (issue #16): connect to the merge service, build a
 * recipe from the current GUI state through the shared recipe modules
 * (issue #21's model/validation), submit it over the serve contract,
 * poll progress, fetch the verification report and save the artifact
 * through the platform's DEFAULT-PATH saver (round 12: the configured
 * output directory, no dialog) — all without ever blocking the
 * workspace (each build runs as an independent async loop; the UI
 * observes the store).
 *
 * Round 18 (owner item 4) moves round 17's same-name gate from the
 * save to the CLICK: asking after the build wastes it (a rename then
 * discards the artifact and forces a rebuild anyway). The action
 * probes the target name BEFORE submitting; a collision starts NO
 * build — the card asks, and only a choice builds.
 */

import { store, type LoadedFont } from "../state";
import { fontDisplayName } from "../fonts/registry";
import { defaultDraft, type FontSlot } from "../recipe/model";
import { normalizeFamilyName, recipeJson } from "../recipe/json";
import { applySettingsToDraft } from "../recipe/settings";
import { applyRulesToDraft } from "../precedence/serialize";
import {
  ArtifactWriteError, probeArtifact, saveArtifact, saveArtifactAs, type ArtifactProbe, type BuiltFont,
} from "../platform/artifacts";
import { isTauri, readConfig, serveProbeAddress } from "../platform/config";
import { ensureSystemFonts } from "./systemfonts";
import { flashFontNameInput } from "../kit/topBar";
import { appMessages } from "../ui/charmap";
import { ServeClient, type CatalogDocument, type FontsDocument, type ReportDocument } from "./client";
import {
  addBuild,
  patchBuild,
  patchService,
  removeBuild,
  synthStore,
  SIDECAR_TIMEOUT_ERROR,
  type BuildRow,
} from "./state";

/** Poll cadence from the serve contract's guidance (ticket #11). */
const RUNNING_POLL_MS = 250;
const QUEUED_POLL_MS = 1_000;
/**
 * A build that never settles must not wedge a poll loop forever. Round
 * 12: a family pick builds the whole weight matrix — 16 slots × graft
 * + rewrite + the readback report run to many minutes on the flagship
 * pair (measured ~6–9 min), so the cap is 20 minutes.
 */
const BUILD_TIMEOUT_MS = 20 * 60_000;
/** How long the web target's load-time probe may take before absence. */
export const PROBE_TIMEOUT_MS = 1_500;

/**
 * Where the service answers. Priority: injected config (tests), then
 * the Tauri shell's sidecar (`serve_url` waits for the startup line),
 * else the web target's #22 detection address (`?serve=`, default
 * http://127.0.0.1:7777) — the workspace probes it on load and a
 * refused connection is a handled state (the CLI fallback).
 */
async function resolveServiceUrl(): Promise<string | null> {
  const injected = readConfig().serveUrl;
  if (injected !== undefined) return injected;
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return (await invoke<string | null>("serve_url")) as string | null;
  }
  return serveProbeAddress();
}

/**
 * One bounded `/health` probe (the web target's detection): never
 * throws and never logs — every failure mode (connection refused,
 * timeout, CORS block, a non-fontalloy responder) resolves to false.
 */
async function probeHealth(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`${url}/health`, { signal: controller.signal });
    if (response.ok) {
      const doc = (await response.json()) as { service?: string };
      if (doc.service === "fontalloy") return true;
    }
  } catch {
    // Handled by design: absence is a state, not an error.
  } finally {
    clearTimeout(timer);
  }
  return false;
}

let connecting: Promise<void> | null = null;

/**
 * Boot the service connection. Fire-and-forget from main.ts: the
 * workspace is never delayed by it, and a failed probe leaves a fully
 * usable app (the synthesize action stays disabled with its reason as
 * page text; the no-service CLI panel offers the copy-CLI alternative).
 */
export function connectService(): Promise<void> {
  // A file selection during startup or a retry joins the same probe.
  return connecting ??= openService().finally(() => { connecting = null; });
}

async function openService(): Promise<void> {
  patchService({ status: "connecting", client: null, url: null, error: undefined });
  const native = isTauri() && readConfig().serveUrl === undefined;
  const url = await resolveServiceUrl().catch(() => null);
  if (url === null && !native) {
    patchService({ status: "none" });
    return;
  }
  patchService({ url });
  if (url === null || !(await probeHealth(url))) {
    // The shell can announce an address and then exit before the probe.
    // Both native failures must dismiss the same startup screen.
    patchService(native ? {
      status: "sidecar-timeout",
      error: SIDECAR_TIMEOUT_ERROR,
    } : {
      status: "unavailable",
      error: `未检测到本地服务——${url} 无响应：连接被拒绝、超时或被 CORS 拦截`,
    });
    return;
  }
  const client = new ServeClient(url);
  // Local files have their own paths. They are usable as soon as /health
  // answers, independent of the directory scan and the catalog index.
  patchService({
    status: "connected",
    client,
    fontsIndex: null,
    fontsIndexAt: null,
    catalogIndex: null,
    error: undefined,
  });
  void refreshFontsIndex();
  void ensureCatalogIndex();
  // Round 24 (owner item 3): the installed system fonts enumerate in
  // the background — the scan walks the platform's font directories
  // and may take seconds on a full install; the rows land when it
  // does and nothing waits on it. Desktop only (the Tauri shell): the
  // system directories are the machine the sidecar runs on, and the
  // plain web target must not grow rows from whatever serve it points
  // at. The e2e seam fakes the Tauri marker.
  if (isTauri()) void ensureSystemFonts(client);
}

/** Basename of a path, Windows or POSIX separators. */
function basename(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1]!.toLowerCase();
}

/**
 * Strip a collection face suffix (round 19): a face extracted from a
 * picked .ttc carries the per-face name `file.ttc#N`, but the file on
 * disk (and in the service's listing) is the one collection — the
 * `#N` is this app's own bookkeeping, never part of any path.
 */
function stripFaceSuffix(fileName: string): string {
  return fileName.replace(/#\d+$/, "");
}

/**
 * The subfamily words a release face's last name segment can carry
 * (OS/2 weight names + the italic composites). Order matters: the
 * composites must precede their prefixes in the alternation.
 */
const SUBFAMILY_WORD =
  /^(?:regular|italic|bolditalic|bold ?italic|bold|semibold|demibold|medium|extralight|extra ?light|extrabold|extra ?bold|light|thin|hairline|black|heavy|book)$/i;

/**
 * The FAMILY CUT pattern of a catalog pick (round 12, owner item 8):
 * a bare-filename glob covering every face of the picked variant's
 * cut, derived from the representative face's own file name —
 * `JetBrainsMonoNerdFont-Regular.ttf` yields
 * `JetBrainsMonoNerdFont-*.ttf`, so the service's resolved reference
 * carries the family's whole weight matrix (the release zip mixes
 * other cuts — Mono/Propo/NL — into the same artifact; the cut keeps
 * the pick to ONE family). A file whose last segment is not a
 * subfamily word cannot be narrowed mechanically and keeps its exact
 * name (single-face semantics — today's behavior).
 */
export function familyCutPattern(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const ext = dot > 0 ? fileName.slice(dot) : "";
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const split = /^(.*)([-_])([^-_]+)$/.exec(stem);
  if (split !== null && SUBFAMILY_WORD.test(split[3]!)) {
    return `${split[1]!}${split[2]!}*${ext}`;
  }
  return fileName;
}

/**
 * The on-disk path of a loaded font, for the recipe: the platform's own
 * path when it has one (catalog storage, the Tauri file dialog), else a
 * match by file name against the service's /fonts listing (the browser
 * dev path: the test/dev environment points serve's --font-dir at the
 * same files the page loaded).
 */
export function resolveFontPath(font: LoadedFont): string | null {
  if (font.path !== undefined) return font.path;
  const index = synthStore.get().service.fontsIndex;
  if (index === null) return null;
  // A collection face's `#N` suffix is dropped first (see
  // stripFaceSuffix): the match is against the file the service lists.
  const wanted = basename(stripFaceSuffix(font.fileName));
  for (const family of index.families) {
    for (const face of family.faces) {
      if (basename(face.path) === wanted) return face.path;
    }
  }
  return null;
}

/**
 * Refresh the /fonts index once (a downloader may have added fonts);
 * when the serve's background scan has not landed (or is rescanning
 * after drift), keep polling quietly until it answers ready.
 */
async function refreshFontsIndex(): Promise<void> {
  const { client } = synthStore.get().service;
  if (client === null) return;
  try {
    const doc = await client.fonts();
    if (client !== synthStore.get().service.client) return;
    patchService({
      fontsIndex: doc,
      fontsIndexAt: Date.now(),
    });
    if (!doc.ready) void pollFontsUntilReady(client);
  } catch {
    // Stale index stands; a missed lookup reports its own error.
  }
}

/**
 * Poll /fonts until the serve's background scan answers ready
 * (bounded — a scan that never lands leaves the last snapshot
 * standing rather than promising forever). Fire-and-forget: callers
 * never wait on this; the store's index simply refreshes in place.
 */
async function pollFontsUntilReady(client: ServeClient): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    let doc: FontsDocument;
    try {
      doc = await client.fonts();
    } catch {
      return; // transport gone: the stale index stands
    }
    if (client !== synthStore.get().service.client) return;
    if (doc.ready) {
      patchService({ fontsIndex: doc, fontsIndexAt: Date.now() });
      return;
    }
  }
}

/** The /catalog document, fetching it once when the connect-time probe
 *  did not land (round 6: catalog-family reference resolution). */
/** The empty-catalog refetch budget (#42): bounded, like the resolve
 * heartbeat. The serve's status sig moving resets it (the sync's
 * progress IS the state change that means "look again"). */
const EMPTY_CATALOG_REFETCH_BUDGET = 10;
let emptyCatalogRefetches = 0;
let emptyCatalogSig = "";

function resetEmptyCatalogBudget(): void {
  const catalog = store.get().catalog;
  const sig = `${catalog.status}:${catalog.documents.length}:${catalog.progress
    .map((entry) => entry.state)
    .join(",")}`;
  if (sig !== emptyCatalogSig) {
    emptyCatalogSig = sig;
    emptyCatalogRefetches = 0;
  }
}

async function ensureCatalogIndex(): Promise<CatalogDocument | null> {
  const { client, catalogIndex } = synthStore.get().service;
  if (catalogIndex !== null || client === null) return catalogIndex;
  resetEmptyCatalogBudget();
  if (emptyCatalogRefetches >= EMPTY_CATALOG_REFETCH_BUDGET) {
    // The budget is spent and the catalog state has not moved: stop
    // hammering /catalog (the unbounded refetch was the memory red
    // line's growth source — every slot resolution refetched). The
    // budget resets when the sig moves, and the populated-document
    // path above never counts here.
    return null;
  }
  try {
    const doc = await client.catalog();
    if (client !== synthStore.get().service.client) return null;
    // A serve still scanning its font dir answers with an EMPTY
    // families list; caching that would pin the miss for the page's
    // lifetime (round 31: the coloring serve's lazy boot raced the
    // first pull, and every later resolve silently no-opped). Only a
    // populated document memoizes — an empty one re-fetches on the
    // next call, which the catalog-state re-arm reliably schedules.
    if (doc.families.length > 0) {
      patchService({ catalogIndex: doc });
    } else {
      emptyCatalogRefetches += 1;
    }
    return doc;
  } catch {
    return null;
  }
}

async function resolveFontPathWithRefresh(
  font: LoadedFont,
): Promise<string | null> {
  let path = resolveFontPath(font);
  if (path === null) {
    // Round 24 (owner item 2): a miss against a FRESH index is a real
    // miss — the file is not in the serve's font dir. Re-fetching the
    // /fonts listing (a full directory scan, over a second on a big
    // font dir) only to miss again stalled the click before the
    // catalog-form fallback; the refresh now runs only when the index
    // is stale or absent.
    const { fontsIndex, fontsIndexAt } = synthStore.get().service;
    const stale =
      fontsIndex === null ||
      fontsIndexAt === null ||
      Date.now() - fontsIndexAt > 15_000;
    if (stale) {
      await refreshFontsIndex();
      path = resolveFontPath(font);
    }
  }
  return path;
}

/**
 * The recipe draft for the current selection: the EN pick is the base
 * (the output inherits its metrics and identity), the CJK pick the one
 * donor filling the empty slots. The output name is the top bar's
 * font-name field (default the fixed brand default, never derived from
 * the source fonts — spec naming rule). Built through the shared recipe
 * modules (issue #21's model), then serialized by recipeJson for POST
 * /builds — and by the SAME serializer for the no-service CLI panel's
 * download, always from the SAME state (the build and the panel can
 * never drift apart).
 */

/** The currently picked pair, as loaded fonts (undefined when unset). */
export function selectedPicks(): {
  en: LoadedFont | undefined;
  cjk: LoadedFont | undefined;
} {
  const { fonts, selected } = store.get();
  return {
    en: fonts.find((f) => f.cssFamily === selected.en),
    cjk: fonts.find((f) => f.cssFamily === selected.cjk),
  };
}

/** Capture the click-time settings and pair before any asynchronous lookup. */
export function buildWorkspaceDraft(
  slots: { en: FontSlot; cjk: FontSlot },
  picks = selectedPicks(),
  workspace = store.get(),
): ReturnType<typeof defaultDraft> {
  const { rules, settings, outputFamily } = workspace;
  const draft = defaultDraft();
  draft.base = slots.en;
  draft.donors = [slots.cjk];
  draft.output.family = normalizeFamilyName(outputFamily || "ChHsich");
  applyRulesToDraft(draft, rules);
  applySettingsToDraft(draft, settings, picks.en?.members ?? [], picks.cjk?.members ?? []);
  return draft;
}

/** Preserve the scan's actual members. File names do not identify families:
 * uploads get unique prefixes and a TTC may contain unrelated families. */
export function pathSlot(font: LoadedFont, path: string): FontSlot {
  const slot: FontSlot = { catalog: null, path, face: null };
  if (font.origin === "catalog" && !font.path) {
    const pattern = familyCutPattern(font.fileName);
    if (pattern.includes("*")) slot.pattern = pattern;
  } else if (font.members?.length && (font.members.length > 1 ||
    font.origin === "catalog" || font.members[0]!.face !== 0 || /\.[ot]tc$/i.test(path))) {
    slot.faces = font.members.map((member) => ({
      path: member.path ?? path,
      face: member.face,
    }));
  }
  return slot;
}

/** Shared by the precedence request and build submission. */
export async function resolvePickSlot(
  font: LoadedFont,
  role: "base" | "donor",
): Promise<FontSlot | null> {
  const path = await resolveFontPathWithRefresh(font);
  if (path !== null) return pathSlot(font, path);
  if (font.origin === "catalog" && font.catalog) {
    const doc = await ensureCatalogIndex();
    const family = doc?.families.find((f) => f.family === font.catalog!.family);
    if (family && family.variants.length > 0) {
      const variants = family.variants.map((v) => v.variant);
      const variant =
        font.catalog.variant !== null && variants.includes(font.catalog.variant)
          ? font.catalog.variant
          : variants.length === 1
            ? variants[0]!
            : null;
      if (variant !== null) {
        const slot: FontSlot = {
          catalog: { family: font.catalog.family, variant },
          path: "",
          face: null,
        };
        if (role === "base") slot.pattern = familyCutPattern(font.fileName);
        return slot;
      }
    }
  }
  return null;
}

function newBuildRow(family: string): BuildRow {
  return {
    id: `local-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    family,
    status: "queued",
    stage: null,
    queuePosition: null,
    error: null,
    savedPath: null,
    savedNotice: null,
    report: null,
    submittedAt: new Date().toISOString(),
  };
}

/**
 * Round 41: a click-time placeholder id → the promise of its SERVICE
 * id (null once the submission failed). The cancel confirm can land
 * while the submit response is still in flight — cancelling the
 * placeholder would 404 on the service and silently let the build run
 * on, so cancelBuild rendezvous with the submission instead.
 */
const pendingSubmissions = new Map<string, Promise<string | null>>();

/** Sleep without blocking anything (the poll loop's pacemaker). */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/**
 * Stop a build on the service (round 19) — the real abort behind the
 * build panel's confirms. Never throws: an unreachable service or an
 * id that aged out of the retention window (404) leaves the row to
 * settle on its own terms, and a build that finished in the race is a
 * no-op on the service side. A still-pending placeholder id waits for
 * its submission to land and cancels the real build (round 41).
 */
export async function cancelBuild(id: string): Promise<void> {
  const { client } = synthStore.get().service;
  if (client === null) return;
  let serviceId = id;
  const pending = pendingSubmissions.get(id);
  if (pending !== undefined) {
    const submitted = await pending;
    if (submitted === null) return;
    serviceId = submitted;
  } else if (id.startsWith("local-")) {
    patchBuild(id, { status: "cancelled" });
    return;
  }
  try {
    await client.cancelBuild(serviceId);
  } catch {
    // The poll loop owns the row's outcome either way.
  }
}

/**
 * The artifact's file extension for an output format — the same
 * mapping the report readback uses at save time (anything the schema
 * did not name falls back to ttf).
 */
function artifactExt(format: string): string {
  return format === "ttc" || format === "woff2" ? format : "ttf";
}

/**
 * Land a failure that predates any build as its own error row (the
 * flow's inline-text contract — the app stays usable, no modals).
 */
function failBeforeBuild(message: string): void {
  const row = newBuildRow(store.get().outputFamily || "ChHsich");
  addBuild(row);
  patchBuild(row.id, { status: "error", error: message });
}

/**
 * Run one synthesis end to end. Never throws: every failure lands in
 * the build row as inline text (the app stays usable, no modals).
 *
 * Round 18 (owner item 4): the same-name gate runs HERE, at the click
 * — before anything is submitted. The target name is probed; a
 * collision starts NO build and hands the decision to the card
 * (`askRenameOrBuild`). 「直接覆盖」 re-enters with the exact draft
 * that was probed and the overwrite pre-approved (its save writes
 * exactly like the old explicit overwrite); 「改个名字」 re-runs the
 * whole action on the committed name, gate first (another collision
 * asks again).
 */
export async function synthesize(): Promise<void> {
  const { service } = synthStore.get();
  if (service.status !== "connected" || service.client === null) return;

  const { en, cjk } = selectedPicks();
  if (!en || !cjk) {
    failBeforeBuild("请先选择英文字体与中文字体，再进行合成。");
    return;
  }

  // Round 24 (owner item 2): the row — and with it the build panel —
  // appears AT THE CLICK. Path resolution, the same-name probe, and
  // the submit all settle it afterwards; the click used to await them
  // first, so the panel (its animation included) only showed after
  // whatever they cost. A failure settles this row like any build
  // error; the same-name gate drops it and hands off to the card.
  const workspace = store.get();
  const pendingRow = newBuildRow(normalizeFamilyName(workspace.outputFamily || "ChHsich"));
  pendingRow.sourceNames = { base: fontDisplayName(en), "donor-0": fontDisplayName(cjk) };
  addBuild(pendingRow);

  // Resolve both picks to recipe slots BEFORE anything builds — catalog
  // picks become catalog-family references the service resolves against
  // its own manifest; everything else names an on-disk path, and a font
  // the service cannot see must fail here, as inline text, instead of
  // as a build that dies for a cryptic reason. The gate also needs the
  // slots: the draft's resolved format decides the target's extension
  // (a family pick packages the weight matrix as ttc).
  const settlePending = (message: string): void => {
    patchBuild(pendingRow.id, { status: "error", error: message });
  };
  const enSlot = await resolvePickSlot(en, "base");
  if (enSlot === null) {
    settlePending(`无法定位字体文件路径：${en.fileName}，服务目录中不存在。`);
    return;
  }
  const cjkSlot = await resolvePickSlot(cjk, "donor");
  if (cjkSlot === null) {
    settlePending(`无法定位字体文件路径：${cjk.fileName}，服务目录中不存在。`);
    return;
  }

  const draft = buildWorkspaceDraft({ en: enSlot, cjk: cjkSlot }, { en, cjk }, workspace);

  // The GATE: does a file already sit at the target this name resolves
  // to? No collision → build as today. A collision → NO build starts;
  // the pending row goes away and the card asks, and only a choice
  // builds (round 17's rule — never a silent overwrite, never a silent
  // suffix — now answered before the minutes-long build, not after it).
  const suggested = `${draft.output.family}.${artifactExt(draft.output.format)}`;
  let probe: ArtifactProbe;
  try {
    probe = await probeArtifact(suggested);
  } catch (err) {
    settlePending(`无法检查输出位置：${String(err)}`);
    return;
  }
  if (synthStore.get().builds.find((row) => row.id === pendingRow.id)?.status !== "queued") return;
  if (probe.exists) {
    removeBuild(pendingRow.id);
    askRenameOrBuild(draft, probe, pendingRow.sourceNames);
    return;
  }
  await runBuild(draft, probe, pendingRow);
}

/**
 * Submit one resolved draft, poll it to completion, and save the
 * artifact. `overwriteApproved` marks a build that already answered
 * the same-name gate with 直接覆盖 (its save writes exactly like the
 * old explicit overwrite); every other build re-probes at the save —
 * a name that came free at the click but was taken by the time the
 * artifact landed (another build's save, an external write) settles
 * the row as built-but-unsaved rather than silently overwriting. In
 * the normal flow the click-time gate means that re-probe never fires.
 */
async function runBuild(
  draft: ReturnType<typeof defaultDraft>,
  target: ArtifactProbe,
  row: BuildRow,
): Promise<void> {
  const client = synthStore.get().service.client;
  const fail = (message: string): void => {
    patchBuild(row.id, { status: "error", error: message });
  };
  if (client === null) return fail("本地服务已断开，请重新连接后再合成。");

  let submitted;
  try {
    // Ticket #29: submit-time validation on the serve IS the recipe
    // gate — a rejection (the strict parser's own message) lands in
    // the row as inline text, no local mirror ran first. Round 41: the
    // placeholder id can be cancelled mid-flight — publish the service
    // id as soon as the response lands, null on rejection.
    const submission = client.submit(recipeJson(draft));
    pendingSubmissions.set(row.id, submission.then((doc) => doc.id, () => null));
    submitted = await submission;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    pendingSubmissions.delete(row.id);
    return;
  }

  // The service id supersedes the local placeholder id. Round 41: the
  // rendezvous entry stays RESOLVED under the placeholder for the
  // session — a confirm card (or any captured row object) can still
  // hold the placeholder id after the swap, and its cancel must reach
  // the real build. Entries are two id strings per build ever
  // submitted; no cleanup needed at any memory scale that matters.
  const deadId = row.id;
  pendingSubmissions.set(deadId, Promise.resolve(submitted.id));
  const sourcePaths = [...new Set([draft.base, ...draft.donors].flatMap((slot) =>
    slot.faces?.map((member) => member.path) ?? [slot.path]
  ).filter(Boolean))];
  const live: BuildRow = { ...row, id: submitted.id, sourcePaths };
  synthStore.set({
    builds: synthStore
      .get()
      .builds.map((candidate) => (candidate.id === deadId ? live : candidate)),
  });
  try {
    await monitorBuild(client, live, target, draft.output.format);
  } finally {
    pendingSubmissions.delete(deadId);
  }
}

async function monitorBuild(
  client: ServeClient, row: BuildRow, target: ArtifactProbe, requestedFormat: string,
): Promise<void> {
  const id = row.id;

  // Poll until settled: 250ms while running, 1Hz while queued.
  const deadline = Date.now() + BUILD_TIMEOUT_MS;
  for (;;) {
    let doc;
    try {
      doc = await client.build(id);
    } catch (err) {
      patchBuild(id, {
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    patchBuild(id, {
      // A completed service job still has to reach the user's destination.
      status: doc.status === "done" ? "saving" : doc.status,
      stage: doc.stage,
      // Round 13's live facts: the serve's doc carries the current
      // stage's quantitative readout in `facts` — WITHOUT forwarding
      // it here the panel's two fact spans stay hidden forever (the
      // r5 regression: the field was dropped from this patch and the
      // stage-fact lines vanished). Null when the serve carries none.
      stageFacts: doc.facts ?? null,
      previewIndex: doc.font?.preview_index,
      queuePosition: doc.queue_position,
      error: doc.error,
    });
    if (doc.status === "failed") return;
    // Round 19: a cancelled build is settled — the row renders 已取消,
    // nothing is saved, and this poll loop stands down.
    if (doc.status === "cancelled") return;
    if (doc.status === "done") break;
    if (Date.now() > deadline) {
      patchBuild(id, { status: "error", error: "构建超时。" });
      return;
    }
    await sleep(doc.status === "queued" ? QUEUED_POLL_MS : RUNNING_POLL_MS);
  }

  // Fetch the report, then hand the build identity to the platform's
  // DEFAULT-PATH saver (round 12: the configured output directory, no
  // dialog anywhere in the saving path — a dialog is never a
  // dependency of saving). Round 18: the same-name DECISION was made
  // at the click — a 直接覆盖 build writes through (the overwrite
  // happens here, at the save, exactly like the old explicit
  // overwrite); anything else re-probes defensively and, on a name
  // that was taken in the meantime, writes NOTHING (the row settles
  // as built-but-unsaved, the artifact stays in the service's
  // scratch, retrievable from the row's 另存为).
  let report: ReportDocument;
  try {
    report = await client.report(id);
  } catch (err) {
    patchBuild(id, {
      status: "error", stage: "reporting", error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  try {
    const filename = row.family;
    // Round 12: the saved line shows the artifact's ACTUAL format —
    // what the report read back (family picks package the whole weight
    // matrix as ttc); anything the schema did not name falls back to ttf.
    const format = report.output?.format ?? requestedFormat;
    const suggested = `${filename}.${artifactExt(format)}`;
    const overwriteApproved = target.exists && artifactExt(requestedFormat) === artifactExt(format);
    if (!overwriteApproved) {
      const probe = await probeArtifact(suggested, target.directory);
      if (probe.exists) {
        patchBuild(id, {
          status: "done", savedPath: null, report, savedNotice: "已有同名文件，请另存为。",
        });
        return;
      }
    }
    await settleSaved(row, suggested, builtFont(client, id, report), report, overwriteApproved, target.directory);
  } catch (err) {
    // The service still has the completed build. Keep its report and
    // offer Save As so a bad destination does not force a new merge.
    const message = err instanceof Error ? err.message : String(err);
    patchBuild(id, {
      status: "done", report, savedPath: null, error: `无法保存：${message}`,
    });
  }
}

/** The desktop shell can save by id without materializing a browser response. */
function builtFont(client: ServeClient, id: string, report: ReportDocument | null): BuiltFont {
  return { buildId: id, sha256: report?.output?.sha256, download: () => client.font(id) };
}

/**
 * Save through the default path and settle the row with the outcome.
 * `overwroteSameName` (the 直接覆盖 write-through) badges the row's
 * notice: an overwrite targets the very path an EARLIER row already
 * displays, and both rows would otherwise render byte-identical saved
 * paths — indistinguishable by eye (the f12 finding). The badge rides
 * the SAME notice channel the 另存为 fallback uses; a real saver
 * notice still wins, because it says where the file actually went.
 */
async function settleSaved(
  row: BuildRow,
  suggested: string,
  font: BuiltFont,
  report: ReportDocument,
  overwroteSameName = false,
  directory?: string,
): Promise<void> {
  const result = await saveArtifact(suggested, font, {
    overwrite: overwroteSameName, directory, sources: row.sourcePaths,
  });
  patchBuild(row.id, {
    status: result.saved ? "saved" : "done",
    savedPath: result.path,
    savedNotice:
      result.notice ?? (overwroteSameName ? "已覆盖同名文件" : null),
    report,
  });
}

/**
 * Ask about a same-name target AT THE CLICK (round 18, owner item 4;
 * the round-17 card moved before the build; round 19 joins the
 * standard countdown). One message card names the exact colliding
 * path and offers BOTH paths — 改个名字 (the font-name input takes
 * the focus and flashes; the build starts itself once the new name is
 * committed, re-probed first) and 直接覆盖 (the build proceeds on the
 * exact draft that was probed; its save overwrites the colliding
 * file — the round-19 label says 覆盖, matching what the save does,
 * danger-toned for the same reason). The card rides the message
 * system's standard ~6s countdown with hover-pause (round 19, item
 * 2): a timeout counts as dismissal — no build starts, exactly like
 * the ×. Neither action is the default.
 */
function askRenameOrBuild(
  draft: ReturnType<typeof defaultDraft>,
  target: ArtifactProbe,
  sourceNames: BuildRow["sourceNames"],
): void {
  appMessages().push({
    icon: "warn",
    title: "已有同名文件",
    reason: target.path,
    actions: [
      {
        label: "改个名字",
        onClick: () => armRenameBuild(),
      },
      {
        label: "直接覆盖",
        tone: "danger",
        onClick: () => {
          const row = { ...newBuildRow(draft.output.family), sourceNames };
          addBuild(row);
          void runBuild(draft, target, row);
        },
      },
    ],
  });
}

/**
 * The 改个名字 path: the field takes the focus and flashes, and the
 * build starts itself once the user COMMITS a new name — the input's
 * `change` event (Enter / blur, and only when the value actually
 * changed), so nothing builds while the user is still typing. The
 * re-run is the whole synthesize action on the fresh name: the gate
 * probes again, and another collision asks again rather than building
 * onto a taken name.
 */
function armRenameBuild(): void {
  const input = flashFontNameInput();
  if (input === null) return;
  input.addEventListener(
    "change",
    () => {
      void synthesize();
    },
    { once: true },
  );
}

/** An explicit copy leaves the collection's saved path and report intact. */
export async function saveBuildFaceAs(id: string, index: number): Promise<string> {
  const { service, builds } = synthStore.get();
  const row = builds.find((candidate) => candidate.id === id);
  const slot = row?.report?.weights?.find((item) => item.index === index);
  const client = service.client;
  if (!row || !client || !slot?.weight || row.report?.output?.format !== "ttc") {
    return "合成结果不可用，请重新合成。";
  }
  try {
    const info = await client.prepareFace(id, index);
    const style = slot.style === "italic" ? "-Italic" : "";
    const name = `${row.family || "ChHsich"}-${slot.weight}${style}.${info.format}`;
    const font: BuiltFont = {
      buildId: id, faceIndex: index, sha256: info.sha256,
      download: () => client.font(id, index),
    };
    const sources = [...(row.sourcePaths ?? [])];
    if (row.savedPath) sources.push(row.savedPath);
    const result = await saveArtifactAs(name, font, sources).catch((error) => {
      if (error instanceof ArtifactWriteError) throw error;
      return saveArtifact(name, font, { sources });
    });
    return result.saved ? `已另存为 ${result.path ?? name}` : (result.notice ?? "");
  } catch {
    return "无法另存该字重，请检查保存位置或重新合成。";
  }
}

/**
 * The 另存为 affordance (round 12): re-fetch the built font from the
 * service and hand it to the DIALOG flow. A canceled dialog changes
 * nothing; a dialog that cannot open or errors (headless Linux, a
 * broken dialog backend) falls back to the DEFAULT path with a plain
 * notice — the artifact stays on disk either way. The row rides the
 * same "saving" handoff state the initial save used, so the stepper
 * keeps its lit segments and 保存输出 pulses (item 2's model applies
 * verbatim). Never throws: outcomes land in the row as inline text.
 */
export async function saveBuildAs(id: string): Promise<void> {
  const { service, builds } = synthStore.get();
  const row = builds.find((candidate) => candidate.id === id);
  if (row === undefined || service.client === null) return;
  if (row.status !== "saved" && row.status !== "done") return;
  const extension = artifactExt(row.report?.output?.format ?? "ttf");
  const suggested = `${row.family || "ChHsich"}.${extension}`;
  const restore = row.savedPath === null ? ("done" as const) : ("saved" as const);
  patchBuild(id, { status: "saving", error: null, savedNotice: null });
  try {
    // The service owns the artifact bytes (its build scratch keeps the
    // newest finished builds); the row never carries multi-MB blobs.
    const font = builtFont(service.client, id, row.report);
    try {
      const result = await saveArtifactAs(suggested, font, row.sourcePaths);
      if (!result.saved) {
        // A canceled dialog leaves the row exactly as it was.
        patchBuild(id, {
          status: restore,
          error: result.notice ? null : row.error,
          savedNotice: result.notice ?? row.savedNotice,
        });
        return;
      }
      patchBuild(id, {
        status: "saved",
        savedPath: result.path,
        savedNotice: result.notice ?? null,
      });
    } catch (err) {
      if (err instanceof ArtifactWriteError) throw err;
      const fallback = await saveArtifact(suggested, font, { sources: row.sourcePaths });
      patchBuild(id, {
        status: fallback.saved ? "saved" : restore,
        savedPath: fallback.path ?? row.savedPath,
        savedNotice: fallback.saved
          ? "保存对话框不可用，已保存到默认位置。"
          : (fallback.notice ?? "无法另存，请重试。"),
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A failed copy must not invalidate a file already on disk.
    patchBuild(id, restore === "saved"
      ? { status: restore, savedNotice: `无法另存：${message}` }
      : { status: restore, error: `无法另存：${message}` });
  }
}
