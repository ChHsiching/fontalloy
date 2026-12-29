import { store, type ContentMode } from "../state";
import { segmentedControl } from "../kit/actionBar";
import { mountCharmap, locateQuery } from "./charmap";
import { mountScenes } from "./scenes";

/**
 * Right content area (ADR-0004): the prototype's mode bar — the
 * 字符表/实际场景 segmented control, a grow spacer, then the mode-bar
 * inputs at the row's end (自定义预览文字 in scene mode, feeding the
 * document scene, and the always-visible 定位 field) — and the stage.
 * The scene previews (issue #19) render with the same effective result
 * as the grid; the mode itself lives in the store, so mode round trips
 * preserve it.
 *
 * Mount each view once. Both own subscriptions and global listeners for
 * the workspace lifetime. Only the active view belongs to the stage.
 *
 * 定位 from scene mode switches to the character map first (the
 * prototype's own goto behavior), then jumps and scrolls to the cell.
 */
export function mountContent(root: HTMLElement, fullscreenHost: HTMLElement): void {
  root.innerHTML = `
    <div class="kit-modebar"></div>
    <div class="content-stage"></div>
  `;

  const modebar = root.querySelector<HTMLElement>(".kit-modebar")!;
  const stage = root.querySelector<HTMLElement>(".content-stage")!;

  const seg = segmentedControl({
    options: [
      { value: "charmap", label: "字符表" },
      { value: "scene", label: "实际场景" },
    ],
    value: store.get().mode,
    onSelect: (value) => {
      if (store.get().mode !== value) {
        store.set({ mode: value as ContentMode });
      }
    },
  });
  modebar.appendChild(seg);

  const grow = document.createElement("span");
  grow.className = "kit-grow";
  modebar.appendChild(grow);

  const previewInput = document.createElement("input");
  previewInput.placeholder = "自定义预览文字";
  previewInput.setAttribute("aria-label", "自定义预览文字");
  previewInput.dataset.role = "preview-text";
  previewInput.addEventListener("input", () => {
    store.set({ customPreview: previewInput.value });
  });
  modebar.appendChild(previewInput);

  const gotoInput = document.createElement("input");
  gotoInput.placeholder = "定位 永 或 U+6C38";
  gotoInput.setAttribute("aria-label", "定位");
  gotoInput.style.minWidth = "140px";
  gotoInput.dataset.role = "goto";
  gotoInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    if (store.get().mode !== "charmap") {
      store.set({ mode: "charmap" });
    }
    locateQuery(gotoInput.value);
  });
  modebar.appendChild(gotoInput);

  const views = new Map<ContentMode, { el: HTMLElement; scroller: HTMLElement; top: number }>();
  let lastMode: ContentMode | null = null;
  const render = (): void => {
    const { mode, customPreview } = store.get();
    for (const button of seg.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(button.dataset.value === mode));
    }
    previewInput.style.display = mode === "scene" ? "" : "none";
    if (previewInput.value !== customPreview) previewInput.value = customPreview;
    if (mode === lastMode) return;
    // Detaching a view resets its scroll box, even if we keep the DOM.
    // Remember where the user was reading, including manual scrolling
    // away from a previous search result.
    const previous = lastMode && views.get(lastMode);
    if (previous) previous.top = previous.scroller.scrollTop;
    lastMode = mode;
    stage.dataset.mode = mode;
    const mounted = views.get(mode);
    if (mounted) {
      stage.replaceChildren(mounted.el);
      mounted.scroller.scrollTop = mounted.top;
      return;
    }
    const el = document.createElement("div");
    el.className = mode === "charmap" ? "charmap" : "scenes";
    stage.replaceChildren(el);
    const scroller = mode === "charmap" ? mountCharmap(el) : mountScenes(el, fullscreenHost);
    views.set(mode, { el, scroller, top: 0 });
  };
  store.subscribe(render);
  render();
}
