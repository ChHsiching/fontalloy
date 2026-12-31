/**
 * FontAlloy kit — character grid.
 *
 * GridCell and the uniform 1024-cells-per-page grid. Carried cell
 * vocabulary from the prototype:
 * - hover is NEUTRAL (border + recessed fill + 1.05 scale); the accent
 *   is reserved for the selected state (border + 1px ring + tint);
 * - adjusted cells carry the corner dot (.ov, paired with the 已调整
 *   legend); missing cells are dashed danger with the codepoint shown
 *   (round 20: a placeholder mapping keeps the font's own glyph under
 *   the frame, and an unmapped 图标-range cell carries no glyph at all);
 *   - the codepoint row (编码 mode) is tabular-nums 8.5px under the
 *   glyph; with it the cell switches to a column layout. The row ALWAYS
 *   renders in the UI font, never the cell's face — a winner or
 *   placeholder font may lack the label's digits/hex letters and turn
 *   "6E74" into "6■74" (repair round 2, f9); a missing cell shows the
 *   row unconditionally (it is the cell's only honest content);
 * - consumers with a separate details CURSOR (a keyboard/click focus
 *   distinct from the multi-selection) render it as `.cur` — an inner
 *   accent ring reading above the `.sel` selection tint.
 *
 * Data attributes: `cp` (codepoint label), `nofallback` (an unmapped
 * 图标-range cell) and every entry of `attrs` land on the cell's
 * dataset, so provenance (winner/via/kind) walks the DOM exactly like
 * the prototype's grid.
 *
 * Selection MODELS (drag-paint, shift-range) are app state and stay
 * with the consumer — the kit renders the props it is given.
 */

/**
 * The cell's effective-source vocabulary. `base` / `donor` render in
 * the winning font; `none` is a glyph the build lacks (dashed danger,
 * codepoint shown); `plain` is OUTSIDE the effective preview (no pick
 * at all yet) — a neutral cell in the plain preview stack, no miss
 * chrome (the grid cannot judge coverage before the build's fonts are
 * known).
 */
export type CellState = "base" | "donor" | "none" | "plain";

export interface GridCellData {
  /** The character (single codepoint). */
  ch: string;
  /** Effective source; "none" renders the missing style. */
  state: CellState;
  /**
   * The declaration EFFECTIVELY changed the supplier (round 8: the
   * resolved winner differs from the no-rule default) → the corner dot.
   */
  adjusted?: boolean;
  selected?: boolean;
  /**
   * The details CURSOR (a distinct accent-ring state consumers render on
   * top of the multi-selection; "selected" stays the selection state).
   */
  cursor?: boolean;
  /** CSS font-family stack for the glyph (the effective font). */
  fontFamily?: string;
  glyphStyle?: Partial<CSSStyleDeclaration>;
  /**
   * Round 20: for a MISSING cell whose codepoint a picked font maps to
   * a suspected placeholder glyph — the cell KEEPS rendering the
   * font's own glyph (the box it really draws there) under the missing
   * style; the stack names that font.
   */
  placeholderFamily?: string;
  /**
   * A private icon has no fixed meaning outside its source font.
   * Show only the codepoint until we have a face for it, even before
   * the first selection or after the last font is unloaded.
   */
  noFallbackGlyph?: boolean;
  /** Codepoint label (e.g. "U+4E2D") exposed as data-cp for walkability. */
  cp?: string;
  /** Extra data attributes (e.g. winner/via/kind provenance). */
  attrs?: Record<string, string>;
}

export interface GridCellProps {
  data: GridCellData;
  /** Show the codepoint row under the glyph (编码 mode). */
  showCodepoint?: boolean;
  /** Interactive cells are buttons and open the char popover. */
  interactive?: boolean;
  onClick?(data: GridCellData, cell: HTMLElement): void;
}

export function formatCodepoint(ch: string): string {
  return ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
}

export function gridCell(props: GridCellProps): HTMLElement {
  const cell = createCell(props);
  if (cell.classList.contains("hascp")) ensureLabel(cell);
  return cell;
}

// Mounted grids attach codepoint labels when the row enters the scroll margin.
function createCell(props: GridCellProps): HTMLElement {
  const { data } = props;
  const cell = document.createElement(
    props.interactive ? "button" : "span",
  ) as HTMLElement;
  if (props.interactive) (cell as HTMLButtonElement).type = "button";
  cell.dataset.ch = data.ch;
  if (data.cp) cell.dataset.cp = data.cp;
  const glyph = document.createElement("span");
  glyph.className = "ch";
  cell.appendChild(glyph);
  paintCell(cell, data, props.showCodepoint);
  if (props.interactive && props.onClick) {
    cell.addEventListener("click", () => props.onClick!(data, cell));
  }
  return cell;
}

// A cell keeps its codepoint for its lifetime. Reuse its label when
// switching between missing and covered or toggling codepoint mode.
const labels = new WeakMap<HTMLElement, HTMLElement>();

function ensureLabel(cell: HTMLElement): void {
  if (cell.childElementCount > 1) return;
  let label = labels.get(cell);
  if (!label) {
    label = document.createElement("span");
    label.className = "cp";
    label.textContent = (cell.dataset.cp ?? formatCodepoint(cell.dataset.ch!)).replace(/^U\+/, "");
    labels.set(cell, label);
  }
  cell.appendChild(label);
}

/** Refresh a cell in place only while it represents the same codepoint. */
function paintCell(
  cell: HTMLElement,
  data: GridCellData,
  showCodepoint?: boolean,
  previous?: GridCellData,
): void {
  const glyph = cell.firstElementChild as HTMLElement;
  if (previous?.attrs) {
    for (const key of Object.keys(previous.attrs)) {
      if (!data.attrs || !(key in data.attrs)) delete cell.dataset[key];
    }
  }
  if (previous?.glyphStyle && previous.glyphStyle !== data.glyphStyle) glyph.removeAttribute("style");
  if (data.attrs) {
    for (const [key, value] of Object.entries(data.attrs)) {
      if (previous?.attrs?.[key] !== value) cell.dataset[key] = value;
    }
  }
  const missing = data.state === "none";
  const noFallback = !data.placeholderFamily && data.noFallbackGlyph;
  const showCp = showCodepoint || missing || noFallback;
  const classes =
    "kit-cell" +
    (data.adjusted ? " ov" : "") +
    (missing ? " miss" : "") +
    (showCp ? " hascp" : "") +
    (data.selected ? " sel" : "") +
    (data.cursor ? " cur" : "");
  if (cell.className !== classes) cell.className = classes;
  if (missing !== (previous?.state === "none")) {
    if (missing) cell.setAttribute("aria-disabled", "true");
    else cell.removeAttribute("aria-disabled");
  }
  if (noFallback) {
    if (!cell.hasAttribute("data-nofallback")) cell.dataset.nofallback = "true";
  } else if (cell.hasAttribute("data-nofallback")) delete cell.dataset.nofallback;

  // The font's own placeholder still renders. Unmapped icon cells
  // intentionally have no fallback text. Other misses show a reference.
  const family = missing ? data.placeholderFamily : data.fontFamily;
  const oldFamily = previous?.state === "none" ? previous.placeholderFamily : previous?.fontFamily;
  if (family !== oldFamily) cell.style.fontFamily = family ?? "";
  const ch = noFallback ? "" : data.ch;
  if (glyph.textContent !== ch) glyph.textContent = ch;
  if (data.glyphStyle && previous?.glyphStyle !== data.glyphStyle) {
    Object.assign(glyph.style, data.glyphStyle);
  }

  // Update the codepoint and coverage on every cell. Defer attaching
  // hundreds of missing-glyph labels until their rows can display them.
  if (!showCp) glyph.nextElementSibling?.remove();
  else if (cell.parentElement && !cell.parentElement.classList.contains("deferred")) ensureLabel(cell);
}

export interface CharGridProps {
  /** The current page's cells (already sliced to the page). */
  cells: readonly GridCellData[];
  showCodepoints?: boolean;
  /** Cell size in px (the prototype default: 40). */
  cellSize?: number;
  onCellClick?(data: GridCellData, cell: HTMLElement): void;
  /**
   * The grid's live COLUMN count (PRODUCT-EXTENSION for the responsive
   * page fill, round 5). On a resize, report the previous nearby cursor
   * so the consumer can find its new page before the rows are replaced.
   */
  onColumns?(columns: number, cursor?: string): void;
}

export interface CharGrid {
  readonly el: HTMLElement;
  /** Live cell lookup for locate/highlight flows. */
  cellAt(ch: string): HTMLElement | undefined;
  render(props: CharGridProps): void;
}

/** Page size ceiling — the uniform grid page (1024 cells). */
export const PAGE_SIZE = 1024;

export function mountCharGrid(host: HTMLElement): CharGrid {
  const wrap = document.createElement("div");
  wrap.className = "kit-gw";
  const grid = document.createElement("div");
  grid.className = "kit-grid";
  wrap.appendChild(grid);
  host.appendChild(wrap);

  const cells = new Map<string, HTMLElement>();
  let previous: readonly GridCellData[] = [];
  let nodes: HTMLElement[] = [];
  let columns = 0;
  let onColumns: CharGridProps["onColumns"];

  // Chromium can pre-render the entire page with content-visibility:auto.
  // Bound shaping to the scrollport plus three rows on either side. Keep
  // the outer boxes addressable for locate, selection and keyboard focus.
  const nearby = new IntersectionObserver(
    (entries) => {
      // Detaching the map for scene mode makes every row non-intersecting.
      // Keep the old viewport until resize has re-paged its visible cursor.
      if (!wrap.isConnected) return;
      for (const entry of entries) {
        entry.target.classList.toggle("deferred", !entry.isIntersecting);
        if (entry.isIntersecting) {
          for (const cell of entry.target.querySelectorAll<HTMLElement>(".hascp")) ensureLabel(cell);
        }
      }
    },
    { root: wrap, rootMargin: "128px 0px" },
  );
  const placeRows = (): void => {
    nearby.disconnect();
    const fragment = document.createDocumentFragment();
    for (let start = 0; start < nodes.length; start += columns) {
      const row = document.createElement("div");
      row.className = "kit-grid-row deferred";
      row.append(...nodes.slice(start, start + columns));
      fragment.append(row);
      nearby.observe(row);
    }
    grid.replaceChildren(fragment);
  };

  const measureColumns = (freshPage = false): void => {
    const tracks = getComputedStyle(grid).gridTemplateColumns;
    if (!nodes.length || !tracks || tracks === "none" || tracks.includes("repeat(")) return;
    const widths = tracks.split(/\s+/);
    grid.style.setProperty("--row-height", widths[0]!);
    if (columns !== widths.length) {
      columns = widths.length;
      const before = nodes;
      // A locate can switch back from scenes with new window dimensions.
      // Fresh rows have not received their first visibility event yet.
      const cursor = grid.querySelector<HTMLElement>(
        freshPage ? ".kit-cell.cur" : ".kit-grid-row:not(.deferred) .cur",
      );
      const ch = cursor?.dataset.ch;
      onColumns?.(columns, ch);
      // A page change can already have installed a new set of rows.
      if (nodes.length && nodes === before) placeRows();
      // A second resize can arrive before the new rows receive their
      // first intersection events. Keep the previously visible cursor
      // row active until the observer takes over, even across pages.
      if (ch) cells.get(ch)?.parentElement?.classList.remove("deferred");
    }
  };

  // The scroll box can shrink while the grid keeps exactly the same
  // tracks. Follow a cursor clipped by that change, without dragging
  // someone who scrolled away back to an old search result.
  let viewportHeight = 0;
  const observer = new ResizeObserver(() => {
    if (!wrap.isConnected) return;
    const oldColumns = columns;
    measureColumns();
    const height = wrap.clientHeight;
    if (oldColumns === columns && height < viewportHeight) {
      const cursor = grid.querySelector<HTMLElement>(".kit-cell.cur");
      if (cursor) {
        const bottom = cursor.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top;
        if (bottom > height && bottom <= viewportHeight) onColumns?.(columns, cursor.dataset.ch);
      }
    }
    viewportHeight = height;
  });
  observer.observe(grid);
  observer.observe(wrap);

  const render = (props: CharGridProps): void => {
    onColumns = props.onColumns;
    grid.style.setProperty("--cell", `${props.cellSize ?? 40}px`);
    // The workspace delegates clicks. Reuse cells that stay at the same
    // index, including the common part of a page after a resize. Demo
    // buttons own their callbacks and need fresh nodes on each render.
    const prior = previous;
    previous = props.onCellClick ? [] : props.cells;
    let changed = nodes.length !== props.cells.length;
    const next = props.cells.map((data, i) => {
      const old = prior[i];
      if (!props.onCellClick && old && old.ch === data.ch && old.cp === data.cp) {
        const cell = nodes[i]!;
        paintCell(cell, data, props.showCodepoints, old);
        return cell;
      }
      changed = true;
      return createCell({
        data,
        showCodepoint: props.showCodepoints,
        interactive: Boolean(props.onCellClick),
        onClick: props.onCellClick,
      });
    });
    if (!changed && next.length) return;
    nodes = next;
    cells.clear();
    nodes.forEach((cell, i) => cells.set(props.cells[i]!.ch, cell));
    if (nodes.length === 0) {
      nearby.disconnect();
      const empty = document.createElement("div");
      empty.className = "kit-gempty";
      empty.textContent = "当前筛选下没有字符";
      grid.replaceChildren(empty);
      return;
    }
    if (columns) placeRows();
    else grid.replaceChildren(...nodes);
    measureColumns(true);
  };

  return {
    el: wrap,
    cellAt: (ch) => cells.get(ch),
    render,
  };
}
