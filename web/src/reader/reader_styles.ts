// CSS generator for the foliate-js iframe reading surface.
// INVARIANT: pure block layout, sharp corners, logical margins/paddings for
// vertical writing modes; keeps theme colors untouched.

import type { FontInfo } from "../../../shared/models.ts";
import { THEME_PALETTES, type BuiltinFontId, type ReaderPreferences } from "../../../shared/prefs.ts";

export const BUILTIN_FONT_STACKS: Record<BuiltinFontId, string> = {
  serif:
    '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "Hiragino Mincho ProN", "Yu Mincho", Georgia, serif',
  sans:
    '"Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans", "Microsoft YaHei UI", system-ui, sans-serif',
  kai: '"LXGW WenKai", "Kaiti SC", "STKaiti", "BiauKai", "KaiTi", serif',
  "jp-mincho":
    '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif CJK JP", "Source Han Serif JP", serif',
};

const FONT_FORMATS: Record<FontInfo["format"], string> = {
  woff2: "woff2",
  woff: "woff",
  ttf: "truetype",
  otf: "opentype",
};

function customFontId(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value.startsWith("custom:")) return null;
  const id = value.slice("custom:".length);
  return id.length > 0 ? id : null;
}

function escapeCssString(value: string): string {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, " ");
}

function numberOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Build the full stylesheet injected into each foliate-js content iframe.
 * Only custom fonts actively selected as primary/JP fonts get `@font-face`.
 */
export function buildReaderIframeCss(
  prefs: ReaderPreferences,
  activeFonts: FontInfo[],
  origin: string,
  options?: { isScrolled?: boolean },
): string {
  const palette = THEME_PALETTES[prefs.theme] ?? THEME_PALETTES["cool-white"];
  const fonts = Array.isArray(activeFonts) ? activeFonts : [];
  const baseOrigin = String(origin ?? "").replace(/\/+$/u, "");
  const translation = prefs.translation;
  const secondaryOpacity = Math.min(
    1,
    Math.max(0.4, numberOr(translation.secondaryOpacity, 0.7)),
  );
  const secondaryScale = translation.secondaryScale === 1 ? 1 : 0.9;
  const tertiaryOpacity = Math.min(
    1,
    Math.max(0.4, Number((secondaryOpacity - 0.12).toFixed(2))),
  );
  const pairSpacing = Math.min(
    0.8,
    Math.max(0.1, numberOr(prefs.pairSpacing, 0.25)),
  );
  const paragraphSpacing = Math.min(
    1.6,
    Math.max(0.2, numberOr(prefs.paragraphSpacing, 0.75)),
  );
  const fontSize = Math.min(28, Math.max(14, numberOr(prefs.fontSize, 18)));
  const lineHeight = Math.min(2.2, Math.max(1.4, numberOr(prefs.lineHeight, 1.8)));
  const textIndent = prefs.textIndent === 0 || prefs.textIndent === 1 ||
      prefs.textIndent === 2
    ? prefs.textIndent
    : 2;

  // Active custom font selection (primary + JP; deduplicated, primary first).
  const activeIds: string[] = [];
  const addActiveId = (value: string | null | undefined) => {
    const id = customFontId(value);
    if (id && !activeIds.includes(id)) activeIds.push(id);
  };
  addActiveId(prefs.primaryFont);
  addActiveId(prefs.jpFont);

  const findFont = (id: string): FontInfo | undefined =>
    fonts.find((font) => font && font.id === id);

  let fontFaceCss = "";
  for (const id of activeIds) {
    const font = findFont(id);
    if (!font) continue;
    const encodedId = encodeURIComponent(font.id);
    const encodedEtag = encodeURIComponent(font.etag ?? "");
    const format = FONT_FORMATS[font.format] ?? "woff2";
    const family = escapeCssString(font.familyName || font.id);
    fontFaceCss += `@font-face {
  font-family: "${family}";
  src: url("${baseOrigin}/api/fonts/${encodedId}?v=${encodedEtag}") format("${format}");
  font-display: swap;
}
`;
  }

  const primaryCustomId = customFontId(prefs.primaryFont);
  let primaryStack: string;
  if (primaryCustomId) {
    const font = findFont(primaryCustomId);
    primaryStack = font
      ? `"${escapeCssString(font.familyName || font.id)}", ${
        BUILTIN_FONT_STACKS.serif
      }`
      : BUILTIN_FONT_STACKS.serif;
  } else {
    primaryStack = BUILTIN_FONT_STACKS[prefs.primaryFont as BuiltinFontId] ??
      BUILTIN_FONT_STACKS.serif;
  }

  const jpPref = prefs.jpFont;
  let jpStack: string;
  if (jpPref === "auto-jp-mincho") {
    jpStack = BUILTIN_FONT_STACKS["jp-mincho"];
  } else if (jpPref === "follow-primary") {
    jpStack = primaryStack;
  } else {
    const jpCustomId = customFontId(jpPref);
    if (jpCustomId) {
      const font = findFont(jpCustomId);
      jpStack = font
        ? `"${escapeCssString(font.familyName || font.id)}", ${
          BUILTIN_FONT_STACKS["jp-mincho"]
        }`
        : BUILTIN_FONT_STACKS["jp-mincho"];
    } else {
      jpStack = BUILTIN_FONT_STACKS[jpPref as BuiltinFontId] ??
        BUILTIN_FONT_STACKS["jp-mincho"];
    }
  }

  let css = `${fontFaceCss}:root, html {
  color-scheme: ${palette.isDark ? "dark" : "light"};
  --nl-bg: ${palette.bgCanvas};
  --nl-surface: ${palette.bgSurface};
  --nl-subtle: ${palette.bgSubtle};
  --nl-ink: ${palette.inkPrimary};
  --nl-ink-secondary: ${palette.inkSecondary};
  --nl-ink-muted: ${palette.inkMuted};
  --nl-border: ${palette.borderHairline};
  --nl-accent: ${palette.accentInk};
  --nl-accent-brand: ${palette.accentBrand};
  --nl-ink-gpt: ${palette.inkGpt};
  --nl-ink-sakura: ${palette.inkSakura};
  --nl-selection: ${palette.selectionBg};
}
html, body {
  background-color: ${palette.bgCanvas} !important;
  color: ${palette.inkPrimary} !important;
}
body {
  font-family: ${primaryStack};
  font-size: ${fontSize}px;
  line-height: ${lineHeight};
  overflow-wrap: break-word;
}
::selection {
  background-color: ${palette.selectionBg};
}
img, svg, video {
  max-width: 100%;
  height: auto;
}
.nl-ch-head {
  display: block;
  margin-block-end: 1.25em;
}
.nl-ch-head h1 {
  display: block;
  margin-block: 0;
  font-size: 1.35em;
  line-height: 1.35;
  font-weight: 600;
}
.nl-ch-head .nl-ch-title-jp {
  display: block;
  margin-block-start: 0.35em;
  margin-block-end: 0;
  font-size: 0.86em;
  opacity: 0.62;
}
.nl-figure,
.nl-vol-cover {
  display: block;
  margin-block: 1.5em;
  margin-inline: auto;
  text-align: center;
  text-indent: 0 !important;
}
.nl-vol-cover {
  margin-block-start: 0;
  margin-block-end: 1.75em;
}
.nl-figure img,
.nl-vol-cover img {
  display: block;
  margin-inline: auto;
  max-width: 100%;
  max-height: 75vh;
  width: auto;
  height: auto;
}
.nl-pair {
  display: block;
  margin-block-end: ${paragraphSpacing}em;
}
.nl-line {
  display: block;
}
.nl-line[data-slot="primary"] {
  display: block;
}
.nl-line[data-slot="secondary"] {
  display: block;
  opacity: ${secondaryOpacity};
  font-size: ${secondaryScale}em;
  margin-block-start: ${pairSpacing}em;
}
.nl-line[data-slot="tertiary"] {
  display: block;
  opacity: ${tertiaryOpacity};
  font-size: ${Math.min(secondaryScale, 0.88)}em;
  margin-block-start: ${pairSpacing}em;
}
.nl-line[data-slot="hidden"] {
  display: none !important;
}
html:not([data-nl-hydrated="1"]) .nl-jp {
  opacity: 0.68;
  font-size: 0.92em;
}
p, .nl-line {
  text-indent: ${textIndent}em;
}
h1, h2, h3, figure, .nl-scene-break, p:has(> img) {
  text-indent: 0 !important;
}
.nl-line.nl-scene-break {
  display: block;
  text-align: center;
  letter-spacing: 0.25em;
  opacity: 0.72;
  margin-block: ${pairSpacing}em;
}
p[lang="ja"], .nl-line[lang="ja"] {
  font-family: ${jpStack};
}
ruby rt, ruby rp {
  line-height: 1;
}
html[data-nl-furigana="hide"] rt,
html[data-nl-furigana="hide"] rp {
  display: none !important;
}
[data-badge]::before {
  content: attr(data-badge);
  margin-inline-end: 0.45em;
  font-size: 0.72em;
  font-weight: 600;
  letter-spacing: 0.04em;
  opacity: 0.68;
  text-indent: 0;
}
[data-badge="GPT"]::before {
  color: ${palette.inkGpt};
}
[data-badge="Sakura"]::before {
  color: ${palette.inkSakura};
}
[data-search-reveal="true"] {
  display: block !important;
  border-inline-start: 2px solid var(--nl-accent);
  background: var(--nl-surface);
  padding: 0.45em 0.75em;
  border-radius: 0;
}
.nl-line[data-slot="hidden"][data-search-reveal="true"] {
  display: block !important;
  text-indent: 0;
}
`;

  if (palette.isDark) {
    css += `
img {
  filter: brightness(0.88);
}
`;
  }

  if (options?.isScrolled) {
    css += `
body {
  padding-block-end: 104px !important;
}
`;
  }

  return css;
}
