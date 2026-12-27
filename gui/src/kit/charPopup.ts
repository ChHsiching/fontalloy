/**
 * FontAlloy kit — CharPopup (the cell's character popup).
 *
 * The prototype's #charpop, ported whole: opens AT the clicked grid
 * cell (the fitPop discipline: below → flip above → cap, clamped to
 * the app frame) with the 44px glyph in the winning font, the U+XXXX
 * code in accent mono, the 来自 X line (plus the round-7
 * ineffective-assignment `note` under it when a declared side cannot
 * supply the glyph), the one-click 用英文字体/用中文字体 buttons (the
 * carried side is the consumer's to hide), and the underlined 恢复默认.
 *
 * Round 8 (owner item 1): a side button whose font LACKS the codepoint
 * is never a working action — it renders DISABLED with the plain-words
 * reason attached to it (「X字体不含此码位」, visible the moment the
 * popup opens, no extra clicks), instead of an enabled button whose
 * assignment could never take effect.
 *
 * Round 11 (owner item 8): "attached" must mean PAINTED — the show
 * path sets an explicit inline `display:block` (clearing the inline
 * style fell through to the sheet's `display:none` default, so the
 * copy existed in the DOM but never rendered), and the disabled dim
 * lives in the label's color so the reason keeps legible contrast.
 *
 * Round 20 (owner item 4): the code line carries the character's
 * CLASSIFICATION as one small teal qualifier tag (the report-tag
 * idiom, lifted into the kit as `.kit-tag`) — 「分类 · 区块」 in the
 * taxonomy's own words, text never svg, riding inline flush right.
 *
 * The FACTS — including the three action callbacks, which close over
 * the open codepoint — are the consumer's; the kit renders what it is
 * given, reports the actions, and closes after each.
 */

import { fitPopup } from "./position";

export interface CharPopupFacts {
  /** The character (rendered large in `glyphFamily`). */
  glyph: string;
  /**
   * Font stack for the glyph; omitted for the missing treatment (the
   * dim 'Microsoft YaHei' system reference face, like the prototype).
   */
  glyphFamily?: string;
  glyphStyle?: Partial<CSSStyleDeclaration>;
  /** True when no pick covers the glyph (the dim missing treatment). */
  missing?: boolean;
  /** Code label ("U+4E2D"), rendered in the accent mono. */
  code: string;
  /**
   * The character's taxonomy classification (round 20, owner item 4):
   * 「分类 · 区块」 — the taxonomy's own group and block names joined
   * by U+00B7, rendered as one small teal qualifier tag riding the
   * code line (the .report-tag idiom, lifted into the kit). Omitted
   * for codepoints outside the taxonomy.
   */
  classification?: string;
  /** The 来自 X line / the missing-glyph copy. */
  from: string;
  /**
   * Ineffective-assignment reason (round 7): when a rule declares a
   * side whose font lacks this codepoint (absence never overrides), a
   * plain-words second line under 来自 states it — e.g.
   * 「英文字体不含此码位，仍由中文字体补字」. Omitted otherwise.
   */
  note?: string;
  showBase: boolean;
  showDonor: boolean;
  /**
   * Round 8: the shown side's font lacks this codepoint — the button
   * renders DISABLED with the reason attached under its label (「英文
   * 字体不含此码位」), visible on open. Omitted when the button works.
   */
  baseReason?: string;
  donorReason?: string;
  showReset: boolean;
  onBase?(): void;
  onDonor?(): void;
  onReset?(): void;
}

export interface CharPopup {
  openAt(cell: HTMLElement, facts: CharPopupFacts): void;
  /**
   * Re-render the OPEN popup's facts in place (same anchor): the
   * verdicts ride the serve's resolve document, which lands ASYNC —
   * a popup opened before the document settled must not keep showing
   * the no-document placeholder facts forever.
   */
  refresh(facts: CharPopupFacts): void;
  isOpen(): boolean;
  close(): void;
}

export function mountCharPopup(): CharPopup {
  const popup = document.createElement("div");
  popup.className = "kit-pop";
  popup.dataset.charPopup = "";
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "字符详情");

  const glyph = document.createElement("div");
  glyph.className = "kit-pop-glyph";
  glyph.dataset.role = "char-glyph";
  const ink = document.createElement("span");
  ink.className = "ch";
  glyph.append(ink);

  // The code line is a flex row (round 20): the mono code text first,
  // the classification qualifier tag flush right, wrapping whole to
  // its own line only when it must (the .report-tag idiom). The code
  // text keeps its own span so its exact text never picks the tag up.
  const code = document.createElement("div");
  code.className = "kit-pop-code";
  const codeText = document.createElement("span");
  codeText.className = "kit-pop-code-text";
  codeText.dataset.role = "char-code";
  const classification = document.createElement("span");
  classification.className = "kit-tag";
  classification.dataset.role = "char-classification";
  code.append(codeText, classification);

  const from = document.createElement("div");
  from.className = "kit-pop-from";
  from.dataset.role = "char-from";

  const note = document.createElement("div");
  note.className = "kit-pop-note";
  note.dataset.role = "char-note";

  const btns = document.createElement("div");
  btns.className = "kit-pop-btns";
  const sideButton = (role: string, label: string): HTMLButtonElement => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "kit-btn sm kit-pop-side";
    btn.dataset.role = role;
    const text = document.createElement("span");
    text.className = "kit-pop-side-label";
    text.textContent = label;
    btn.appendChild(text);
    // The round-8 disabled reason line (visible inside the button).
    const reason = document.createElement("span");
    reason.className = "kit-pop-side-reason";
    reason.dataset.role = `${role}-reason`;
    btn.appendChild(reason);
    return btn;
  };
  const baseBtn = sideButton("char-base", "用英文字体");
  const donorBtn = sideButton("char-donor", "用中文字体");
  btns.append(baseBtn, donorBtn);

  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "kit-pop-rest";
  reset.dataset.role = "char-reset";
  reset.textContent = "恢复默认";

  popup.append(glyph, code, from, note, btns, reset);
  document.body.appendChild(popup);

  let anchorCell: HTMLElement | null = null;
  let facts: CharPopupFacts | null = null;

  const close = (): void => {
    if (facts === null) return;
    facts = null;
    anchorCell = null;
    popup.classList.remove("open");
  };

  const render = (next: CharPopupFacts): void => {
    ink.textContent = next.glyph;
    codeText.textContent = next.code;
    // The classification tag paints only when there is one (the same
    // explicit-display discipline as the note line — an empty chip
    // would render as a bare border).
    classification.textContent = next.classification ?? "";
    classification.style.display = next.classification ? "" : "none";
    from.textContent = next.from;
    note.textContent = next.note ?? "";
    // Show = an EXPLICIT inline "block". Clearing the inline style
    // ("") would fall back to the sheet's `display:none` default
    // (both lines are hidden-by-default in kit.css) and the copy
    // would never render — round 11, owner item 8.
    note.style.display = next.note ? "block" : "none";
    ink.removeAttribute("style");
    if (next.glyphStyle) Object.assign(ink.style, next.glyphStyle);
    if (next.missing || !next.glyphFamily) {
      glyph.style.fontFamily = "'Microsoft YaHei',serif";
      // The missing treatment stays a DISTINCT tier below a covered
      // glyph's --ink, but legible: measured on --sf, --ink3 reads
      // 4.4:1 (dark) — nominally AA-large, practically illegible for a
      // thin-stroke 44px glyph outline (the owner's r31v2 verdict);
      // --ink2 reads 7.1:1 dark / 7.9:1 light against --ink's 14.6/17.9,
      // so missing-vs-covered stays obvious at reading strength.
      glyph.style.color = next.missing ? "var(--ink2)" : "";
    } else {
      glyph.style.fontFamily = next.glyphFamily;
      glyph.style.color = "";
    }
    baseBtn.style.display = next.showBase ? "" : "none";
    donorBtn.style.display = next.showDonor ? "" : "none";
    // Round 8: a side whose font lacks this codepoint disables its
    // button and states the reason IN it (visible on open).
    baseBtn.disabled = Boolean(next.baseReason);
    donorBtn.disabled = Boolean(next.donorReason);
    const reasonText = (btn: HTMLButtonElement, text: string | undefined): void => {
      const node = btn.querySelector<HTMLElement>(".kit-pop-side-reason")!;
      node.textContent = text ?? "";
      // The same explicit-"block" rule as the note line above: the
      // sheet hides the reason by default, so "" would keep it hidden.
      node.style.display = text ? "block" : "none";
    };
    reasonText(baseBtn, next.baseReason);
    reasonText(donorBtn, next.donorReason);
    reset.style.display = next.showReset ? "" : "none";
  };

  const openAt = (cell: HTMLElement, next: CharPopupFacts): void => {
    if (facts !== null && facts !== next) close();
    anchorCell = cell;
    facts = next;
    render(next);
    popup.classList.add("open");
    fitPopup(popup, cell.getBoundingClientRect());
  };

  const refresh = (next: CharPopupFacts): void => {
    if (facts === null) return; // nothing open to refresh
    // Keyboard navigation can change the cursor without an outside click.
    if (!anchorCell?.isConnected || facts.code !== next.code) {
      close();
      return;
    }
    facts = next;
    render(next);
    fitPopup(popup, anchorCell.getBoundingClientRect());
  };

  baseBtn.addEventListener("click", () => {
    facts?.onBase?.();
    close();
  });
  donorBtn.addEventListener("click", () => {
    facts?.onDonor?.();
    close();
  });
  reset.addEventListener("click", () => {
    facts?.onReset?.();
    close();
  });

  popup.addEventListener("pointerdown", (e) => e.stopPropagation());
  document.addEventListener("pointerdown", (e) => {
    if (facts === null) return;
    const target = e.target as Node;
    if (!target.isConnected) return;
    // A click on any cell (re-opens at that cell) or inside the popup
    // keeps it; everything else closes it.
    if (
      popup.contains(target) ||
      (target instanceof Element && target.closest(".kit-cell"))
    ) {
      return;
    }
    close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && facts !== null) close();
  });
  window.addEventListener("resize", () => {
    if (facts !== null && anchorCell !== null && anchorCell.isConnected) {
      fitPopup(popup, anchorCell.getBoundingClientRect());
    }
  });

  return { openAt, refresh, isOpen: () => facts !== null, close };
}
