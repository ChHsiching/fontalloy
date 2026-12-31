/** Translate the synthesis controls to the core recipe. */
import type { LoadedFont, SynthesisSettings } from "../state";
import type { RecipeDraft } from "./model";

type Members = NonNullable<LoadedFont["members"]>;

/**
 * The save dialog needs the extension before a build is submitted. Only
 * distinguish one slot from many here. The core chooses every actual face,
 * including the containers borrowed for donor-only weights (ADR-0006).
 */
function needsCollection(
  mode: SynthesisSettings["weightMode"],
  base: Members,
  donor: Members,
): boolean {
  if (!base.length) return false;
  if (mode === "donor" && donor.length) {
    const weight = donor[0]!.weight;
    if (donor.some((f) => f.weight !== weight)) return true;
    const styles = new Set(base
      .filter((f) => f.weight === weight || donor.some((d) => d.italic === f.italic))
      .map((f) => f.italic));
    return styles.size > 1;
  }
  if (base.length > 1) return true;
  const only = base[0]!;
  return mode === "nearest" && donor.some(
    (f) => f.italic === only.italic && f.weight !== only.weight
  );
}

export function applySettingsToDraft(
  draft: RecipeDraft,
  settings: SynthesisSettings,
  base: Members,
  donor: Members,
): void {
  draft.normalization.mode = settings.baseline;
  draft.normalization.widthFactor = settings.cjkWidth;
  if (settings.weightMode !== "nearest") draft.weightMode = settings.weightMode;
  draft.output.format = settings.outputFormat === "auto"
    ? (needsCollection(settings.weightMode, base, donor) ? "ttc" : "ttf")
    : settings.outputFormat;
}
