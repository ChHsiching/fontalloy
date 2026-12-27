"""Plan workspace text faces from the same inputs as a build."""

from __future__ import annotations

import json
import tempfile
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Any

from fontalloy_core.errors import BuildError
from fontalloy_core.family_docs import FaceScan, FamilyDocuments
from fontalloy_core.load import FaceInfo, aggregate_families, resolve_slot_faces
from fontalloy_core.local_fonts import LocalFonts
from fontalloy_core.matrix import matrix_keys, nearest_info
from fontalloy_core.normalize import (
    PLAIN,
    BaseMetrics,
    DonorMetrics,
    NormalizationOptions,
    NormalizationPlan,
)
from fontalloy_core.preview_raster import PreviewBases, PreviewSource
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
    base_key: str | None = None

    def document(self) -> dict[str, Any]:
        profile = self.faces["base"].raster_profile
        graft = f"{profile}~{self.base_key}" if self.base_key else profile
        faces: dict[str, dict[str, Any]] = {}
        for key, face in self.faces.items():
            row = faces[key] = {
                "weight": face.info.weight,
                "italic": face.info.italic,
                "scale": self.scales.get(key, 1),
                "intervals": face.intervals,
                "placeholder_intervals": face.placeholder_intervals,
            }
            if key == "base":
                if len(self.faces) > 1 and face.cubic:
                    row.update(graft=profile, subset=True)
            elif self.grid is not None:
                grid = self.grid.advances
                row.update(
                    graft=graft, subset=True, target_em=self.upem,
                    grid=f"{grid.narrow}.{grid.wide}.{int(grid.full_quotes)}",
                )
            elif face.cubic or face.upem != self.faces["base"].upem:
                # Convert cubic outlines and round to the base em in the graft.
                row.update(graft=graft, subset=True, target_em=self.faces["base"].upem)
            elif self.base_key or face.has_layout or face.hinted or face.raster_profile != profile:
                row["graft"] = graft
        return {"slots": self.slots, "weight": self.weight, "italic": self.italic, "faces": faces}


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
    bases: PreviewBases | None = None,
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
    # Keep old catalog documents warm (ADR-0011). Read only the selected
    # faces' small raster settings on first use, never rescan the catalog.
    if recipe.donors:
        for key, face in selected.items():
            if face.raster_profile is None or face.upem is None or face.has_layout is None:
                with _measure_lock:
                    settings = _measure_file("raster", *_source(face))
                selected[key] = replace(face, **settings)
    base_key = None
    if bases is not None and recipe.donors and selected["base"].hinted:
        base_key = bases.bind(_source(selected["base"]))
    if recipe.normalization.mode == PLAIN or not recipe.donors:
        return Preview(len(slots), weight, italic, selected, {}, None, 0, base_key)

    # Non-default schools need outline measurements. Rule changes reuse
    # the measurements, and a changed file invalidates them by identity.
    sources = tuple((key, *_source(face)) for key, face in selected.items())
    upem, grid = _measure(sources, recipe.normalization)
    scales = {key: scale.k or 1 for key, scale in grid.donor_scales.items()}
    return Preview(len(slots), weight, italic, selected, scales, grid, upem, base_key)


def _source(face: FaceScan) -> PreviewSource:
    info = face.info
    try:
        stat = info.path.stat()
    except OSError as exc:
        raise BuildError(f"cannot read preview source {info.path}: {exc}") from None
    return str(info.path), info.face_index, stat.st_mtime_ns, stat.st_size


# Cache scalar measurements only. Parallel setting changes share the cold
# read; open fonts and file handles stay in the quota-bound worker.
_measure_lock = Lock()


def _measure(
    sources: tuple[tuple[str, str, int, int, int], ...], options: NormalizationOptions,
) -> tuple[int, NormalizationPlan]:
    with _measure_lock:
        measured = {source[0]: _measure_file(*source) for source in sources}
    base = BaseMetrics(**measured.pop("base"))
    donors = {key: DonorMetrics(**values) for key, values in measured.items()}
    return base.upem, base.plan(donors, options)


@lru_cache(maxsize=64)
def _measure_file(
    role: str, path: str, index: int, mtime_ns: int, size: int,
) -> dict[str, Any]:
    from fontalloy_core.quota import run_worker

    with tempfile.TemporaryDirectory(prefix="fontalloy-measure-") as folder:
        out = Path(folder) / "measure.json"
        run_worker({
            "command": "measure-preview",
            "role": role,
            "path": path,
            "index": index,
            "out": str(out),
        })
        try:
            values = json.loads(out.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise BuildError("the preview measurement worker did not finish") from None
    if "error" in values:
        raise BuildError(values["error"])
    return values
