import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const journeyAssets = resolve(process.env.FONTALLOY_RUN_ASSETS ?? resolve(root, "assets"));

/** Read the actual saved TTC independently of the UI, service and report. */
export async function verifyJourneyFont(
  path: string,
  { mediumPair, subsetDir }: { mediumPair?: boolean; subsetDir?: string } = {},
): Promise<void> {
  const local = resolve(root, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const python = process.env.FONTALLOY_PYTHON ?? (existsSync(local) ? local : "python");
  const { stdout } = await promisify(execFile)(python, [
    resolve(root, "gui/scripts/check_journey_font.py"),
    path,
    subsetDir ?? resolve(journeyAssets, "fonts"),
    ...(subsetDir ? ["--subset"] : []),
    ...(mediumPair ? ["--medium-pair"] : []),
  ], { cwd: root });
  console.log("Verified source outlines, advances and baseline in slots", stdout.trim());
}
