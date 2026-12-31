"""The weight and style matrix (issue #9): one recipe, the whole family.

The default requested matrix — every output weight/style the build
emits — is the UNION of the base's and the donors' faces (round 26,
issue #27: 双方字重全部保留 means its label): one slot per (weight,
style) either side carries, confined to the styles the base carries
(a base without an italic never gains one — ADR-0006's rule). A
donor-only slot borrows the NEAREST base face for its base-side
contribution (a tie prefers the lighter face): the borrowed face is
copied into a private container carrying the slot's weight identity
(OS/2 usWeightClass, the RIBBI style bits, the subfamily names), and
the borrow rides the report's weight-borrow table next to the donor
borrows. A recipe ``weights`` section REPLACES the union with an
explicit selection of base faces — the GUI's EN-only / CJK-only merge
modes land as selections and keep their semantics.

Each slot is merged exactly like a single build: the slot's base face
is the container, and every donor *family* (faces aggregated by family
name at the load stage) contributes the face nearest the slot's OS/2
usWeightClass. A recipe may rewrite the mapping per slot — an explicit
donor weight beats nearest-match and is demanded exactly, never
silently approximated.

Style matching follows the terminal convention: a donor family without
an italic face contributes its upright faces to an italic slot (and
vice versa), and the fallback is stated in the borrow record. Nothing
is ever synthesized or interpolated to bridge a style or a weight —
transform-only (ADR-0003) means the grafted outlines are always some
loaded face's own outlines, verbatim: a borrowed container keeps the
borrowed base face's outlines and advances, only its identity records
state the union weight.

Matching rules, pinned by tests:

- nearest: the face minimizing ``|usWeightClass - target|``; a tie
  prefers the lighter face; equal candidates resolve in the family's
  deterministic face order (weight, style, subfamily, path, index).
- override: the family's face at exactly the demanded weight, style
  preference first (the slot's style, then upright); anything else is
  a clear :class:`~fontalloy_core.errors.BuildError` listing what the
  family has.
- pinned: a donor reference with a pinned face contributes that one
  face to every slot — weight matching is bypassed by the pin.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from io import BytesIO

from fontTools.ttLib import TTFont

from fontalloy_core.errors import BuildError
from fontalloy_core.load import FaceInfo, LoadedFace
from fontalloy_core.recipe import WeightRequest
from fontalloy_core.rewrite import apply_weight_identity

#: How a donor face was chosen for a slot, as the report states it.
NEAREST = "nearest"
OVERRIDE = "override"
PINNED = "pinned"


@dataclass(frozen=True)
class DonorPool:
    """One donor's faces after family aggregation: a single family.

    ``faces`` is the family's weight/style matrix in its deterministic
    order; ``pinned`` records that the recipe's reference pinned one
    face (matching is bypassed, not nearest).
    """

    donor_id: str
    faces: tuple[LoadedFace, ...]
    pinned: bool


@dataclass(frozen=True)
class DonorMatch:
    """The donor face that landed in one slot, and how it was chosen."""

    donor_id: str
    face: LoadedFace
    via: str  # NEAREST | OVERRIDE | PINNED
    style_fallback: bool  # the family lacked the slot's style


@dataclass(frozen=True)
class MatrixSlot:
    """One output weight/style: its base container and donor matches.

    ``borrowed_base`` states the union's base-side borrow: the base
    weight the container was taken from when the slot's weight is a
    donor-only one (``None`` when the base has its own face there).
    """

    base: LoadedFace
    donors: tuple[DonorMatch, ...] = ()
    borrowed_base: int | None = None


def plan_matrix(
    bases: Sequence[LoadedFace],
    pools: Mapping[str, DonorPool],
    requests: Sequence[WeightRequest],
    *,
    union: bool = True,
    donor_only: bool = False,
) -> tuple[MatrixSlot, ...]:
    """Plan the requested weight/style matrix over the loaded faces.

    ``bases`` are the base file's faces (as loaded — a pinned reference
    contributes one). ``requests`` is the recipe's ``weights`` section;
    EMPTY means the union — every base face plus a borrowed-base slot
    for every donor-only (weight, style) the base's styles cover (see
    the module docstring) — unless ``union`` is false, which a pinned
    base reference asks for: a face pin narrows the matrix to that one
    face (ADR-0006), an explicit selection like a ``weights`` entry.
    With ``donor_only``, only weights supplied by a donor are requested.
    Otherwise each request must match a base face's
    ``(usWeightClass, italic)`` exactly — a weight the base has no face
    for is a clear :class:`~fontalloy_core.errors.BuildError`, never a
    nearest-match approximation (that would move the output's own
    identity, which only the base defines). Slots come out in base face
    order (the union's additions last, weight-ascending), so a
    collection's output order is its file's order whatever the recipe
    listed.
    """
    if requests:
        requested = _select_bases(bases, requests)
        keys = [(face.info.weight, face.info.italic) for face in requested]
    else:
        keys = matrix_keys(
            [face.info for face in bases],
            [face.info for pool in pools.values() for face in pool.faces],
            union=union,
            donor_only=donor_only,
        )
    overrides = {
        (request.weight, request.italic): dict(request.donor_weights)
        for request in requests
    }
    available = {(face.info.weight, face.info.italic): face for face in bases}
    slots: list[MatrixSlot] = []
    for weight, italic in keys:
        base = available.get((weight, italic))
        borrowed = None
        if base is None:
            container, _ = _nearest_face(bases, weight, italic)
            base = _borrowed_container(container, weight)
            borrowed = container.info.weight
        slots.append(MatrixSlot(
            base=base,
            donors=tuple(
                _match_donor(pool, weight, italic, overrides.get((weight, italic), {}))
                for pool in pools.values()
            ),
            borrowed_base=borrowed,
        ))
    return tuple(slots)


def preview_slot_index(slots: Sequence[tuple[int, bool]], requested: int = 400) -> int:
    """Choose the same text face in the workspace and the finished collection."""
    def rank(index: int) -> tuple[bool, bool, int, int]:
        weight, italic = slots[index]
        # Headings try heavier faces before falling back to a lighter one.
        return (italic, requested > 500 and weight < requested, abs(weight - requested), weight)

    return min(range(len(slots)), key=rank)


def matrix_keys(
    bases: Sequence[FaceInfo],
    donors: Sequence[FaceInfo],
    *,
    union: bool,
    donor_only: bool,
) -> list[tuple[int, bool]]:
    """The output slots for a family pick, shared by preview and build.

    Preserve base order, append donor additions in weight order, and
    borrow only styles that the base can supply (ADR-0006).
    """
    keys = [(face.weight, face.italic) for face in bases]
    if not union:
        return keys
    styles = {face.italic for face in bases}
    additions = {(face.weight, face.italic) for face in donors if face.italic in styles}
    keys.extend(sorted(additions.difference(keys)))
    if donor_only:
        wanted = {face.weight for face in donors}
        keys = [key for key in keys if key[0] in wanted]
        # A donor offering only the opposite style can still supply ink.
        missing = wanted.difference(weight for weight, _ in keys)
        keys.extend((weight, False not in styles) for weight in sorted(missing))
    return keys


def _borrowed_container(container: LoadedFace, weight: int) -> LoadedFace:
    """A private copy of ``container`` carrying the slot's weight.

    The copy is a serialization round trip (save to memory, load back),
    so the union slot's graft and identity rewrite can never touch the
    base face's own slot — the two would otherwise share one TTFont.
    """
    buffer = BytesIO()
    container.font.save(buffer)
    buffer.seek(0)
    font = TTFont(buffer)
    subfamily = apply_weight_identity(font, weight, container.info.italic)
    return LoadedFace(
        font=font,
        info=replace(container.info, weight=weight, subfamily=subfamily),
    )


def _select_bases(
    bases: Sequence[LoadedFace], requests: Sequence[WeightRequest]
) -> tuple[LoadedFace, ...]:
    """The base face of every requested slot, in base face order."""
    if not requests:
        return tuple(bases)

    by_slot: dict[tuple[int, bool], list[LoadedFace]] = {}
    for base in bases:
        by_slot.setdefault((base.info.weight, base.info.italic), []).append(base)

    chosen: list[LoadedFace] = []
    for request in requests:
        key = (request.weight, request.italic)
        if key not in by_slot:
            raise BuildError(
                f"the weights selection requests {key[0]} "
                f"({'italic' if key[1] else 'upright'}), but the base font has "
                f"no face there (available: "
                f"{_slot_labels(bases)}): {_first_path(bases)}"
            )
        chosen.append(by_slot[key][0])
    # A selection is a set: the output keeps the base file's face order.
    return tuple(sorted(chosen, key=lambda base: base.info.face_index))


def _match_donor(
    pool: DonorPool, weight: int, italic: bool, overrides: Mapping[str, int]
) -> DonorMatch:
    """Pick the donor pool's face for one slot and state how it was chosen."""
    if pool.pinned:
        face = pool.faces[0]
        return DonorMatch(
            donor_id=pool.donor_id,
            face=face,
            via=PINNED,
            style_fallback=face.info.italic != italic,
        )
    demanded = overrides.get(pool.donor_id)
    if demanded is not None:
        face, fallback = _exact_face(pool, demanded, italic)
        via = OVERRIDE
    else:
        face, fallback = _nearest_face(pool.faces, weight, italic)
        via = NEAREST
    return DonorMatch(
        donor_id=pool.donor_id, face=face, via=via, style_fallback=fallback
    )


def _nearest_face(
    faces: Sequence[LoadedFace], weight: int, italic: bool
) -> tuple[LoadedFace, bool]:
    """The nearest-weight face, preferring the slot's style.

    Falls back to the family's other style when the requested one does
    not exist (the upright-for-italic terminal convention, symmetric so
    an italic-only family still contributes).
    """
    info = nearest_info([face.info for face in faces], weight, italic)
    return next(face for face in faces if face.info is info), info.italic != italic


def nearest_info(faces: Sequence[FaceInfo], weight: int, italic: bool) -> FaceInfo:
    """Match style first, then nearest weight, preferring lighter ties."""
    return min(faces, key=lambda face: (
        face.italic != italic, abs(face.weight - weight), face.weight,
    ))


def _exact_face(
    pool: DonorPool, weight: int, italic: bool
) -> tuple[LoadedFace, bool]:
    """The family's face at exactly ``weight``, style preference first.

    An explicit override is a demand: no silent nearest approximation.
    """
    same_style = [
        face
        for face in pool.faces
        if face.info.italic == italic and face.info.weight == weight
    ]
    if same_style:
        return same_style[0], False
    uprights = [
        face
        for face in pool.faces
        if not face.info.italic and face.info.weight == weight
    ]
    if uprights:
        return uprights[0], True
    available = ", ".join(
        str(face.info.weight) for face in pool.faces
    )
    raise BuildError(
        f"the weights selection demands {pool.donor_id} at weight {weight}, "
        f"but the family has no face there (available weights: {available}): "
        f"{pool.faces[0].info.path}"
    )


def _slot_labels(bases: Sequence[LoadedFace]) -> str:
    """The base's available slots, in the recipe's own syntax."""
    if not bases:  # pragma: no cover — a loaded font file has a face
        return "none"
    return ", ".join(
        f"{base.info.weight} ({'italic' if base.info.italic else 'upright'})"
        for base in bases
    )


def _first_path(bases: Sequence[LoadedFace]) -> str:
    return str(bases[0].info.path)
