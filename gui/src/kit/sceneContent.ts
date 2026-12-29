/**
 * FontAlloy kit — scene content builders.
 *
 * The three real-world preview bodies (terminal / code editor /
 * document) with the prototype's sample content, which is part of the
 * design contract. Rendering rules carried from the validated
 * prototype:
 *
 * - resolve every character to its effective font. Shape compatible
 *   characters in a single run so advances accumulate before rounding.
 * - spaces inside the MONOSPACE cards' styled spans are NBSP — raw
 *   text-node spaces inherit the UI font (narrower) and collapse across
 *   span boundaries, both of which misalign monospace columns (docker
 *   ps table); the document card's spans keep plain spaces (prose);
 * - the code scene tokenizes keywords / strings / numbers / types /
 *   comments for the editor theme classes (k / s / n / t / cm);
 * - the WHOLE document renders on the effective fonts (round 9, owner
 *   item 4): headings, body, list items, and table cells resolve per
 *   character through the same `resolveGlyph` the terminal and code
 *   cards use — no UI-font text remains in the sample. The document's
 *   STRUCTURE (sizes, weights, table lines) stays the consumer's CSS.
 */

import { columns, headings, questions, title } from "./documentText";

/** One character's actual rendering and its per-codepoint resolution. */
interface SceneGlyph {
  family: string;
  style?: Partial<CSSStyleDeclaration>;
  cp?: string;
  cjk?: boolean;
  /** Native font fallback agrees with the resolved supplier. */
  stackable?: boolean;
  source?: { winner: string; via: string; kind: string };
  fallback?: boolean;
}

export interface SceneContentProps {
  emphasis?: Partial<Record<600 | 700, SceneContentProps>>;
  /** The workspace resolves the font and provenance in one lookup. */
  resolveGlyph?: (ch: string) => SceneGlyph;
  /** Full variant (fullscreen view) adds the extra sections. */
  full?: boolean;
  /** The document scene's custom preview text (自定义预览文字). */
  customText?: string;
}

const MONO_BASE = "Consolas,ui-monospace,monospace";
const MONO_CJK = "'Microsoft YaHei',sans-serif";

function defaultResolveFont(ch: string): string {
  return /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)
    ? MONO_CJK
    : MONO_BASE;
}

/* ---------- terminal ---------- */

export interface TerminalLine {
  text: string;
  className: string;
}

export const TERMINAL_LINES: readonly TerminalLine[] = [
  { text: "❯ git log --oneline -7", className: "t-p" },
  { text: "  a3f8e2d feat: 添加中文标点支持", className: "" },
  { text: "  7b1c4af fix: 修复全角数字宽度不对齐", className: "" },
  { text: "  e9d3f01 refactor: 抽取编码范围解析", className: "" },
  { text: "  4c2a8be docs: 更新 README 中的安装说明", className: "" },
  { text: "  f8d1e3c chore: 升级 fontTools 到 4.53", className: "" },
  { text: "  2b9f4d1 feat: 支持 Nerd Font 图标合并", className: "t-c" },
  { text: "  c7e5a09 initial commit", className: "t-d" },
  { text: "", className: "" },
  { text: "❯ docker ps", className: "t-p" },
  { text: "  CONTAINER   IMAGE          STATUS         PORTS", className: "t-d" },
  { text: "  fontalloy   fontalloy:dev  Up 2 hours     0.0.0.0:3000->3000/tcp", className: "t-w" },
  { text: "  postgres    pg:16          Up 2 hours     5432/tcp", className: "t-w" },
  { text: "", className: "" },
  { text: "❯ npm run build", className: "t-p" },
  { text: "  ✔ compiled 42 modules in 1.2s", className: "t-c" },
  { text: "  ✔ dist/fontalloy.js  284.1 kB", className: "t-c" },
  { text: "  ✔ dist/fontalloy.css 12.3 kB", className: "t-c" },
  { text: "", className: "" },
  { text: "❯ echo \"Hello 世界 fontalloy\"", className: "t-p" },
  { text: "  Hello 世界 fontalloy", className: "t-w" },
  { text: "  ←→↑↓ ⇔⇒⇕ ✔✘ ≈≠≤≥ ±×÷", className: "t-c" },
];

export const TERMINAL_LINES_FULL: readonly TerminalLine[] = [
  ...TERMINAL_LINES,
  { text: "", className: "" },
  { text: "❯ fontalloy --help", className: "t-p" },
  { text: "  Usage: fontalloy [command] [options]", className: "t-d" },
  { text: "  build     合成字体", className: "t-w" },
  { text: "  serve     启动本地服务", className: "t-w" },
  { text: "  assets    管理字体目录", className: "t-w" },
  { text: "  recipes   管理配方文件", className: "t-w" },
];

export function buildTerminal(props: SceneContentProps = {}): HTMLElement {
  const term = document.createElement("div");
  term.className = "kit-term";
  const lines = props.full ? TERMINAL_LINES_FULL : TERMINAL_LINES;
  for (const line of lines) {
    appendText(term, line.text, props, line.className);
    term.appendChild(document.createElement("br"));
  }
  return term;
}

// Chromium rounds each text node's advance to a layout unit. At 13.5 px,
// 60 separate 1.2 em boxes can overflow a 972 px line by 0.1875 px.
// Keep script boundaries stable when the two fonts become a single file.
// A fallback with an explicit advance box must still occupy just one cell.
function sameRun(a: SceneGlyph, b: SceneGlyph): boolean {
  if (a.style?.width || b.style?.width) return false;
  if (a.stackable || b.stackable) {
    return !!a.stackable && !!b.stackable && a.style?.fontWeight === b.style?.fontWeight &&
      a.style?.fontStyle === b.style?.fontStyle;
  }
  return a.family === b.family && a.style === b.style &&
    a.cjk === b.cjk && a.fallback === b.fallback && a.source?.winner === b.source?.winner;
}

// A change of rule alone should never interrupt shaping. A uniform run
// needs one value. Otherwise the values follow data-cp in text order.
function provenance(values: string[]): string {
  return values.every(value => value === values[0]) ? values[0]! : values.join(" ");
}

function appendText(
  node: HTMLElement,
  text: string,
  props: SceneContentProps,
  monoClass?: string,
): void {
  const glyphs: SceneGlyph[] = [];
  let content = "";
  const flush = (): void => {
    const first = glyphs[0];
    if (!first) return;
    const span = document.createElement("span");
    if (monoClass) span.className = monoClass;
    span.textContent = content;
    span.style.fontFamily = first.family;
    if (first.style) Object.assign(span.style, first.style);
    if (first.cp) span.dataset.cp = glyphs.map(g => g.cp).join(" ");
    if (first.source) {
      // In unformatted text a compatible base + fill pair shapes in one
      // pass. Splitting every script change would accumulate rounding
      // error again on alternating Latin and CJK characters.
      const base = glyphs.find(g => g.source!.winner === "base");
      const donor = glyphs.find(g => g.source!.winner === "donor-0");
      if (base && donor) {
        span.style.fontFamily = `${base.style?.fontFamily ?? base.family},${donor.style?.fontFamily ?? donor.family}`;
      }
      span.dataset.winner = provenance(glyphs.map(g => g.source!.winner));
      span.dataset.via = provenance(glyphs.map(g => g.source!.via));
      span.dataset.kind = provenance(glyphs.map(g => g.source!.kind));
    }
    if (first.fallback) span.dataset.fallback = "true";
    node.appendChild(span);
    glyphs.length = 0;
    content = "";
  };
  for (const ch of text) {
    if (ch === "\n") {
      flush();
      node.appendChild(document.createTextNode(ch));
      continue;
    }
    const glyph = props.resolveGlyph?.(ch) ?? { family: defaultResolveFont(ch) };
    if (glyphs[0] && !sameRun(glyphs[0], glyph)) flush();
    glyphs.push(glyph);
    content += monoClass !== undefined && ch === " " ? "\u00A0" : ch;
  }
  flush();
}

/* ---------- code editor ---------- */

export const CODE_LINES: readonly string[] = [
  'import { FC, useState, useMemo, useCallback } from "react";',
  'import { FontCard, CharacterGrid, Toolbar } from "./components";',
  'import { useFontMerge, useFontPreview } from "./hooks";',
  'import type { MergeConfig, CharSource } from "./types";',
  "",
  "/** 字体合成工作区：管理合成配置与字符来源 */",
  "interface WorkspaceProps {",
  "  initialConfig?: Partial<MergeConfig>;",
  "  onConfigChange?: (config: MergeConfig) => void;",
  "}",
  "",
  "const FontWorkspace: FC<WorkspaceProps> = ({ initialConfig }) => {",
  "  // 英文字体提供骨架，中文字体补齐汉字与标点",
  "  const [config, setConfig] = useState<MergeConfig>({",
  '    baseFont: "JetBrains Mono",',
  '    cjkFont: "Maple Mono CN",',
  "    coverage: 0.9997, // 目标覆盖率",
  "    overrides: new Map<string, CharSource>(),",
  "    ...initialConfig,",
  "  });",
  "",
  "  const { result, isLoading } = useFontMerge(config);",
  "  const { preview, setPreviewSize } = useFontPreview(result);",
  "",
  "  // 统计总字符数、缺失字符与手动调整数量",
  "  const stats = useMemo(() => ({",
  "    total: result?.characterCount ?? 0,",
  "    missing: result?.missingChars ?? [],",
  "    adjusted: config.overrides.size,",
  "  }), [result, config.overrides]);",
  "",
  "  // 单个字符改用另一侧字体时更新覆盖表",
  "  const handleOverride = useCallback((char: string, source: CharSource) => {",
  "    setConfig(prev => ({",
  "      ...prev,",
  "      overrides: new Map(prev.overrides).set(char, source),",
  "    }));",
  "  }, []);",
  "",
  '  if (isLoading) return <LoadingSpinner label="正在合成字体" />;',
  "",
  "  return (",
  '    <div className="workspace" data-theme={config.theme}>',
  "      <Toolbar",
  "        config={config}",
  "        onConfigChange={setConfig}",
  "        onBuild={() => buildFont(config)}",
  "      />",
  "      <CharacterGrid",
  "        characters={result?.grid ?? []}",
  "        onOverride={handleOverride}",
  "        showCodepoints={config.showCodepoints}",
  "      />",
  "      <StatusBar stats={stats} />",
  "    </div>",
  "  );",
  "};",
  "",
  "export default FontWorkspace;",
];

const KEYWORDS = new Set([
  "import", "export", "const", "function", "return", "if", "else",
  "type", "interface", "extends", "new", "throw", "async", "await", "from",
]);
const TYPES = new Set([
  "string", "number", "boolean", "React", "FC", "Props", "Node",
  "CSSProperties",
]);

const TOKEN_RE =
  /"(?:[^"]*)"|\/\/.*$|\/\*.*?\*\/|\b(?:import|export|const|function|return|if|else|type|interface|extends|new|throw|async|await|from)\b|\b(?:string|number|boolean|React|FC|Props|Node|CSSProperties)\b|[\u4e00-\u9fff]+|\b\d+\b|\s+|[^\s"/]+/g;

function tokenClass(token: string): string {
  if (token.startsWith('"')) return "s";
  if (token.startsWith("//") || token.startsWith("/*")) return "cm";
  if (KEYWORDS.has(token)) return "k";
  if (TYPES.has(token)) return "t";
  if (/^[\u4e00-\u9fff]+$/.test(token)) return "";
  if (/^\d+$/.test(token)) return "n";
  return "";
}

export function buildCode(props: SceneContentProps = {}): HTMLElement {
  const code = document.createElement("div");
  code.className = "kit-code";
  const lines = props.full ? CODE_LINES : CODE_LINES.slice(0, 16);
  lines.forEach((text, index) => {
    const line = document.createElement("div");
    line.className = "ln";
    const no = document.createElement("span");
    no.textContent = String(index + 1);
    line.appendChild(no);
    const content = document.createElement("span");
    if (text) {
      TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = TOKEN_RE.exec(text)) !== null) {
        appendText(content, match[0], props, tokenClass(match[0]));
      }
    } else {
      content.innerHTML = "&nbsp;";
    }
    line.appendChild(content);
    code.appendChild(line);
  });
  return code;
}

/* ---------- document ---------- */

/**
 * Per-character resolution for ANY document node (round 9, owner item 4):
 * every character of the sample — headings, body, list items, table
 * cells — renders in its WINNER font per codepoint, exactly like the
 * terminal and code cards. The document's STRUCTURE (sizes, weights,
 * table lines) is the consumer's CSS and stays untouched; no UI-font
 * text remains in the sample.
 *
 * Spaces stay PLAIN here (inside their resolved spans — never raw text
 * nodes): the NBSP rule serves the monospace cards' column alignment;
 * the document is proportional, and plain spaces keep its prose
 * copyable and matchable.
 */
function spanned(
  node: HTMLElement,
  text: string,
  props: SceneContentProps,
): HTMLElement {
  appendText(node, text, props);
  return node;
}

export function buildDocument(props: SceneContentProps = {}): HTMLElement {
  const doc = document.createElement("div");
  doc.className = "kit-doc";
  const semibold = props.emphasis?.[600] ?? props;
  const bold = props.emphasis?.[700] ?? props;

  const richText = (text: string): HTMLElement =>
    spanned(document.createElement("p"), text, props);

  /**
   * Inline code (round 8, owner item 5): the `<pre><code>` bodies
   * resolve PER CHARACTER through the same `resolveGlyph` the prose
   * uses — the commands render in the EFFECTIVE English font, never
   * the browser's monospace fallback (the spans carry their families;
   * tokens.css resets the UA's pre/code monospace default).
   */
  const codeBlock = (text: string): HTMLElement => {
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    spanned(code, text, props);
    pre.appendChild(code);
    return pre;
  };

  // A heading (or any single-run block) on the effective fonts.
  const heading = (tag: string, text: string): HTMLElement =>
    spanned(document.createElement(tag), text, tag === "h2" ? bold : semibold);

  // A list whose items render per character; an item's optional bold
  // lead keeps its weight while its characters still resolve.
  const list = (
    items: ReadonlyArray<{ lead?: string; text: string }>,
  ): HTMLElement => {
    const ul = document.createElement("ul");
    for (const item of items) {
      const li = document.createElement("li");
      if (item.lead !== undefined) {
        li.appendChild(
          spanned(document.createElement("strong"), item.lead, bold),
        );
      }
      spanned(li, item.text, props);
      ul.appendChild(li);
    }
    return ul;
  };

  // The table uses real rows and cells. Borders come from CSS.
  const table = (
    head: readonly string[],
    rows: ReadonlyArray<readonly string[]>,
  ): HTMLElement => {
    const tableEl = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const cell of head) {
      headRow.appendChild(spanned(document.createElement("th"), cell, semibold));
    }
    thead.appendChild(headRow);
    tableEl.appendChild(thead);
    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        tr.appendChild(spanned(document.createElement("td"), cell, props));
      }
      tbody.appendChild(tr);
    }
    tableEl.appendChild(tbody);
    return tableEl;
  };

  if (props.customText) {
    doc.appendChild(richText(props.customText));
    return doc;
  }

  doc.appendChild(heading("h2", title));
  doc.appendChild(
    richText(
      "把英文编程字体和优秀的中文字体合成为一个字体，让终端和编辑器里的中文不再依赖字体回退。",
    ),
  );
  doc.appendChild(heading("h3", headings.start));
  doc.appendChild(
    list([
      { text: "在左侧选择英文字体和中文字体" },
      { text: "勾选需要补充的文字范围" },
      { text: "在字符表中微调单个字符的来源" },
      { text: "点击「合成字体」，保存后打开文件检查效果" },
    ]),
  );
  doc.appendChild(heading("h3", headings.cli));
  doc.appendChild(
    codeBlock(
      "fontalloy build --help\nfontalloy build recipe.yaml",
    ),
  );
  doc.appendChild(heading("h3", headings.languages));
  doc.appendChild(
    table(
      columns,
      [
        ["简体中文", "6,765", "fc-lang zh_cn.orth"],
        ["繁体中文", "13,063", "fc-lang zh_tw.orth"],
        ["日文", "2,314", "fc-lang ja.orth"],
        ["韩文", "2,442", "fc-lang ko.orth"],
      ],
    ),
  );
  const quote = document.createElement("blockquote");
  quote.appendChild(
    richText("字体名只能用英文字母、数字和连字符，例如 ChHsich-SC。"),
  );
  doc.appendChild(quote);
  if (props.full) {
    doc.appendChild(heading("h3", headings.icons));
    doc.appendChild(
      richText("如果源字体含有 Nerd Font 图标，成品可将它们用于终端提示符和状态栏。"),
    );
    doc.appendChild(
      codeBlock("❯ git:(main) ✔  docker: running  ⚡ 99.97%"),
    );
    doc.appendChild(heading("h3", headings.faq));
    doc.appendChild(list(questions));
  }
  return doc;
}
