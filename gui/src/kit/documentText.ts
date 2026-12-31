/** Keep the sample text and the exact characters sent to the resolver together. */
export const title = "FontAlloy 使用指南";
export const headings = {
  start: "快速开始",
  cli: "命令行",
  languages: "支持的语言",
  icons: "Nerd Font 图标",
  faq: "常见问题",
};
export const columns = ["语言", "字符数", "来源"];
export const questions = [
  { lead: "中英文宽度不对齐？", text: " 直接组合保留原宽。想让一个中文占两个英文的位置，可选自动对齐和 2 倍英文宽。" },
  { lead: "某些字缺失？", text: " 在字符表查看两款字体各自包含的字形。两边都缺少的字符无法合入成品。" },
  { lead: "怎么选输出格式？", text: " 自动模式下，单个字面生成 TTF，多个字面打包为 TTC。网页可用单个字面的 WOFF2。" },
];

export const documentSamples = {
  600: [...Object.values(headings), ...columns].join(""),
  700: [title, ...questions.map((item) => item.lead)].join(""),
};
