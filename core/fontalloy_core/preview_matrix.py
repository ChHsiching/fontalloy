"""Plan workspace text faces from the same inputs as a build."""

from __future__ import annotations

import json
import tempfile
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

from fontalloy_core.errors import BuildError
from fontalloy_core.family_docs import FaceScan, FamilyDocuments
from fontalloy_core.load import FaceInfo, aggregate_families, resolve_slot_faces
from fontalloy_core.local_fonts import LocalFonts
from fontalloy_core.matrix import matrix_keys, nearest_info
from fontalloy_core.normalize import (
    PLAIN,
    DonorScale,
    NormalizationOptions,
    NormalizationPlan,
)
from fontalloy_core.recipe import FontRef, Recipe


@dataclass(frozen=True)
class Preview:
    slots: int
    weight: int
    italic: bool
    faces: dict[str, FaceScan]
    scales: dict[str, float]
    grid: NormalizationPlan | None
    upem: int

    def document(self) -> dict[str, Any]:
        return {
            "slots": self.slots,
            "weight": self.weight,
            "italic": self.italic,
            "faces": {
                key: {
                    "weight": face.info.weight,
                    "italic": face.info.italic,
                    "scale": self.scales.get(key, 1),
                    "intervals": face.intervals,
                    "placeholder_intervals": face.placeholder_intervals,
                }
                for key, face in self.faces.items()
            },
        }


def pick_scans(
    recipe: Recipe, cache: LocalFonts, catalog: FamilyDocuments | None = None
) -> dict[str, list[FaceScan]]:
    """Read coverage from the same stamped, quota-isolated scan as a pick."""
    refs = {"base": recipe.base}
    refs.update({f"donor-{i}": ref for i, ref in enumerate(recipe.donors)})

    def paths(ref: FontRef) -> tuple[Path, ...]:
        return ref.paths or ((ref.path,) if ref.path is not None else ())

    inputs = [p for ref in refs.values() for p in paths(ref)]
    known = catalog.preview_scans(inputs) if catalog else {}
    batch = cache.scan_paths([p for p in inputs if str(p) not in known])
    batch.update(known)
    picks: dict[str, list[FaceScan]] = {}
    for key, ref in refs.items():
        faces = []
        for path in paths(ref):
            result = batch[str(path)]
            if isinstance(result, str):
                raise BuildError(result)
            indices = {face.info.face_index: face for face in result}
            wanted = list(indices)
            if ref.face is not None:
                wanted = [ref.face]
            elif ref.faces:
                wanted = [i for p, i in ref.faces if p == path]
            for index in wanted:
                if index not in indices:
                    raise BuildError(f"missing face index {index} in {path}")
                faces.append(indices[index])
        if not faces:
            raise BuildError(f"no font faces found for {key}")
        picks[key] = faces
    return picks


def plan_preview(
    recipe: Recipe, picks: dict[str, list[FaceScan]], *, requested: int = 400,
) -> Preview:
    """Match an output slot, then apply the build's borrowing rules to it."""
    pools: dict[str, list[FaceInfo]] = {}
    lookup = {}
    for key, group in picks.items():
        infos = [face.info for face in group]
        families = aggregate_families(infos)
        if len(families) != 1:
            raise BuildError(f"{key} carries multiple families. Select a single family.")
        pools[key] = resolve_slot_faces(infos)[0] if key == "base" else list(families[0].faces)
        lookup.update({id(face.info): face for face in group})

    slots = matrix_keys(
        pools["base"],
        [face for key, group in pools.items() if key != "base" for face in group],
        union=recipe.base.face is None and recipe.weight_mode != "base",
        donor_only=recipe.weight_mode == "donor",
    )
    # Headings request an emphasized face. As when displaying the saved
    # family, try heavier faces before falling back to a lighter one.
    def rank(slot: tuple[int, bool]) -> tuple[bool, bool, int, int]:
        weight, italic = slot
        return (italic, requested > 500 and weight < requested, abs(weight - requested), weight)

    weight, italic = min(slots, key=rank)
    selected = {
        key: lookup[id(nearest_info(group, weight, italic))]
        for key, group in pools.items()
    }
    if recipe.normalization.mode == PLAIN or not recipe.donors:
        return Preview(len(slots), weight, italic, selected, {}, None, 0)

    # Non-default schools need outline measurements. Rule changes reuse
    # the measurements, and a changed file invalidates them by identity.
    sources = []
    for key, face in selected.items():
        info = face.info
        try:
            stat = info.path.stat()
        except OSError as exc:
            raise BuildError(f"cannot read preview source {info.path}: {exc}") from None
        sources.append((key, str(info.path), info.face_index, stat.st_mtime_ns, stat.st_size))
    upem, grid = _measure(tuple(sources), recipe.normalization)
    scales = {key: scale.k or 1 for key, scale in grid.donor_scales.items()}
    return Preview(len(slots), weight, italic, selected, scales, grid, upem)


@lru_cache(maxsize=32)
def _measure(
    sources: tuple[tuple[str, str, int, int, int], ...], options: NormalizationOptions
) -> tuple[int, NormalizationPlan]:
    from fontalloy_core.quota import run_worker

    with tempfile.TemporaryDirectory(prefix="fontalloy-measure-") as folder:
        out = Path(folder) / "measure.json"
        run_worker({
            "command": "measure-preview",
            "sources": [[key, path, index] for key, path, index, _, _ in sources],
            "options": asdict(options),
            "out": str(out),
        })
        try:
            values = json.loads(out.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise BuildError("the preview measurement worker did not finish") from None
    if "error" in values:
        raise BuildError(values["error"])
    plan = values["plan"]
    plan["options"] = options
    plan["donor_scales"] = {
        key: DonorScale(**value) for key, value in plan["donor_scales"].items()
    }
    return values["upem"], NormalizationPlan(**plan)
