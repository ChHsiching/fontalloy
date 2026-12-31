/**
 * The artifact saver (issue #16, round 12): hands a built font to the
 * platform.
 *
 * Round 12 (owner-ratified direction) splits saving into two flows:
 *
 * - **The default-path save (`saveArtifact`)** — what synthesis uses.
 *   The font writes straight into the CONFIGURED output directory (the
 *   设置 entry 输出目录; default `<OS Downloads>/fontalloy`, resolved
 *   by the Rust shell) with NO dialog anywhere in the path. The
 *   completion line shows the full path; a dialog is never a
 *   dependency of saving.
 * - **The 另存为 save (`saveArtifactAs`)** — the explicit export: the
 *   NATIVE save dialog (`prepare_save`, Rust side) picks a path. Both
 *   flows pass the build id and report checksum to `save_artifact`.
 *   The shell streams directly from the sidecar to a staged file.
 *   When the dialog is unavailable or errors (headless
 *   Linux, a broken dialog backend) the CALLER falls back to the
 *   default path with a plain notice (see synthesize.ts).
 *
 * Backends, in priority order:
 * 1. An injected saver (`window.__FONTALLOY_CONFIG__.saveArtifact` /
 *    `saveArtifactAs`) — the Playwright suites route these through
 *    `page.exposeFunction` so the saved file lands on real disk where
 *    the test can parse it.
 * 2. Tauri: the commands above.
 * 3. Plain browser: an anchor download (the browser's own save flow) —
 *    both flows map onto it here; the browser manages where downloads
 *    land, so the 输出目录 setting does not render on this target.
 */

import {
  isTauri,
  readConfig,
  type ArtifactProbe,
  type ArtifactSaver,
  type ArtifactSaveResult,
} from "./config";

export type { ArtifactProbe, ArtifactSaveResult };

/* ---------------- output directory (the 设置 entry 输出目录) ------------- */

/** The localStorage key holding the user's output-directory override. */
export const OUTPUT_DIR_KEY = "fontalloy.outputDir";

/** The persisted override, when the user changed the output directory. */
export function configuredOutputDir(): string | null {
  try {
    const value = localStorage.getItem(OUTPUT_DIR_KEY);
    return value !== null && value.trim() !== "" ? value : null;
  } catch {
    // Storage unavailable (privacy mode): behave as if never configured.
    return null;
  }
}

/** Persist (or, with null, clear) the output-directory override. */
export function setConfiguredOutputDir(dir: string | null): void {
  try {
    if (dir === null) localStorage.removeItem(OUTPUT_DIR_KEY);
    else localStorage.setItem(OUTPUT_DIR_KEY, dir);
  } catch {
    // A failed persist degrades to the default directory next launch.
  }
}

/**
 * The directory the default-path save writes into, RIGHT NOW: the
 * persisted override when one is set, else the shell's default
 * (`<OS Downloads>/fontalloy`, created on demand — see
 * `default_output_dir` in the Rust shell). Tauri only; the web target
 * never asks (its save is the browser download).
 */
export async function resolveOutputDir(): Promise<string> {
  const override = configuredOutputDir();
  if (override !== null) return override;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("default_output_dir");
}

/**
 * Open the native directory picker for the 输出目录 setting.
 * The chosen directory (null when canceled); throws when no dialog
 * could be opened at all.
 */
export async function pickOutputDir(): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return (await invoke<string | null>("pick_output_dir")) as string | null;
}

/* ---------------- the savers ---------------- */

export interface BuiltFont {
  buildId: string;
  faceIndex?: number;
  sha256: string | undefined;
  download(): Promise<Response>;
}

/**
 * The same-name collision pre-flight (round 17, owner item 3): does a
 * file already sit at the default-path save target this name resolves
 * to? Runs BEFORE any write — the caller asks the user when it fires,
 * never silently overwriting or suffixing. Backends mirror the savers:
 * the injected prober (tests, against a real save directory), the
 * Tauri `artifact_exists` command (which joins the configured output
 * dir and stats the target), and — on the plain web target — always
 * "no": the browser's own download manager renames on its own, so
 * there is no collision for the app to ask about.
 */
export async function probeArtifact(
  suggestedName: string,
  directory?: string,
): Promise<ArtifactProbe> {
  const injected = readConfig().probeArtifact;
  if (injected !== undefined) return injected(suggestedName);
  if (isTauri()) {
    const dir = directory ?? await resolveOutputDir();
    const { invoke } = await import("@tauri-apps/api/core");
    const [exists, path] = await invoke<[boolean, string]>(
      "artifact_exists",
      { dir, name: suggestedName },
    );
    return { exists, path, directory: dir };
  }
  return { exists: false, path: suggestedName };
}

interface SaveOptions {
  directory?: string;
  overwrite?: boolean;
  sources?: string[];
}

interface SaveTicket {
  path: string;
  token: string;
}

/** The dialog opened successfully but writing the chosen file failed.
 * Do not divert this case into the default-directory fallback. */
export class ArtifactWriteError extends Error {}

async function writeTicket(ticket: SaveTicket, font: BuiltFont): Promise<ArtifactSaveResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    if (!font.sha256) throw new Error("合成报告不完整，请重新合成。");
    const saved = await invoke<boolean>("save_artifact", {
      token: ticket.token, buildId: font.buildId, sha256: font.sha256,
      ...(font.faceIndex === undefined ? {} : { faceIndex: font.faceIndex }),
    });
    return saved
      ? { saved: true, path: ticket.path }
      : { saved: false, path: null, notice: "已有同名文件，请另存为。" };
  } catch (error) {
    await invoke("discard_save", { token: ticket.token }).catch(() => {});
    throw new ArtifactWriteError(error instanceof Error ? error.message : String(error));
  }
}

async function tauriSaveToDefault(
  suggestedName: string,
  font: BuiltFont,
  options: SaveOptions,
): Promise<ArtifactSaveResult> {
  const dir = options.directory ?? await resolveOutputDir();
  const { invoke } = await import("@tauri-apps/api/core");
  // A save ticket binds the target even when multiple builds finish together.
  const ticket = await invoke<SaveTicket>("park_save_path", {
    dir,
    name: suggestedName,
    overwrite: options.overwrite ?? false,
    sources: options.sources ?? [],
  });
  return writeTicket(ticket, font);
}

async function tauriSaveWithDialog(
  suggestedName: string,
  font: BuiltFont,
  sources: string[],
): Promise<ArtifactSaveResult> {
  const { invoke } = await import("@tauri-apps/api/core");
  const ticket = await invoke<SaveTicket | null>("prepare_save", {
    defaultName: suggestedName,
    sources,
  });
  if (ticket === null) return { saved: false, path: null };
  return writeTicket(ticket, font);
}

async function readDownload<T>(
  font: BuiltFont,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  try {
    return await read(await font.download());
  } catch (error) {
    // A failed transfer must not trigger the unavailable-dialog fallback.
    throw new ArtifactWriteError(error instanceof Error ? error.message : String(error));
  }
}

async function browserSave(
  suggestedName: string,
  font: BuiltFont,
  injected?: ArtifactSaver,
): Promise<ArtifactSaveResult> {
  if (injected) {
    const bytes = await readDownload(font, (response) => response.arrayBuffer());
    return injected(suggestedName, new Uint8Array(bytes));
  }
  const blob = await readDownload(font, (response) => response.blob());
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { saved: true, path: suggestedName };
}

/**
 * Save one built artifact through the platform's DEFAULT-PATH flow —
 * the configured output directory, never a dialog.
 */
export async function saveArtifact(
  suggestedName: string,
  font: BuiltFont,
  options: SaveOptions = {},
): Promise<ArtifactSaveResult> {
  const injected = readConfig().saveArtifact;
  if (!injected && isTauri()) return tauriSaveToDefault(suggestedName, font, options);
  return browserSave(suggestedName, font, injected);
}

/**
 * Save one built artifact through the EXPLICIT 另存为 flow — the
 * native save dialog. A canceled dialog resolves `{saved: false}`;
 * a dialog that cannot open REJECTS (the caller falls back to the
 * default path with a plain notice).
 */
export async function saveArtifactAs(
  suggestedName: string,
  font: BuiltFont,
  sources: string[] = [],
): Promise<ArtifactSaveResult> {
  const injected = readConfig().saveArtifactAs;
  if (!injected && isTauri()) return tauriSaveWithDialog(suggestedName, font, sources);
  return browserSave(suggestedName, font, injected);
}
