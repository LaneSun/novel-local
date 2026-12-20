// Pure / linkedom-testable unit tests for the foliate-js reader engine modules.

import { DOMParser as LinkedomDOMParser, parseHTML } from "linkedom";
import { DEFAULT_READER_PREFS } from "../shared/prefs.ts";
import type {
  FontInfo,
  LangKey,
} from "../shared/models.ts";
import type { BookLanguage } from "../shared/models.ts";
import type {
  ReaderPreferences,
  TranslationDisplayPrefs,
} from "../shared/prefs.ts";
import type { ChapterManifestEntry, ReaderManifestDto } from "../shared/api.ts";
import type { ChapterJsonlRecord } from "../shared/jsonl.ts";
import { sha1Async, sha1Bytes } from "../web/src/reader/sha1.ts";
import {
  buildBookAssetUrl,
  buildChapterHtml,
  escapeHtml,
  sanitizeInlineJpHtml,
  syncPairDOM,
} from "../web/src/reader/sync_pair_dom.ts";
import {
  computeEpubRangeTicks,
  computeManifestRangeTicks,
  computePrecisionWindow,
  decimateRangeTicks,
  filterTicksInWindow,
  lookupTickAtFraction,
  stepTickIndex,
} from "../web/src/reader/range_ticks.ts";
import {
  BUILTIN_FONT_STACKS,
  buildReaderIframeCss,
} from "../web/src/reader/reader_styles.ts";
import { createChapterBookAdapter } from "../web/src/reader/chapter_book.ts";
import {
  attachEpubSanitizer,
  sanitizeEpubMarkup,
} from "../web/src/reader/epub_loader.ts";
import {
  DEVICE_FONT_SIZE_STORAGE_KEY,
  migrateLegacyDeviceFontSize,
  PREFS_STORAGE_KEY,
  readLocalPrefs,
  readLocalUiSettings,
  sanitizeUiSettings,
  UI_STORAGE_KEY,
  writeLocalPrefs,
  writeLocalUiSettings,
} from "../web/src/lib/prefs_sync.ts";

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEquals(
  actual: unknown,
  expected: unknown,
  message = "",
): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: expected ${e}, got ${a}`,
    );
  }
}

function assertIncludes(
  haystack: string,
  needle: string,
  message = "",
): void {
  if (!haystack.includes(needle)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: expected to include ${
        JSON.stringify(needle)
      }\n--- haystack ---\n${haystack}`,
    );
  }
}

function assertNotIncludes(
  haystack: string,
  needle: string,
  message = "",
): void {
  if (haystack.includes(needle)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: did not expect to include ${
        JSON.stringify(needle)
      }`,
    );
  }
}

function assertMatch(value: string, re: RegExp, message = ""): void {
  if (!re.test(value)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: ${
        JSON.stringify(value)
      } did not match ${re}`,
    );
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function makeDoc(html: string): Document {
  const parsed = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return parsed.document as unknown as Document;
}

function classesOf(el: Element): string {
  return el.getAttribute("class") ?? "";
}

function directLineLangs(pair: Element): string[] {
  return Array.from(pair.children)
    .filter((child) => classesOf(child).split(/\s+/).includes("nl-line"))
    .map((child) => child.getAttribute("data-lang") ?? "");
}

function translatedPrefs(
  overrides: Partial<TranslationDisplayPrefs> = {},
): TranslationDisplayPrefs {
  return {
    layerOrder: ["sakura", "gpt", "jp"],
    enabled: { sakura: true, gpt: true, jp: true },
    primaryZhOnly: false,
    secondaryOpacity: 0.7,
    secondaryScale: 0.9,
    showSourceBadge: false,
    showFurigana: true,
    ...overrides,
  };
}

function readerPrefs(
  overrides: Partial<ReaderPreferences> = {},
): ReaderPreferences {
  const base: ReaderPreferences = structuredClone(DEFAULT_READER_PREFS);
  const translation = overrides.translation
    ? { ...base.translation, ...overrides.translation }
    : base.translation;
  return { ...base, ...overrides, translation };
}

// ---------------------------------------------------------------------------
// 1. SHA-1
// ---------------------------------------------------------------------------

Deno.test("sha1: matches official vectors for empty, abc, and long input", async () => {
  const vectors: Array<[string, string]> = [
    ["", "da39a3ee5e6b4b0d3255bfef95601890afd80709"],
    ["abc", "a9993e364706816aba3e25717850c26c9cd0d89d"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
    ],
  ];
  const encoder = new TextEncoder();

  for (const [input, expected] of vectors) {
    const fromString = sha1Bytes(input);
    assert(fromString instanceof Uint8Array, "sha1Bytes returns Uint8Array");
    assertEquals(fromString.length, 20, "20-byte digest");
    assertEquals(toHex(fromString), expected, `string vector ${input.length}`);

    const bytesInput = encoder.encode(input);
    assertEquals(
      toHex(sha1Bytes(bytesInput)),
      expected,
      `Uint8Array vector ${input.length}`,
    );

    const asyncBytes = await sha1Async(bytesInput);
    assert(asyncBytes instanceof Uint8Array, "sha1Async returns Uint8Array");
    assertEquals(asyncBytes.length, 20, "20-byte async digest");
    assertEquals(toHex(asyncBytes), expected, `async vector ${input.length}`);
  }

  // One million 'a's exercises many blocks and the 64-bit bit-length path.
  const million = sha1Bytes(new Uint8Array(1_000_000).fill(0x61));
  assertEquals(
    toHex(million),
    "34aa973cd4c4daa4f61eeb2bdbad27316534016f",
    "million-a vector",
  );
});

// ---------------------------------------------------------------------------
// 2. syncPairDOM
// ---------------------------------------------------------------------------

Deno.test("syncPairDOM: ZH-first reorder, anchor pinned, slots, badges, furigana", () => {
  const doc = makeDoc(
    `<div class="nl-pair" data-p="0">
      <div class="nl-anchor" id="hoisted-1"></div>
      <p class="nl-line nl-jp" data-lang="jp" lang="ja">jp</p>
      <p class="nl-line nl-gpt" data-lang="gpt" lang="zh-CN">gpt</p>
      <p class="nl-line nl-sakura" data-lang="sakura" lang="zh-CN">sakura</p>
    </div>`,
  );
  const pair = doc.querySelector(".nl-pair")!;
  const anchor = doc.getElementById("hoisted-1")!;
  const prefs = translatedPrefs({
    layerOrder: ["sakura", "gpt", "jp"],
    primaryZhOnly: false,
    showSourceBadge: true,
    showFurigana: false,
  });

  const stats = syncPairDOM(doc, prefs);
  assertEquals(doc.documentElement.getAttribute("data-nl-hydrated"), "1");
  assertEquals(doc.documentElement.getAttribute("data-nl-furigana"), "hide");
  assertEquals(stats, {
    totalPairs: 1,
    fallbackCount: 0,
    fallbackLangs: [],
    forcedFallbackCount: 0,
  });

  // Anchor remains the first child at index 0, untouched.
  assertEquals(pair.children[0], anchor, "anchor stays at index 0");
  assertEquals(pair.children[0].getAttribute("id"), "hoisted-1");

  assertEquals(directLineLangs(pair), ["sakura", "gpt", "jp"]);
  const sakura = pair.querySelector('[data-lang="sakura"]')!;
  const gpt = pair.querySelector('[data-lang="gpt"]')!;
  const jp = pair.querySelector('[data-lang="jp"]')!;
  assertEquals(sakura.getAttribute("data-slot"), "primary");
  assertEquals(gpt.getAttribute("data-slot"), "secondary");
  assertEquals(jp.getAttribute("data-slot"), "tertiary");
  assertEquals(sakura.getAttribute("data-badge"), "Sakura");
  assertEquals(gpt.getAttribute("data-badge"), "GPT");
  assertEquals(jp.getAttribute("data-badge"), "原文");

  // Re-running on already canonical order must not move any DOM nodes.
  let appendCalls = 0;
  const originalAppend = pair.appendChild.bind(pair);
  let patched = false;
  try {
    (pair as unknown as { appendChild: typeof pair.appendChild }).appendChild =
      ((child: Node) => {
        appendCalls++;
        return originalAppend(child);
      }) as typeof pair.appendChild;
    patched = true;
  } catch {
    // linkedom may keep appendChild non-writable in some versions; order check
    // below still verifies correctness.
  }
  syncPairDOM(doc, prefs);
  if (patched) {
    assertEquals(appendCalls, 0, "no redundant appendChild on stable order");
  }
  assertEquals(directLineLangs(pair), ["sakura", "gpt", "jp"]);
  assertEquals(pair.children[0], anchor, "anchor still pinned after resync");
});

Deno.test("syncPairDOM: JP-first order and showFurigana toggle", () => {
  const doc = makeDoc(
    `<div class="nl-pair" data-p="0">
      <div class="nl-anchor" id="a0"></div>
      <p class="nl-line nl-jp" data-lang="jp" lang="ja">jp</p>
      <p class="nl-line nl-gpt" data-lang="gpt" lang="zh-CN">gpt</p>
      <p class="nl-line nl-sakura" data-lang="sakura" lang="zh-CN">sakura</p>
    </div>`,
  );
  const pair = doc.querySelector(".nl-pair")!;
  const prefs = translatedPrefs({
    layerOrder: ["jp", "sakura", "gpt"],
    showFurigana: true,
    showSourceBadge: false,
  });

  syncPairDOM(doc, prefs);
  assertEquals(doc.documentElement.getAttribute("data-nl-furigana"), "show");
  assertEquals(pair.children[0], doc.getElementById("a0"));
  assertEquals(directLineLangs(pair), ["jp", "sakura", "gpt"]);
  assertEquals(
    pair.querySelector('[data-lang="jp"]')!.getAttribute("data-slot"),
    "primary",
  );
  assertEquals(
    pair.querySelector('[data-lang="sakura"]')!.getAttribute("data-slot"),
    "secondary",
  );
  assertEquals(
    pair.querySelector('[data-lang="gpt"]')!.getAttribute("data-slot"),
    "tertiary",
  );
  for (const line of Array.from(pair.querySelectorAll(".nl-line"))) {
    assertEquals(line.getAttribute("data-badge"), null, "badge removed when off");
  }

  const toggled = syncPairDOM(doc, { ...prefs, showFurigana: false });
  assertEquals(doc.documentElement.getAttribute("data-nl-furigana"), "hide");
  assertEquals(toggled.totalPairs, 1);
});

Deno.test("syncPairDOM: primaryZhOnly falls back to GPT when Sakura is missing", () => {
  const doc = makeDoc(
    `<div class="nl-pair" data-p="0">
      <div class="nl-anchor" id="a0"></div>
      <p class="nl-line nl-jp" data-lang="jp" lang="ja">jp</p>
      <p class="nl-line nl-gpt" data-lang="gpt" lang="zh-CN">gpt</p>
    </div>
    <div class="nl-pair" data-p="1">
      <p class="nl-line nl-jp" data-lang="jp" lang="ja">jp2</p>
      <p class="nl-line nl-gpt" data-lang="gpt" lang="zh-CN">gpt2</p>
      <p class="nl-line nl-sakura" data-lang="sakura" lang="zh-CN">sakura2</p>
    </div>`,
  );
  const prefs = translatedPrefs({
    layerOrder: ["sakura", "gpt", "jp"],
    enabled: { sakura: true, gpt: true, jp: true },
    primaryZhOnly: true,
  });

  const stats = syncPairDOM(doc, prefs);
  assertEquals(stats.totalPairs, 2);
  assertEquals(stats.fallbackCount, 1);
  assertEquals(stats.fallbackLangs, ["gpt"]);
  assertEquals(stats.forcedFallbackCount, 0);

  const pair0 = doc.querySelectorAll(".nl-pair")[0]!;
  const gpt0 = pair0.querySelector('[data-lang="gpt"]')!;
  const jp0 = pair0.querySelector('[data-lang="jp"]')!;
  assertEquals(gpt0.getAttribute("data-slot"), "primary");
  assertEquals(gpt0.getAttribute("data-fallback"), "gpt");
  assertEquals(jp0.getAttribute("data-slot"), "secondary");
  assertEquals(jp0.getAttribute("data-fallback"), null);
  assertEquals(pair0.children[0].getAttribute("class"), "nl-anchor");
  // Visible lines precede hidden lines.
  assertEquals(directLineLangs(pair0), ["gpt", "jp"]);

  const pair1 = doc.querySelectorAll(".nl-pair")[1]!;
  const sakura1 = pair1.querySelector('[data-lang="sakura"]')!;
  const gpt1 = pair1.querySelector('[data-lang="gpt"]')!;
  assertEquals(sakura1.getAttribute("data-slot"), "primary");
  assertEquals(sakura1.getAttribute("data-fallback"), null);
  assertEquals(gpt1.getAttribute("data-slot"), "hidden");
  assertEquals(directLineLangs(pair1), ["sakura", "jp", "gpt"]);
});

Deno.test("syncPairDOM: anti-blank safety net forces a fallback line", () => {
  const doc = makeDoc(
    `<div class="nl-pair" data-p="0">
      <div class="nl-anchor" id="a0"></div>
      <p class="nl-line nl-jp" data-lang="jp" lang="ja">only original</p>
    </div>
    <div class="nl-pair" data-p="1">
      <p class="nl-line nl-plain" data-lang="plain" lang="zh-CN">local txt</p>
    </div>`,
  );
  const prefs = translatedPrefs({
    layerOrder: ["sakura", "gpt", "jp"],
    enabled: { sakura: true, gpt: true, jp: false },
    primaryZhOnly: true,
  });

  const stats = syncPairDOM(doc, prefs);
  assertEquals(stats.totalPairs, 2);
  assertEquals(stats.forcedFallbackCount, 1);
  assertEquals(stats.fallbackCount, 0);

  const pair0 = doc.querySelectorAll(".nl-pair")[0]!;
  const jp = pair0.querySelector('[data-lang="jp"]')!;
  assertEquals(jp.getAttribute("data-slot"), "primary");
  assertEquals(jp.getAttribute("data-fallback"), "forced");
  assertEquals(pair0.children[0].getAttribute("class"), "nl-anchor");

  // Single-language Local TXT plain lines survive translation toggles too.
  const pair1 = doc.querySelectorAll(".nl-pair")[1]!;
  const plain = pair1.querySelector('[data-lang="plain"]')!;
  assertEquals(plain.getAttribute("data-slot"), "primary");
  assertEquals(plain.getAttribute("data-fallback"), null);
});

// ---------------------------------------------------------------------------
// 3. buildChapterHtml + escapeHtml
// ---------------------------------------------------------------------------

function baseRecord(
  overrides: Partial<ChapterJsonlRecord> = {},
): ChapterJsonlRecord {
  return {
    v: 1,
    seq: 0,
    chapterId: "ch-0001",
    titleJp: null,
    titleZh: null,
    paragraphs: [],
    gptParagraphs: null,
    sakuraParagraphs: null,
    lang: "ja" as BookLanguage,
    primaryUtf8Bytes: 256,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

Deno.test("buildChapterHtml: pairs, indent trim, escaping, scene breaks, titles", () => {
  const record = baseRecord({
    chapterId: "ch-1",
    titleZh: "第一章 <开始>",
    titleJp: "第一章「始まり」",
    paragraphs: [
      "\u3000\u3000最初の段落 <script>alert(1)</script>",
      "***",
      "終わり",
    ],
    gptParagraphs: [
      "　　中文第一段 & <b>粗体</b>",
      "***",
      "结束",
    ],
    sakuraParagraphs: [
      "  樱花译文 'quoted'",
      "---",
      "完",
    ],
  });

  const html = buildChapterHtml(record, "书籍 <标题>");
  assertMatch(html, /^<!DOCTYPE html>/i, "HTML5 doctype");
  assertIncludes(html, '<meta charset="utf-8">');
  assertIncludes(html, '<header class="nl-ch-head">');
  assertIncludes(html, "<h1>第一章 &lt;开始&gt;</h1>");
  assertIncludes(
    html,
    '<p class="nl-ch-title-jp" lang="ja">第一章「始まり」</p>',
  );
  assertIncludes(html, "<title>第一章 &lt;开始&gt; · 书籍 &lt;标题&gt;</title>");

  assertEquals((html.match(/class="nl-pair"/g) ?? []).length, 3);
  assertIncludes(
    html,
    '<div class="nl-pair" id="nl-p-0" data-p="0" data-langs="jp gpt sakura">',
  );

  // Leading full-width / ASCII spaces are trimmed before text-indent applies.
  assertNotIncludes(html, "\u3000");
  assertIncludes(
    html,
    '<p class="nl-line nl-jp" data-lang="jp" lang="ja">最初の段落 &lt;script&gt;alert(1)&lt;/script&gt;</p>',
  );
  assertIncludes(
    html,
    '<p class="nl-line nl-gpt" data-lang="gpt" lang="zh-CN">中文第一段 &amp; &lt;b&gt;粗体&lt;/b&gt;</p>',
  );
  assertIncludes(
    html,
    `<p class="nl-line nl-sakura" data-lang="sakura" lang="zh-CN">樱花译文 &#39;quoted&#39;</p>`,
  );

  // Raw markup is escaped; no executable script element survives.
  assertNotIncludes(html, "<script");
  assertIncludes(html, "&lt;script&gt;alert(1)&lt;/script&gt;");
  assertIncludes(html, "&amp;");
  assertIncludes(html, "&#39;");

  // Scene breaks are tagged for centered, indent-free block styling.
  assertIncludes(
    html,
    '<p class="nl-line nl-jp nl-scene-break" data-lang="jp" lang="ja">***</p>',
  );
  assertIncludes(
    html,
    '<p class="nl-line nl-gpt nl-scene-break" data-lang="gpt" lang="zh-CN">***</p>',
  );
  assertIncludes(
    html,
    '<p class="nl-line nl-sakura nl-scene-break" data-lang="sakura" lang="zh-CN">---</p>',
  );
});

Deno.test("buildChapterHtml: single-language Local TXT emits .nl-plain", () => {
  const zhHtml = buildChapterHtml(
    baseRecord({
      lang: "zh",
      paragraphs: ["\u3000\u3000本地中文正文 <i>x</i>", "第二段"],
    }),
    "本地 TXT",
  );
  assertIncludes(
    zhHtml,
    '<div class="nl-pair" id="nl-p-0" data-p="0" data-langs="plain">',
  );
  assertIncludes(
    zhHtml,
    '<p class="nl-line nl-plain" data-lang="plain" lang="zh-CN">本地中文正文 &lt;i&gt;x&lt;/i&gt;</p>',
  );
  assertNotIncludes(zhHtml, "nl-jp");
  assertNotIncludes(zhHtml, 'data-lang="jp"');
  assertIncludes(zhHtml, '<p class="nl-line nl-plain" data-lang="plain" lang="zh-CN">第二段</p>');

  const enHtml = buildChapterHtml(
    baseRecord({
      lang: "en",
      paragraphs: ["\u3000Hello & goodbye"],
    }),
    "Local TXT",
  );
  assertIncludes(
    enHtml,
    '<p class="nl-line nl-plain" data-lang="plain" lang="en">Hello &amp; goodbye</p>',
  );

  // Japanese single-language Local TXT uses the normal JP line, not nl-plain.
  const jaHtml = buildChapterHtml(
    baseRecord({
      lang: "ja",
      paragraphs: ["日本語の本文"],
    }),
    "Local TXT",
  );
  assertIncludes(jaHtml, 'data-langs="jp"');
  assertIncludes(
    jaHtml,
    '<p class="nl-line nl-jp" data-lang="jp" lang="ja">日本語の本文</p>',
  );
  assertNotIncludes(jaHtml, "nl-plain");
});

Deno.test("escapeHtml escapes all HTML metacharacters", () => {
  assertEquals(
    escapeHtml(`<a href="x">Tom & Jerry's</a>`),
    "&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;",
  );
});

// ---------------------------------------------------------------------------
// 4. buildReaderIframeCss + BUILTIN_FONT_STACKS
// ---------------------------------------------------------------------------

function fontFixture(
  id: string,
  familyName: string,
  format: FontInfo["format"],
  etag: string,
): FontInfo {
  return {
    id,
    filename: `${id}.${format}`,
    familyName,
    format,
    sizeBytes: 1024,
    etag,
  };
}

Deno.test("buildReaderIframeCss: active custom @font-face only, no flex/invert, scrolled padding, sharp callout", () => {
  assertEquals(BUILTIN_FONT_STACKS.serif, '"Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", "Hiragino Mincho ProN", "Yu Mincho", Georgia, serif');
  assertEquals(BUILTIN_FONT_STACKS.sans, '"Source Han Sans SC", "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans", "Microsoft YaHei UI", system-ui, sans-serif');
  assertEquals(BUILTIN_FONT_STACKS.kai, '"LXGW WenKai", "Kaiti SC", "STKaiti", "BiauKai", "KaiTi", serif');
  assertEquals(BUILTIN_FONT_STACKS["jp-mincho"], '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif CJK JP", "Source Han Serif JP", serif');

  const fonts = [
    fontFixture("font-primary", "Custom Primary", "woff2", "etag-1"),
    fontFixture("font-jp", 'Custom "JP"', "otf", "e/2"),
    fontFixture("font-unused", "Unused Font", "ttf", "etag-3"),
  ];
  const origin = "http://192.168.1.10:8787";
  const prefs = readerPrefs({
    theme: "cool-white",
    primaryFont: "custom:font-primary",
    jpFont: "custom:font-jp",
    fontSize: 19,
    lineHeight: 1.85,
    paragraphSpacing: 0.75,
    pairSpacing: 0.3,
    textIndent: 2,
    translation: {
      ...DEFAULT_READER_PREFS.translation,
      secondaryOpacity: 0.72,
      secondaryScale: 0.9,
    },
  });

  const css = buildReaderIframeCss(prefs, fonts, origin);
  const primaryUrl =
    `url("${origin}/api/fonts/${encodeURIComponent("font-primary")}?v=${encodeURIComponent("etag-1")}")`;
  const jpUrl =
    `url("${origin}/api/fonts/${encodeURIComponent("font-jp")}?v=${encodeURIComponent("e/2")}")`;

  assertIncludes(css, primaryUrl, "primary custom font uses absolute origin URL");
  assertIncludes(css, jpUrl, "jp custom font uses absolute origin URL");
  assertNotIncludes(css, "font-unused", "inactive custom font not emitted");
  assertNotIncludes(css, "Unused Font", "inactive font family not referenced");
  assertEquals((css.match(/@font-face/g) ?? []).length, 2, "two active faces");
  assertIncludes(css, 'format("woff2")');
  assertIncludes(css, 'format("opentype")');
  assertIncludes(css, 'font-family: "Custom \\"JP\\"";');

  // Exact theme tokens, no invert filter in light mode.
  assertIncludes(css, "background-color: #FFFFFF !important;");
  assertIncludes(css, "color: #111315 !important;");
  assertIncludes(css, "--nl-surface: #F6F7F9;");
  assertIncludes(css, "margin-block-end: 0.75em;");
  assertIncludes(css, "margin-block-start: 0.3em;");
  assertIncludes(css, "text-indent: 2em;");
  assertIncludes(css, "h1, h2, h3, figure, .nl-scene-break, p:has(> img)");
  assertIncludes(css, 'p[lang="ja"], .nl-line[lang="ja"]');
  assertIncludes(css, BUILTIN_FONT_STACKS["jp-mincho"]);
  assertIncludes(css, ".nl-line[data-slot=\"hidden\"] {\n  display: none !important;\n}");
  assertMatch(
    css,
    /\.nl-line\[data-slot="secondary"\]\s*\{[^}]*opacity:\s*0\.72;[^}]*font-size:\s*0\.9em;[^}]*margin-block-start:\s*0\.3em;/,
  );
  assertMatch(
    css,
    /\.nl-line\[data-slot="tertiary"\]\s*\{[^}]*display:\s*block;/,
  );
  assertIncludes(css, "[data-badge]::before");
  assertIncludes(css, "text-indent: 0;");

  // Write.as cool borderless marginalia callout with sharp corners.
  assertMatch(
    css,
    /\[data-search-reveal="true"\]\s*\{\s*display:\s*block\s*!important;\s*border-inline-start:\s*2px solid var\(--nl-accent\);\s*background:\s*var\(--nl-surface\);\s*padding:\s*0\.45em 0\.75em;\s*border-radius:\s*0;/,
  );
  const radii = Array.from(css.matchAll(/border-radius:\s*([^;}]+)/g), (m) =>
    m[1].trim());
  assert(radii.length > 0, "callout border-radius present");
  for (const radius of radii) {
    assertEquals(radius, "0", "zero border-radius everywhere");
  }

  // Strict invariants.
  assert(!/display\s*:\s*flex/i.test(css), "zero display:flex");
  assert(!/\bflex\b/i.test(css), "zero flexbox keywords");
  assert(!/filter\s*:\s*invert/i.test(css), "never invert filter");
  assert(!/writing-mode\s*:/i.test(css), "never force writing-mode");
  assertIncludes(css, "margin-block-start", "logical margin start used");
  assertIncludes(css, "margin-block-end", "logical margin end used");

  // Paginated mode has no end-of-chapter footer padding.
  assertNotIncludes(css, "padding-block-end: 104px");

  // Scrolled mode adds host-footer clearance.
  const scrolledCss = buildReaderIframeCss(prefs, fonts, origin, {
    isScrolled: true,
  });
  assertIncludes(scrolledCss, "padding-block-end: 104px !important;");
  assertMatch(scrolledCss, /body\s*\{\s*padding-block-end:\s*104px !important;\s*\}/);

  // Dark theme uses exact palette colors and gentle image brightness, no invert.
  const darkCss = buildReaderIframeCss(
    { ...prefs, theme: "slate-dark" },
    fonts,
    origin,
  );
  assertIncludes(darkCss, "background-color: #141619 !important;");
  assertIncludes(darkCss, "color: #DCE0E6 !important;");
  assertIncludes(darkCss, "filter: brightness(0.88);");
  assert(!/filter\s*:\s*invert/i.test(darkCss), "dark theme never inverts");

  // Built-in fonts do not emit any @font-face even when activeFonts is non-empty.
  const builtinCss = buildReaderIframeCss(
    readerPrefs({ primaryFont: "serif", jpFont: "auto-jp-mincho" }),
    fonts,
    origin,
  );
  assertNotIncludes(builtinCss, "@font-face");
  assertNotIncludes(builtinCss, "/api/fonts/");
  assertIncludes(builtinCss, BUILTIN_FONT_STACKS.serif);
  assertNotIncludes(builtinCss, "filter: brightness");

  // jpFont = follow-primary shares the primary custom face without duplicate face.
  const followCss = buildReaderIframeCss(
    readerPrefs({
      primaryFont: "custom:font-primary",
      jpFont: "follow-primary",
    }),
    fonts,
    origin,
  );
  assertEquals((followCss.match(/@font-face/g) ?? []).length, 1);
  assertIncludes(followCss, primaryUrl);
});

// ---------------------------------------------------------------------------
// 5. ChapterBookAdapter (layer 1 cache/prefetch + layer 2 blob lifecycle)
// ---------------------------------------------------------------------------

function makeChapterManifest(
  count: number,
  withVolumes = false,
): ReaderManifestDto {
  return {
    bookKey: "web:syosetu:n123",
    volumeKey: null,
    kind: "web",
    readerType: "chapter-jsonl",
    title: "测试小说",
    titleJp: "テスト小説",
    authors: ["Author A"],
    language: "ja",
    contentRevision: "rev-1",
    mergeRev: null,
    hasCover: false,
    sections: Array.from({ length: count }, (_, i) => ({
      sectionIndex: i,
      chapterId: `ch-${i + 1}`,
      volumeTitle: withVolumes ? (i < 2 ? "第一卷" : "第二卷") : null,
      titleJp: `第${i + 1}話`,
      titleZh: `第${i + 1}章`,
      size: i === 0 ? 10 : 1000 * (i + 1),
      hasJp: true,
      hasGpt: true,
      hasSakura: false,
    })),
    progress: null,
  };
}

function makeChapterRecord(sectionIndex: number): ChapterJsonlRecord {
  return baseRecord({
    seq: sectionIndex,
    chapterId: `ch-${sectionIndex + 1}`,
    titleJp: `第${sectionIndex + 1}話`,
    titleZh: `第${sectionIndex + 1}章`,
    paragraphs: [`段落 ${sectionIndex}`],
    gptParagraphs: [`译文 ${sectionIndex}`],
    sakuraParagraphs: null,
    lang: "ja",
  });
}

Deno.test("ChapterBookAdapter: TOC nesting, section contract, href resolution", async () => {
  const flat = createChapterBookAdapter(
    makeChapterManifest(3, false),
    (i) => Promise.resolve(makeChapterRecord(i)),
    () => Promise.resolve(null),
  );
  assertEquals(flat.dir, "ltr");
  assertEquals(flat.rendition, { layout: "reflowable" });
  assertEquals(flat.metadata.title, "测试小说");
  assertEquals(flat.metadata.language, "ja");
  assertEquals(flat.toc.map((t) => t.href), [
    "ch:ch-1",
    "ch:ch-2",
    "ch:ch-3",
  ]);
  assertEquals(flat.sections.map((s) => s.id), [
    "ch:ch-1",
    "ch:ch-2",
    "ch:ch-3",
  ]);
  assertEquals(flat.sections[0].size, 256, "size clamped to >= 256");
  assertEquals(flat.sections[1].size, 2000);
  assert(flat.sections.every((s) => s.linear === "yes"), "all linear yes");
  assertEquals(flat.sections[0].unload !== undefined, true);

  assertEquals(flat.splitTOCHref("ch:ch-2"), ["ch:ch-2", null]);
  assertEquals(flat.splitTOCHref("ch:ch-2#frag"), ["ch:ch-2", "frag"]);

  const resolved = flat.resolveHref("ch:ch-2");
  assert(resolved, "resolveHref finds section");
  assertEquals(resolved!.index, 1);
  const resolvedFrag = flat.resolveHref("ch:ch-2#nl-p-0");
  assert(resolvedFrag, "resolveHref with fragment");
  assertEquals(resolvedFrag!.index, 1);

  const linkedomDoc = new LinkedomDOMParser().parseFromString(
    `<html><body><div class="nl-pair" id="nl-p-0" data-p="0"></div><a name="named-anchor"></a></body></html>`,
    "text/html",
  ) as unknown as Document;
  assertEquals(
    flat.getTOCFragment(linkedomDoc, "nl-p-0")?.getAttribute("id"),
    "nl-p-0",
  );
  assertEquals(
    flat.getTOCFragment(linkedomDoc, "named-anchor")?.getAttribute("name"),
    "named-anchor",
  );
  assertEquals(flat.getTOCFragment(linkedomDoc, "missing"), null);
  assertEquals(flat.getTOCFragment(linkedomDoc, null), null);

  assertEquals(flat.isExternal("https://example.com/x"), true);
  assertEquals(flat.isExternal("mailto:a@b.c"), true);
  assertEquals(flat.isExternal("ch:ch-1"), false);
  assertEquals(flat.isExternal("#frag"), false);
  assertEquals(await flat.getCover(), null);
  flat.destroy();

  const nested = createChapterBookAdapter(
    makeChapterManifest(4, true),
    (i) => Promise.resolve(makeChapterRecord(i)),
    () => Promise.resolve(null),
  );
  assertEquals(nested.toc.length, 2);
  assertEquals(nested.toc[0].label, "第一卷");
  assertEquals(nested.toc[0].subitems?.length, 2);
  assertEquals(nested.toc[0].subitems?.[0].href, "ch:ch-1");
  assertEquals(nested.toc[1].label, "第二卷");
  assertEquals(nested.toc[1].subitems?.map((t) => t.href), [
    "ch:ch-3",
    "ch:ch-4",
  ]);
  nested.destroy();
});

Deno.test("ChapterBookAdapter: blob lifecycle, LRU cache, in-flight dedup, prefetch abort", async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalIdle = (globalThis as Record<string, unknown>).requestIdleCallback;
  const originalCancelIdle =
    (globalThis as Record<string, unknown>).cancelIdleCallback;

  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let urlCounter = 0;
  const fetchCalls: number[] = [];
  const signalsByIndex = new Map<number, AbortSignal | undefined>();

  URL.createObjectURL = ((_blob: Blob) => {
    const url = `blob:test/${++urlCounter}`;
    createdUrls.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revokedUrls.push(url);
  }) as typeof URL.revokeObjectURL;

  const idleTimers: number[] = [];
  (globalThis as Record<string, unknown>).requestIdleCallback = ((
    cb: (deadline: { didTimeout: boolean; timeRemaining: () => number }) => void,
  ) => {
    const id = setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 50 }), 0);
    idleTimers.push(id as unknown as number);
    return id as unknown as number;
  }) as unknown;
  (globalThis as Record<string, unknown>).cancelIdleCallback = ((id: number) => {
    clearTimeout(id);
  }) as unknown;

  try {
    const book = createChapterBookAdapter(
      makeChapterManifest(25),
      async (sectionIndex, _chapterId, signal) => {
        fetchCalls.push(sectionIndex);
        signalsByIndex.set(sectionIndex, signal);
        return makeChapterRecord(sectionIndex);
      },
      () => Promise.resolve(null),
    );

    // In-flight dedup: two concurrent loads for section 0 fetch exactly once.
    const [url0a, url0b] = await Promise.all([
      book.sections[0].load(),
      book.sections[0].load(),
    ]);
    assertEquals(fetchCalls.filter((i) => i === 0).length, 1, "dedup in-flight");
    assert(url0a !== url0b, "each load mints a fresh blob URL");
    // Loading the same section replaces its active URL and revokes the old one.
    assert(revokedUrls.includes(url0a), "previous section URL revoked");
    book.sections[0].unload();
    assert(revokedUrls.includes(url0b), "unload revokes section URL");

    // Layer 2 isolation: load sections 1 and 2, unload 1 only revokes URL 1.
    const url1 = await book.sections[1].load();
    const url2 = await book.sections[2].load();
    const revokedBefore = revokedUrls.length;
    book.sections[1].unload();
    assertEquals(revokedUrls.slice(revokedBefore), [url1]);
    assert(!revokedUrls.includes(url2), "unrelated section URL stays alive");
    book.destroy();
    assert(revokedUrls.includes(url2), "destroy revokes all active URLs");

    // Prefetch around index 0 (index+1, index-1[invalid], index+2) without blobs.
    const prefetchBook = createChapterBookAdapter(
      makeChapterManifest(10),
      async (sectionIndex) => {
        fetchCalls.push(sectionIndex);
        signalsByIndex.set(sectionIndex, undefined);
        return makeChapterRecord(sectionIndex);
      },
      () => Promise.resolve(null),
    );
    const urlsBeforePrefetch = createdUrls.length;
    const callsBeforePrefetch = fetchCalls.length;
    prefetchBook.prefetchAround(0);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const prefetchedIndices = fetchCalls.slice(callsBeforePrefetch).sort((a, b) => a - b);
    assertEquals(prefetchedIndices, [1, 2], "prefetched index+1 and index+2 only");
    assertEquals(createdUrls.length, urlsBeforePrefetch, "prefetch mints no blob URLs");
    // Cached records avoid refetch on actual load.
    const callsBeforeLoad = fetchCalls.length;
    await prefetchBook.sections[1].load();
    assertEquals(fetchCalls.length, callsBeforeLoad, "prefetched record served from cache");
    prefetchBook.destroy();

    // LRU cache keeps only 20 parsed records.
    const lruCalls: number[] = [];
    const lruBook = createChapterBookAdapter(
      makeChapterManifest(25),
      async (sectionIndex) => {
        lruCalls.push(sectionIndex);
        return makeChapterRecord(sectionIndex);
      },
      () => Promise.resolve(null),
    );
    for (let i = 0; i < 21; i++) {
      await lruBook.sections[i].load();
      lruBook.sections[i].unload();
    }
    assertEquals(lruCalls.length, 21);
    // Section 0 was evicted by the 21st entry; loading it again refetches.
    await lruBook.sections[0].load();
    assertEquals(lruCalls.filter((i) => i === 0).length, 2, "LRU evicted section 0");
    // Section 20 is still cached.
    await lruBook.sections[20].load();
    assertEquals(lruCalls.filter((i) => i === 20).length, 1, "recent section cached");
    lruBook.destroy();

    // Prefetch abort on jump / destroy: pending fetch signals are aborted.
    const pendingResolvers: Array<() => void> = [];
    const pendingSignals: AbortSignal[] = [];
    const slowBook = createChapterBookAdapter(
      makeChapterManifest(10),
      (sectionIndex, _chapterId, signal) => {
        if (signal) pendingSignals.push(signal);
        return new Promise<ChapterJsonlRecord>((resolve) => {
          pendingResolvers.push(() => resolve(makeChapterRecord(sectionIndex)));
        });
      },
      () => Promise.resolve(null),
    );
    slowBook.prefetchAround(2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert(pendingSignals.length >= 1, "prefetch started fetch with signal");
    slowBook.prefetchAround(7);
    assert(
      pendingSignals.some((sig) => sig.aborted),
      "new prefetchAround aborts previous prefetch",
    );
    slowBook.destroy();
    assert(
      pendingSignals.every((sig) => sig.aborted),
      "destroy aborts all pending prefetches",
    );
    // Resolve pending promises so nothing lingers.
    for (const resolve of pendingResolvers) resolve();
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    if (originalIdle === undefined) {
      delete (globalThis as Record<string, unknown>).requestIdleCallback;
    } else {
      (globalThis as Record<string, unknown>).requestIdleCallback = originalIdle;
    }
    if (originalCancelIdle === undefined) {
      delete (globalThis as Record<string, unknown>).cancelIdleCallback;
    } else {
      (globalThis as Record<string, unknown>).cancelIdleCallback = originalCancelIdle;
    }
    for (const id of idleTimers) clearTimeout(id);
  }
});

// ---------------------------------------------------------------------------
// 6. EPUB Layer-1 XSS sanitizer (pure string / EventTarget logic)
// ---------------------------------------------------------------------------

Deno.test("epub sanitizer: strips scripts and inline event handlers in HTML/XHTML/SVG", async () => {
  const dirty =
    `<div onclick="evil()">ok</div><script type="text/javascript">bad()</script>` +
    `<img src=x onerror=alert(1)><SCRIPT src="x.js"></SCRIPT>` +
    `<svg onload = "pwn()"><circle /></svg>`;
  const clean = sanitizeEpubMarkup(dirty);
  assertNotIncludes(clean, "<script");
  assertNotIncludes(clean, "onclick");
  assertNotIncludes(clean, "onerror");
  assertNotIncludes(clean, "onload");
  assertNotIncludes(clean, "bad()");
  assertNotIncludes(clean, "evil()");
  assertNotIncludes(clean, "alert(1)");
  assertNotIncludes(clean, "pwn()");
  assertIncludes(clean, "<div>ok</div>");
  assertIncludes(clean, "<img src=x>");
  assertIncludes(clean, "<circle />");

  const book: { transformTarget?: EventTarget } = {
    transformTarget: new EventTarget(),
  };
  attachEpubSanitizer(book);

  const syncDetail = {
    data: `<p onclick="x()">hi</p><script>bad()</script>`,
    type: "application/xhtml+xml",
    name: "OEBPS/ch1.xhtml",
  };
  book.transformTarget!.dispatchEvent(new CustomEvent("data", { detail: syncDetail }));
  assertEquals(syncDetail.data, "<p>hi</p>");

  const asyncDetail = {
    data: Promise.resolve(`<svg onload=alert(1)></svg><script>x</script>`),
    type: "image/svg+xml",
    name: "OEBPS/img.svg",
  };
  book.transformTarget!.dispatchEvent(new CustomEvent("data", { detail: asyncDetail }));
  const resolved = await asyncDetail.data;
  assertEquals(resolved, "<svg></svg>");

  const untouchedDetail = {
    data: `<p onclick="keep()">css?</p>`,
    type: "text/css",
    name: "OEBPS/style.css",
  };
  book.transformTarget!.dispatchEvent(new CustomEvent("data", { detail: untouchedDetail }));
  assertEquals(untouchedDetail.data, `<p onclick="keep()">css?</p>`);
});

// ---------------------------------------------------------------------------
// 7. Wave C Part 1: jpHtml, chapter images, volume cover, range ticks
// ---------------------------------------------------------------------------

Deno.test("buildChapterHtml: jpHtmlParagraphs preserves ruby/rt/rp and strips scripts/attrs", () => {
  const record = baseRecord({
    paragraphs: [
      "\u3000\u3000<ruby>漢字<rt>かんじ</rt></ruby>",
      "<ruby>次<rt>つぎ</rt></ruby>",
    ],
    jpHtmlParagraphs: [
      "\u3000\u3000<ruby data-x=\"1\">漢字<rt onclick=\"evil()\">かんじ</rt><rp>(</rp></ruby><script>alert(1)</script><em onmouseover=\"x()\">強調</em><style>.x{color:red}</style>",
      "<strong onclick=\"bad()\">太字</strong><br/>",
    ],
    gptParagraphs: [
      "<script>alert('gpt')</script>译文1",
      "译文2",
    ],
  });
  const html = buildChapterHtml(record, "书");
  assertIncludes(
    html,
    '<p class="nl-line nl-jp" data-lang="jp" lang="ja"><ruby>漢字<rt>かんじ</rt><rp>(</rp></ruby><em>強調</em></p>',
  );
  assertIncludes(
    html,
    '<p class="nl-line nl-jp" data-lang="jp" lang="ja"><strong>太字</strong><br></p>',
  );
  assertNotIncludes(html, "<script");
  assertNotIncludes(html, "alert(1)");
  assertNotIncludes(html, "onclick");
  assertNotIncludes(html, "onmouseover");
  assertNotIncludes(html, "data-x");
  assertNotIncludes(html, "<style");

  assertEquals(
    sanitizeInlineJpHtml(
      "\u3000 <div> hello <br/> <b onclick=x>world</b></div>",
    ),
    "hello <br> world",
  );
  assertEquals(
    sanitizeInlineJpHtml("  　<ruby><em>標</em><rt>ひょう</rt></ruby>"),
    "<ruby><em>標</em><rt>ひょう</rt></ruby>",
  );
});

Deno.test("buildChapterHtml: images anchored before/after/tail with encoded asset URLs", () => {
  const record = baseRecord({
    lang: "ja",
    paragraphs: ["P0", "P1"],
    images: [
      {
        afterParagraph: -1,
        assetPath: "/covers\\front page.png",
        alt: "扉絵 <1>",
      },
      {
        afterParagraph: 0,
        assetPath: "volumes/vol 1.assets/图 1.jpg",
        alt: "插图",
      },
      { afterParagraph: 99, assetPath: "tail\\end image.jpg", alt: "末尾" },
      { afterParagraph: 0, assetPath: "../evil.png", alt: "bad" },
    ],
  });
  const html = buildChapterHtml(record, "书", { bookKey: "web:novel/测试" });
  const keyEnc = encodeURIComponent("web:novel/测试");
  const frontUrl = `/api/books/${keyEnc}/assets/covers/front%20page.png`;
  const midUrl = `/api/books/${keyEnc}/assets/volumes/vol%201.assets/${
    encodeURIComponent("图 1.jpg")
  }`;
  const tailUrl = `/api/books/${keyEnc}/assets/tail/end%20image.jpg`;
  const frontFig =
    `<figure class="nl-figure" data-after-p="-1"><img src="${frontUrl}" alt="扉絵 &lt;1&gt;" loading="lazy" decoding="async" /></figure>`;
  const midFig =
    `<figure class="nl-figure" data-after-p="0"><img src="${midUrl}" alt="插图" loading="lazy" decoding="async" /></figure>`;
  const tailFig =
    `<figure class="nl-figure" data-after-p="99"><img src="${tailUrl}" alt="末尾" loading="lazy" decoding="async" /></figure>`;

  const p0Index = html.indexOf('id="nl-p-0"');
  const p1Index = html.indexOf('id="nl-p-1"');
  const frontIndex = html.indexOf(frontFig);
  const midIndex = html.indexOf(midFig);
  const tailIndex = html.indexOf(tailFig);
  assert(frontIndex >= 0, "front figure emitted");
  assert(midIndex >= 0, "mid figure emitted");
  assert(tailIndex >= 0, "tail figure emitted");
  assert(frontIndex < p0Index, "afterParagraph -1 appears before paragraph 0");
  assert(p0Index < midIndex && midIndex < p1Index, "afterParagraph 0 follows pair 0");
  assert(
    p1Index < tailIndex && tailIndex < html.indexOf("</main>"),
    "afterParagraph past end appears at end of main",
  );
  assertNotIncludes(html, "evil.png");

  const imageOnly = buildChapterHtml(
    baseRecord({
      paragraphs: [],
      images: [{ afterParagraph: -1, assetPath: "front.jpg", alt: "only" }],
    }),
    "书",
    { bookKey: "local:x" },
  );
  assertIncludes(
    imageOnly,
    '<main class="nl-ch-body">\n<figure class="nl-figure" data-after-p="-1"><img src="/api/books/local%3Ax/assets/front.jpg" alt="only" loading="lazy" decoding="async" /></figure>\n</main>',
  );

  assertEquals(
    buildBookAssetUrl("k", "\\volumes\\a b.png"),
    "/api/books/k/assets/volumes/a%20b.png",
  );
  assertEquals(buildBookAssetUrl("k", "/a/b.png"), "/api/books/k/assets/a/b.png");
  assertEquals(buildBookAssetUrl("k", "../x.png"), "");
  assertEquals(buildBookAssetUrl("k", ""), "");
  assertNotIncludes(buildChapterHtml(record, "书"), "nl-figure");
});

Deno.test("buildChapterHtml: volume cover banner when enabled with safe URL", () => {
  const record = baseRecord({
    volumeTitleZh: "第一卷 <上>",
    paragraphs: ["p"],
  });
  const coverUrl = "/api/books/k/cover?volumeKey=v1";
  const html = buildChapterHtml(record, "书名", {
    bookKey: "k",
    showVolumeCover: true,
    volumeCoverUrl: coverUrl,
  });
  assertIncludes(
    html,
    `<figure class="nl-vol-cover"><img src="${coverUrl}" alt="第一卷 &lt;上&gt;" loading="eager" decoding="async" /></figure><header class="nl-ch-head">`,
  );
  assertNotIncludes(
    buildChapterHtml(record, "书名", {
      bookKey: "k",
      showVolumeCover: false,
      volumeCoverUrl: coverUrl,
    }),
    "nl-vol-cover",
  );
  assertNotIncludes(
    buildChapterHtml(record, "书名", {
      bookKey: "k",
      showVolumeCover: true,
      volumeCoverUrl: "javascript:alert(1)",
    }),
    "nl-vol-cover",
  );
  assertIncludes(
    buildChapterHtml(record, "书名", {
      bookKey: "k",
      showVolumeCover: true,
      volumeCoverUrl: "blob:https://example.test/1",
    }),
    '<figure class="nl-vol-cover">',
  );

  // Absolute origin resolution for blob: iframe compatibility
  const absHtml = buildChapterHtml(
    baseRecord({
      volumeTitleZh: "第一卷",
      paragraphs: ["p0"],
      images: [{ afterParagraph: 0, assetPath: "volumes/v1.assets/img-001.svg", alt: "插画" }],
    }),
    "书名",
    {
      bookKey: "wenku:w1",
      showVolumeCover: true,
      volumeCoverUrl: "/api/books/wenku%3Aw1/cover?volumeKey=v1",
      assetBaseOrigin: "http://127.0.0.1:18787",
    },
  );
  assertIncludes(
    absHtml,
    '<figure class="nl-vol-cover"><img src="http://127.0.0.1:18787/api/books/wenku%3Aw1/cover?volumeKey=v1"',
  );
  assertIncludes(
    absHtml,
    '<figure class="nl-figure" data-after-p="0"><img src="http://127.0.0.1:18787/api/books/wenku%3Aw1/assets/volumes/v1.assets/img-001.svg"',
  );
});

Deno.test("range_ticks: Foliate manifest fractions, decimation at 1500 chapters, lookup", () => {
  const sections: ChapterManifestEntry[] = [
    {
      sectionIndex: 0,
      chapterId: "c0",
      volumeKey: "v1",
      volumeTitle: "Vol 1",
      volumeTitleZh: "第一卷",
      titleZh: "第一章",
      titleJp: "一",
      size: 10,
      hasJp: true,
      hasGpt: false,
      hasSakura: false,
    },
    {
      sectionIndex: 1,
      chapterId: "c1",
      volumeKey: "v1",
      volumeTitle: "Vol 1",
      volumeTitleZh: "第一卷",
      titleZh: "第二章",
      titleJp: "二",
      size: 512,
      hasJp: true,
      hasGpt: false,
      hasSakura: false,
    },
    {
      sectionIndex: 2,
      chapterId: "c2",
      volumeKey: "v2",
      volumeTitle: "Vol 2",
      volumeTitleZh: "第二卷",
      titleZh: "第三章",
      titleJp: "三",
      size: 768,
      hasJp: true,
      hasGpt: false,
      hasSakura: false,
    },
    {
      sectionIndex: 3,
      chapterId: "c3",
      volumeKey: "v2",
      volumeTitle: "Vol 2",
      volumeTitleZh: "第二卷",
      titleZh: "第四章",
      titleJp: "四",
      size: 256,
      hasJp: true,
      hasGpt: false,
      hasSakura: false,
    },
  ];
  const raw = computeManifestRangeTicks(sections);
  // Foliate clamps size to >= 256: [256, 512, 768, 256] -> total 1792.
  const total = 256 + 512 + 768 + 256;
  assertEquals(raw.length, 4);
  const before = [0, 256, 256 + 512, 256 + 512 + 768];
  for (let i = 0; i < raw.length; i++) {
    assert(
      Math.abs(raw[i].fraction - before[i] / total) < 1e-12,
      `byte-weighted fraction ${i}`,
    );
  }
  assertEquals(raw.map((t) => t.kind), [
    "volume",
    "chapter",
    "volume",
    "chapter",
  ]);
  assertEquals(raw[0].volumeTitle, "第一卷");
  assertEquals(raw[0].label, "第一章");
  assertEquals(raw[2].volumeTitle, "第二卷");
  assertEquals(raw[2].label, "第三章");
  assertEquals(raw[1].sectionIndex, 1);

  assertEquals(lookupTickAtFraction(raw, -5), raw[0]);
  assertEquals(lookupTickAtFraction(raw, 0), raw[0]);
  assertEquals(lookupTickAtFraction(raw, raw[1].fraction), raw[1]);
  assertEquals(lookupTickAtFraction(raw, raw[2].fraction - 1e-4), raw[1]);
  assertEquals(lookupTickAtFraction(raw, raw[2].fraction), raw[2]);
  assertEquals(lookupTickAtFraction(raw, raw[2].fraction + 1e-4), raw[2]);
  assertEquals(lookupTickAtFraction(raw, 2), raw[3]);
  assertEquals(lookupTickAtFraction([], 0.5), null);

  const epub = computeEpubRangeTicks(
    [0, 0.4, 0.75, 1],
    new Map([[1, "第二话"]]),
  );
  assertEquals(epub.length, 3, "trailing 1.0 sentinel omitted");
  assertEquals(epub.every((t) => t.kind === "chapter"), true);
  assertEquals(epub[1].label, "第二话");
  assertEquals(epub[2].label, "第 3 节");
  assertEquals(epub[2].fraction, 0.75);

  const denseSections: ChapterManifestEntry[] = Array.from(
    { length: 1500 },
    (_, i) => ({
      sectionIndex: i,
      chapterId: `d${i}`,
      volumeKey: `vol-${Math.floor(i / 300)}`,
      volumeTitle: `Vol ${Math.floor(i / 300) + 1}`,
      volumeTitleZh: `第${Math.floor(i / 300) + 1}卷`,
      titleZh: `第${i + 1}章`,
      titleJp: null,
      size: 1000,
      hasJp: true,
      hasGpt: true,
      hasSakura: false,
    }),
  );
  const denseRaw = computeManifestRangeTicks(denseSections);
  assertEquals(denseRaw.length, 1500);
  const denseDecimated = decimateRangeTicks(denseRaw);
  const volTicks = denseDecimated.filter((t) => t.kind === "volume");
  assertEquals(volTicks.length, 5, "all volume boundaries preserved");
  assertEquals(volTicks.map((t) => t.label), [
    "第1章",
    "第301章",
    "第601章",
    "第901章",
    "第1201章",
  ]);
  const chapterTicks = denseDecimated.filter((t) => t.kind === "chapter");
  assert(
    chapterTicks.length <= 80,
    `chapter ticks decimated to <= 80 (got ${chapterTicks.length})`,
  );
  assert(chapterTicks.length >= 40, "dense book retains useful chapter ticks");
  for (const chapter of chapterTicks) {
    for (const volume of volTicks) {
      assert(
        Math.abs(chapter.fraction - volume.fraction) >= 0.008 - 1e-12,
        "chapter tick never collides with kept volume tick",
      );
    }
  }
  for (let i = 1; i < denseDecimated.length; i++) {
    assert(
      denseDecimated[i].fraction >= denseDecimated[i - 1].fraction - 1e-12,
      "ticks sorted ascending",
    );
  }

  const tieTicks = decimateRangeTicks([
    { fraction: 0.5, kind: "chapter", label: "ch" },
    { fraction: 0.5, kind: "volume", label: "vol" },
  ], { volumeCollisionGap: 0 });
  assertEquals(tieTicks.map((t) => t.kind), ["chapter", "volume"]);

  const manyVolumes = Array.from({ length: 100 }, (_, i) => ({
    fraction: i / 100,
    kind: "volume" as const,
    label: `V${i}`,
  }));
  const cutVolumes = decimateRangeTicks(manyVolumes, { maxVolumeTicks: 10 });
  assert(cutVolumes.length <= 10, "volume ticks decimated when dense");
  assertEquals(cutVolumes[0].fraction, 0);
  assertEquals(cutVolumes[cutVolumes.length - 1].fraction, 0.99);
});

Deno.test("range_ticks: precision window, window filtering, and tick stepping", () => {
  const denseTicks = Array.from({ length: 120 }, (_, i) => ({
    fraction: i / 119,
    kind: "chapter" as const,
    label: `c${i}`,
  }));
  const adaptive = computePrecisionWindow(0.5, denseTicks);
  assertEquals(adaptive.zoom, 10, "adaptive zoom = 120 / 12");
  assert(Math.abs(adaptive.span - 0.1) < 1e-12, "span = 1 / zoom");
  assert(Math.abs(adaptive.start - 0.45) < 1e-12, "centered start");
  assert(Math.abs(adaptive.end - 0.55) < 1e-12, "centered end");
  assert(
    Math.abs(adaptive.end - adaptive.start - adaptive.span) < 1e-12,
    "end - start === span",
  );

  const startEdge = computePrecisionWindow(0, denseTicks, 10);
  assert(startEdge.start >= 0 && Math.abs(startEdge.start) < 1e-12, "start clamped at 0");
  assert(Math.abs(startEdge.end - 0.1) < 1e-12, "edge window spans from 0");
  const endEdge = computePrecisionWindow(1, denseTicks, 10);
  assert(endEdge.end <= 1 && Math.abs(endEdge.end - 1) < 1e-12, "end clamped at 1");
  assert(Math.abs(endEdge.start - 0.9) < 1e-12, "edge window ends at 1");

  assertEquals(computePrecisionWindow(0.5, []).zoom, 8, "empty ticks fallback zoom");
  assertEquals(
    computePrecisionWindow(0.5, denseTicks, 100).zoom,
    40,
    "zoom override clamped high",
  );
  assertEquals(
    computePrecisionWindow(0.5, denseTicks, 1.5).zoom,
    2,
    "zoom override clamped low",
  );
  assertEquals(
    computePrecisionWindow(0.5, denseTicks, 1).zoom,
    10,
    "invalid zoom override falls back to adaptive",
  );
  const small = computePrecisionWindow(0.5, denseTicks.slice(0, 12));
  assertEquals(small.zoom, 4, "adaptive zoom lower clamp");
  const huge = computePrecisionWindow(
    0.5,
    Array.from({ length: 1000 }, () => ({ fraction: 0.5, kind: "chapter" as const })),
  );
  assertEquals(huge.zoom, 25, "adaptive zoom upper clamp");

  const raw = [
    { fraction: 0, kind: "volume" as const, label: "v0" },
    { fraction: 0.25, kind: "chapter" as const, label: "c1" },
    { fraction: 0.5, kind: "chapter" as const, label: "c2" },
    { fraction: 0.75, kind: "chapter" as const, label: "c3" },
    { fraction: 1, kind: "chapter" as const, label: "c4" },
  ];
  const windowed = filterTicksInWindow(raw, { start: 0.2, end: 0.6 });
  assertEquals(windowed.length, 2, "only ticks inside window");
  assert(Math.abs(windowed[0].windowFraction - 0.125) < 1e-12, "first window fraction");
  assert(Math.abs(windowed[1].windowFraction - 0.75) < 1e-12, "second window fraction");
  assertEquals(windowed[1].label, "c2", "tick payload preserved");
  const boundary = filterTicksInWindow(raw, { start: 0.25, end: 0.75 });
  assertEquals(boundary.map((t) => t.label), ["c1", "c2", "c3"]);
  assert(Math.abs(boundary[0].windowFraction) < 1e-12, "start boundary maps to 0");
  assert(Math.abs(boundary[2].windowFraction - 1) < 1e-12, "end boundary maps to 1");

  assertEquals(stepTickIndex([], 0.5, 1), null, "empty ticks returns null");
  const atZero = stepTickIndex(raw, 0, -1);
  assertEquals(atZero?.fraction, 0, "prev clamps at first tick");
  assertEquals(stepTickIndex(raw, 0, 1)?.fraction, 0.25, "next advances one tick");
  assertEquals(stepTickIndex(raw, 0.45, 1)?.fraction, 0.5, "next from between ticks");
  assertEquals(stepTickIndex(raw, 0.45, -1)?.fraction, 0, "prev from between ticks");
  assertEquals(stepTickIndex(raw, 0.3, 1)?.fraction, 0.5, "next after tick 0.25");
  assertEquals(stepTickIndex(raw, 0.3, -1)?.fraction, 0, "prev after tick 0.25");
  assertEquals(stepTickIndex(raw, 0.5, 1)?.fraction, 0.75, "next from exact tick");
  assertEquals(stepTickIndex(raw, 0.5, -1)?.fraction, 0.25, "prev from exact tick");
  assertEquals(stepTickIndex(raw, 0.6, 1)?.fraction, 0.75, "next between ticks");
  assertEquals(stepTickIndex(raw, 1, 1)?.fraction, 1, "next clamps at last tick");
  assertEquals(stepTickIndex(raw, 2, 1)?.fraction, 1, "next clamps beyond end");
  assertEquals(stepTickIndex(raw, 0.75, 1)?.fraction, 1, "next reaches end tick");
});

// ---------------------------------------------------------------------------
// 8. Client-only local UI settings & legacy font-size migration
// ---------------------------------------------------------------------------

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  } as Storage;
}

Deno.test("prefs_sync: local UI settings, round-trip, and legacy font-size migration", () => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  const originalLocalStorage = (globalThis as { localStorage?: Storage })
    .localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    value: makeMemoryStorage(),
    configurable: true,
    writable: true,
  });

  try {
    // 1. sanitizeUiSettings defaults and accepted values.
    assertEquals(sanitizeUiSettings(null), {
      libraryView: "list",
      defaultSort: "last_read",
    });
    assertEquals(sanitizeUiSettings({ libraryView: "grid" }), {
      libraryView: "grid",
      defaultSort: "last_read",
    });
    assertEquals(
      sanitizeUiSettings({ libraryView: "unknown", defaultSort: "title" }),
      { libraryView: "list", defaultSort: "title" },
    );
    for (const sort of ["last_read", "updated", "added", "title"]) {
      assertEquals(
        sanitizeUiSettings({ libraryView: "grid", defaultSort: sort }),
        { libraryView: "grid", defaultSort: sort },
      );
    }
    assertEquals(
      sanitizeUiSettings({ libraryView: "grid", defaultSort: "bogus" }),
      { libraryView: "grid", defaultSort: "last_read" },
    );

    // 2. read/write round-trip under UI_STORAGE_KEY.
    assertEquals(UI_STORAGE_KEY, "novel:ui:v1");
    assertEquals(readLocalUiSettings(), {
      libraryView: "list",
      defaultSort: "last_read",
    });
    const firstSaved = writeLocalUiSettings({ libraryView: "grid" });
    assertEquals(firstSaved, { libraryView: "grid", defaultSort: "last_read" });
    assertEquals(
      JSON.parse(globalThis.localStorage.getItem(UI_STORAGE_KEY)!),
      { libraryView: "grid", defaultSort: "last_read" },
    );
    // Partial writes merge with the existing local value.
    const secondSaved = writeLocalUiSettings({ defaultSort: "updated" });
    assertEquals(secondSaved, {
      libraryView: "grid",
      defaultSort: "updated",
    });
    assertEquals(readLocalUiSettings(), {
      libraryView: "grid",
      defaultSort: "updated",
    });
    // Malformed stored data falls back to defaults.
    globalThis.localStorage.setItem(UI_STORAGE_KEY, "{not-json");
    assertEquals(readLocalUiSettings(), {
      libraryView: "list",
      defaultSort: "last_read",
    });

    // 3. Legacy device font size folds into readerPrefs and deletes legacy key.
    assertEquals(PREFS_STORAGE_KEY, "novel:prefs:v1");
    assertEquals(
      DEVICE_FONT_SIZE_STORAGE_KEY,
      "novel:device:fontSize:v1",
    );
    const basePrefs = structuredClone(DEFAULT_READER_PREFS);
    writeLocalPrefs(basePrefs, 1234);
    globalThis.localStorage.setItem(DEVICE_FONT_SIZE_STORAGE_KEY, "24");
    const migrated = migrateLegacyDeviceFontSize(readLocalPrefs());
    assertEquals(migrated.readerPrefs.fontSize, 24);
    assertEquals(migrated.readerPrefsUpdatedAt, 1234);
    assertEquals(
      globalThis.localStorage.getItem(DEVICE_FONT_SIZE_STORAGE_KEY),
      null,
      "legacy font size key removed",
    );
    const storedRaw = JSON.parse(
      globalThis.localStorage.getItem(PREFS_STORAGE_KEY)!,
    );
    assertEquals(storedRaw.readerPrefs.fontSize, 24, "persisted wrapped format");
    assertEquals(storedRaw.readerPrefsUpdatedAt, 1234);

    // No legacy key: snapshot is returned unchanged.
    const unchanged = migrateLegacyDeviceFontSize(readLocalPrefs());
    assertEquals(unchanged, migrated);

    // Out-of-range legacy value is ignored and key is left untouched.
    globalThis.localStorage.setItem(DEVICE_FONT_SIZE_STORAGE_KEY, "99");
    const before = readLocalPrefs();
    const after = migrateLegacyDeviceFontSize(before);
    assertEquals(after, before);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else if (originalLocalStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalLocalStorage,
        configurable: true,
        writable: true,
      });
    }
  }
});

// Keep type imports used in strict Deno type-checking of this test file.
const _langKeys: LangKey[] = ["jp", "gpt", "sakura"];
void _langKeys;
