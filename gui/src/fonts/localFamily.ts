/**
 * Local families by scan (ticket #34; ticket #36 closes the last byte
 * flow): EVERY local-load entry point hands the serve's local-font
 * scan something it can name — absolute PATHS (the native dialog, the
 * typed path) or the file's own BYTES through the upload endpoint (the
 * plain browser's file input, which has no paths). Both return the
 * SAME family documents — real name-table identity, weight/style,
 * server-side TTC expansion, one face per (weight, style) slot with
 * the side-cut drops already applied, run-length coverage intervals —
 * and drive the SAME URL FontFace registration the catalog pick path
 * uses. The page never reads a picked file's bytes: the scan is JSON
 * or a streamed upload in, documents out, and a face streams from the
 * serve only when something renders in its weight/style slot.
 *
 * The module's older role — same-directory sibling discovery (round
 * 13, owner item 7) — died with the byte fallback: files submitted
 * together pool into their shared family SERVER-SIDE, so a
 * multi-select dialog pick or a multi-file upload loads the whole
 * family without any page-side sweep.
 */

import { store, type LoadedFont, type CpIntervals } from "../state";
import { SIDECAR_TIMEOUT_ERROR, synthStore } from "../service/state";
import { connectService } from "../service/synthesize";
import {
  registerCatalogUrlFaces,
  availableCssFamily,
  loadDefaultSlotWithBudget,
  describeFontFileFailure,
} from "./registry";
import { readConfig } from "../platform/config";
import type { LocalFontsDocument } from "../service/client";

/** What a local load run registered (the picker's outcome card). */
export interface LocalLoadOutcome {
  /**
   * The pick: the FIRST family's representative record, when at least
   * one family registered. The caller selects it in the hosting slot.
   */
  representative: LoadedFont | null;
  /** Per-file failure lines (无法加载 file：…), for the picker. */
  failures: string[];
  /** FontFaces this run put on document.fonts. */
  faces: number;
  /** Distinct name-table families the run's files span. */
  families: number;
  /**
   * The faces' total glyph count (the scan's own maxp counts summed
   * over every registered face) — the outcome card's 字形 figure.
   */
  glyphs: number;
}

/** Options for the load entry points. */
export interface LocalLoadOptions {
  /**
   * Per-face progress: called with the faces completed so far and the
   * run's planned face total, in the same two phases the picker's
   * footer renders — `reading` (the scan request is out; the count
   * scale is the submitted files) then `registering` (the returned
   * faces register onto document.fonts, one tick per face). The first
   * call of each phase is (0, total).
   */
  onProgress?: (
    loaded: number,
    total: number,
    phase?: "reading" | "registering",
  ) => void;
}

/** Keep an early pick and give a known address one fresh probe on user
 * action. Never upload until the endpoint identifies itself as FontAlloy. */
async function localClient() {
  if (synthStore.get().service.status === "connecting") await connectService();
  const service = synthStore.get().service;
  if (service.url && (service.status === "unavailable" || service.status === "sidecar-timeout")) {
    await connectService();
  }
  const { client, status } = synthStore.get().service;
  if (client === null) {
    if (status === "sidecar-timeout") throw new Error(SIDECAR_TIMEOUT_ERROR);
    throw new Error("本地字体加载需要本地服务，当前未连接。");
  }
  return client;
}

/** Let the service group the exact files submitted in the native dialog. */
export async function registerLocalFontPaths(
  paths: readonly string[],
  options: LocalLoadOptions = {},
): Promise<LocalLoadOutcome> {
  const client = await localClient();
  if (paths.length > 0) options.onProgress?.(0, paths.length, "reading");
  const document = await client.localFonts(paths);
  return registerScannedFamilies(document, options);
}

/**
 * The browser fallback's local loading (ticket #36): the picked File
 * objects themselves stream to the serve's upload endpoint — the page
 * NEVER constructs an ArrayBuffer (the fetch body IS the File; the
 * browser streams it) — and the returned documents register exactly
 * like a path pick. One upload per file, sequentially, so a
 * multi-file pick pools its families server-side per request and the
 * progress scale stays the picked file count.
 */
export async function registerLocalFontFiles(
  files: readonly File[],
  options: LocalLoadOptions = {},
): Promise<LocalLoadOutcome> {
  const client = await localClient();
  const failures: string[] = [];
  if (files.length > 0) options.onProgress?.(0, files.length, "reading");
  let read = 0;
  let merged: LocalFontsDocument = { families: [], skipped: [] };
  for (const file of files) {
    try {
      const document = await client.localFontsUpload(file);
      merged = {
        families: [...merged.families, ...document.families],
        skipped: [...merged.skipped, ...document.skipped],
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // The upload rejection carries the serve's wrapped, path-bearing
      // verdict; the failure card renders the cleaned one-line form.
      failures.push(describeFontFileFailure(file.name, reason).summary);
    }
    read++;
    options.onProgress?.(read, files.length, "reading");
  }
  // Each upload was scanned separately. Resolve duplicate weight/style
  // slots across the selection in the same cached scan as a native pick.
  if (files.length > 1) {
    const paths = new Set(merged.families.flatMap((family) =>
      family.cuts.flatMap((cut) => cut.faces.map((face) => face.path))
    ));
    if (paths.size > 1) {
      const pooled = await client.localFonts([...paths]);
      merged = { families: pooled.families, skipped: [...merged.skipped, ...pooled.skipped] };
    }
  }
  const outcome = await registerScannedFamilies(merged, options);
  return { ...outcome, failures: [...failures, ...outcome.failures] };
}

/** The shared registration over one scan's family documents. */
async function registerScannedFamilies(
  scanDocument: LocalFontsDocument,
  options: LocalLoadOptions = {},
): Promise<LocalLoadOutcome> {
  const reason = (err: unknown): string =>
    err instanceof Error ? err.message : String(err);
  // One macrotask between faces — the event loop serves input between
  // every step. The test seam's delay rides the same yield.
  const delayMs = readConfig().testFontLoadDelayMs ?? 0;
  const yieldBetweenFaces = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, delayMs));
  const failures: string[] = [];
  for (const skip of scanDocument.skipped) {
    failures.push(describeFontFileFailure(skip.path, reason(skip.error)).summary);
  }

  const groups = scanDocument.families.filter((doc) => doc.cuts[0]?.faces.length);
  const total = groups.reduce((sum, doc) => sum + doc.cuts[0]!.faces.length, 0);
  if (total > 0) options.onProgress?.(0, total, "registering");

  let representative: LoadedFont | null = null;
  let faces = 0;
  let glyphs = 0;
  for (const doc of groups) {
    const family = doc.family;
    const cut = doc.cuts[0]!;
    const group = cut.faces;
    const rep = group.find((face) =>
      face.path === cut.representative_path && face.face_index === cut.representative_index
    )
      ?? group.find((face) => face.weight === 400 && !face.italic)
      ?? group.find((face) => face.file === cut.representative)
      ?? group[0]!;
    const display = doc.display_name ?? family;
    const record: LoadedFont = {
      cssFamily: availableCssFamily(family),
      family,
      names: { family: display, display },
      fileName: rep.file,
      origin: "local",
      path: rep.path,
      intervals: rep.coverage.intervals as unknown as CpIntervals,
      placeholderIntervals: rep.coverage.placeholder_intervals as unknown as CpIntervals,
      members: group.map((face) => ({
        path: face.path, face: face.face_index, weight: face.weight, italic: face.italic,
      })),
    };
    for (const face of group) {
      registerCatalogUrlFaces(record.cssFamily, [{
        url: face.href,
        weight: face.weight,
        style: face.italic ? "italic" : "normal",
      }]);
      glyphs += face.glyphs;
      options.onProgress?.(++faces, total, "registering");
      await yieldBetweenFaces();
    }
    store.set({ fonts: [...store.get().fonts, record] });
    representative ??= record;
  }

  // The rendered default slot of the FIRST new family is awaited —
  // the pick renders in it immediately, and a face the serve can no
  // longer serve surfaces here instead of as a silent blank. The
  // shared abort budget rides it (a parked byte fetch must fail
  // loudly, never hang the load). An evicted face must not be selected.
  const first = representative;
  if (first !== null) {
    try {
      await loadDefaultSlotWithBudget(first.cssFamily);
    } catch (err) {
      representative = null;
      failures.push(`无法加载 ${first.family}：${reason(err)}`);
    }
  }
  return { representative, failures, faces, families: groups.length, glyphs };
}
