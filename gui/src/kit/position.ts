/**
 * FontAlloy kit — fixed-popup positioning.
 *
 * Popovers clamp to the APP FRAME, not the viewport — otherwise a tall
 * popover paints past the rounded app window onto the page background.
 * Preference order: below the anchor → flip above → cap the height and
 * scroll internally; never cross the frame's edges.
 */

/**
 * The clamping frame: the element carrying data-kit-frame (the app
 * window), falling back to the viewport (Tauri / fullscreen builds,
 * where the window IS the frame).
 */
export function frameRect(): DOMRect {
  const frame = document.querySelector<HTMLElement>("[data-kit-frame]");
  if (frame) return frame.getBoundingClientRect();
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
}

/**
 * Place `popup` (position:fixed) against `anchorRect`, clamped inside
 * the app frame. Mutates style.top / style.left / style.maxHeight.
 */
export function fitPopup(
  popup: HTMLElement,
  anchorRect: DOMRect,
  gap = 8,
): void {
  const frame = frameRect();
  // Measure the NATURAL height. Resetting to "" would let a stylesheet
  // max-height (e.g. .kit-csel-pk's 264px) cap the measurement itself,
  // so the flip/clamp decisions below would run against an already
  // truncated popup — the 14-row theme list read as 9 rows.
  popup.style.maxHeight = "none";
  let h = popup.offsetHeight;
  const w = popup.offsetWidth;
  const below = frame.bottom - gap - (anchorRect.bottom + gap);
  const above = anchorRect.top - gap - (frame.top + gap);
  if (h > below && h > above) {
    popup.style.maxHeight = `${Math.max(below, above, 220)}px`;
    h = popup.offsetHeight;
  }
  let top = anchorRect.bottom + gap;
  if (h > below && h <= above) {
    top = anchorRect.top - gap - h;
  } else if (h > below && h > above) {
    top = below >= above ? frame.bottom - gap - h : frame.top + gap;
  }
  top = Math.max(frame.top + gap, Math.min(top, frame.bottom - gap - h));
  let left = Math.max(frame.left + gap, Math.min(anchorRect.left - 6, frame.right - gap - w));

  // Non-modal tasks share the bottom right of the frame with the grid.
  // Keep the usual anchor when possible, otherwise flip or move alongside.
  // A context menu has a zero-size pointer anchor and stays at the pointer.
  // A report selector lives inside the dock. Moving its own list
  // outside the dock would detach it from the button.
  if (anchorRect.height && !popup.closest("[data-kit-dock]")) {
    const dock = document.querySelector("[data-kit-dock]:not([hidden])")?.getBoundingClientRect();
    if (dock && left + w > dock.left && left < dock.right && top + h > dock.top && top < dock.bottom) {
      if (h <= above && anchorRect.top <= dock.top) {
        top = anchorRect.top - gap - h;
      } else if (dock.left - gap - w >= frame.left + gap) {
        left = dock.left - gap - w;
      }
    }
  }
  // Above the cell, removing a button changes the popup's origin by
  // its height. Snap the final coordinates to display pixels so the
  // same glyph keeps its raster position at fractional display scales.
  const scale = window.devicePixelRatio;
  popup.style.top = `${Math.round(top * scale) / scale}px`;
  popup.style.left = `${Math.round(left * scale) / scale}px`;
}
