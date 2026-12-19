// Wenku EPUB -> canonical ChapterJsonlRecord JSONL converter tests.

import { zipSync } from "fflate";
import { DOMParser } from "linkedom";
import { escapeNoveliaChapterId } from "../server/merger/epub_merger.ts";
import {
  convertWenkuEpubToJsonl,
  sanitizeJpInlineHtml,
} from "../server/merger/wenku_epub_to_jsonl.ts";
import { mergeWenkuPlanATxt } from "../server/merger/txt_merger.ts";
import {
  computePrimaryUtf8Bytes,
  MIN_SECTION_BYTE_WEIGHT,
  type ChapterJsonlRecord,
} from "../shared/jsonl.ts";
import { safePathSegment } from "../shared/models.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Tiny assertion helpers
// ---------------------------------------------------------------------------

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEquals(actual: unknown, expected: unknown, message = ""): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: expected ${e}, got ${a}`,
    );
  }
}

function assertIncludes(haystack: string, needle: string, message = ""): void {
  if (!haystack.includes(needle)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: expected to include ${
        JSON.stringify(needle)
      }`,
    );
  }
}

function assertNotIncludes(haystack: string, needle: string, message = ""): void {
  if (haystack.includes(needle)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: did not expect ${
        JSON.stringify(needle)
      }`,
    );
  }
}

// ---------------------------------------------------------------------------
// Synthetic Wenku EPUB builder
// ---------------------------------------------------------------------------

const NOVEL_ID = "novel-wenku-001";
const VOLUME_ID = "volume-epub-001";
const VOLUME_KEY = "vol-01";
const CH1_PATH = "OEBPS/Text/ch1.xhtml";
const CH2_PATH = "OEBPS/Text/ch2.xhtml";
const FRONT_PATH = "OEBPS/Text/front.xhtml";
const CH1_ID = escapeNoveliaChapterId(CH1_PATH);
const CH2_ID = escapeNoveliaChapterId(CH2_PATH);
const FRONT_ID = escapeNoveliaChapterId(FRONT_PATH);

const COVER_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);
const ILLUS_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);
const FRONT_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 9, 8, 7, 6, 0xff, 0xd9]);
const SVG_ATTACK_BYTES = encoder.encode(
  `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">` +
    `<script>alert('svg')</script>` +
    `<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>` +
    `<image href="ok.png" onerror="alert(2)"/>` +
    `<image xlink:href="javascript:alert(7)"/>` +
    `<a href="javascript:alert(3)"><text>link</text></a>` +
    `<rect width="1" height="1"/>` +
    `</svg>`,
);

const VERTICAL_STYLE =
  `<style type="text/css">html, body { writing-mode: vertical-rl; } p { margin: 0; }</style>`;

function xhtmlDoc(title: string, body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xmlns:xlink="http://www.w3.org/1999/xlink" xml:lang="ja" lang="ja">
<head><title>${title}</title>${VERTICAL_STYLE}</head>
<body style="writing-mode: vertical-rl;">
${body}
</body>
</html>`;
}

const CH1_JP_P1 =
  `<p id="fn-1" style="opacity:0.4;" onclick="evil()">くわしい <ruby>本当<rt>ほんとう</rt></ruby>の話。<span style="color:red" class="danger" id="s1">強調</span><em class="em" style="color:blue">重要</em><script>alert(1)</script></p>`;
const CH1_JP_P2 = `<p style="opacity:0.4;">空の訳。</p>`;
const CH1_ILLUSTRATION =
  `<p><img src="../Images/01.png" alt="挿絵" onerror="alert(4)" style="position:fixed"/></p>`;
const CH1_SVG_IMAGE =
  `<div><svg xmlns="http://www.w3.org/2000/svg" onload="alert(5)"><image href="../Images/diagram.svg" onerror="alert(6)"/></svg></div>`;

function buildCh1Translated(
  zh1: string,
  zh2: string,
  opts?: { includeImages?: boolean },
): string {
  const includeImages = opts?.includeImages !== false;
  return xhtmlDoc(
    "第一章",
    `${CH1_JP_P1}
<p>${zh1}</p>
${CH1_JP_P2}
${zh2 === "" ? "<p></p>" : `<p>${zh2}</p>`}
${includeImages ? `${CH1_ILLUSTRATION}\n${CH1_SVG_IMAGE}` : ""}`,
  );
}

function buildCh2GptUntranslated(): string {
  return xhtmlDoc(
    "第二章",
    `<p id="ch2-p1">第二章の日本語。</p>
<p>第二段落。</p>`,
  );
}

function buildCh2SakuraTranslated(): string {
  return xhtmlDoc(
    "第二章",
    `<p style="opacity:0.4;">第二章の日本語。</p>
<p>Sakura 第二章第一段译文。</p>
<p style="opacity:0.4;">第二段落。</p>
<p>Sakura 第二章第二段译文。</p>`,
  );
}

const CH1_JP_PARAGRAPHS = ["くわしい 本当の話。強調重要", "空の訳。"];
const CH1_JP_HTML_0 =
  `くわしい <ruby>本当<rt>ほんとう</rt></ruby>の話。強調<em>重要</em>`;

const GPT_CH1_ZH1 = "GPT 第一段译文。<script>alert(2)</script>";
const GPT_CH1_ZH2 = "";
const SAKURA_CH1_ZH1 = "Sakura 第一段译文。";
const SAKURA_CH1_ZH2 = "Sakura 第二段译文。";

function relHref(fromPath: string, toPath: string): string {
  const fromParts = fromPath.split("/").slice(0, -1);
  const toParts = toPath.split("/");
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length - 1 &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const parts: string[] = [];
  for (let i = common; i < fromParts.length; i++) parts.push("..");
  parts.push(...toParts.slice(common));
  return parts.join("/");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface TocSpecEntry {
  path: string;
  title: string;
}

interface BuildEpubOptions {
  chapters: Record<string, string>;
  spine: string[];
  ncx?: TocSpecEntry[];
  nav?: { path: string; entries: TocSpecEntry[] };
  cover?: "property" | "meta" | "fuzzy" | null;
  images?: Record<string, Uint8Array>;
}

function buildEpub(opts: BuildEpubOptions): Uint8Array {
  const opfDir = "OEBPS/";
  const manifestItems: string[] = [];
  const idByPath = new Map<string, string>();
  let nextId = 0;

  const addItem = (
    path: string,
    mediaType: string,
    props?: string,
    explicitId?: string,
  ): string => {
    const id = explicitId ?? `item-${++nextId}`;
    const href = relHref(`${opfDir}content.opf`, path);
    manifestItems.push(
      `<item id="${id}" href="${escapeXml(href)}" media-type="${mediaType}"${
        props ? ` properties="${props}"` : ""
      }/>`,
    );
    idByPath.set(path, id);
    return id;
  };

  if (opts.ncx) {
    addItem("OEBPS/toc.ncx", "application/x-dtbncx+xml", undefined, "ncx");
  }
  if (opts.nav) {
    addItem(opts.nav.path, "application/xhtml+xml", "nav", "nav");
  }
  if (opts.cover) {
    if (opts.cover === "property") {
      addItem(
        "OEBPS/Images/cover.jpg",
        "image/jpeg",
        "cover-image",
        "cover-img",
      );
    } else if (opts.cover === "fuzzy") {
      addItem(
        "OEBPS/Images/cover.jpg",
        "image/jpeg",
        undefined,
        "my-cover-image",
      );
    } else {
      addItem("OEBPS/Images/cover.jpg", "image/jpeg", undefined, "cover-img");
    }
  }
  for (const path of Object.keys(opts.chapters)) {
    addItem(path, "application/xhtml+xml");
  }

  const spineXml = opts.spine
    .map((path) => `<itemref idref="${idByPath.get(path)}"/>`)
    .join("\n    ");
  const coverMeta = opts.cover === "meta"
    ? `<meta name="cover" content="cover-img"/>`
    : "";

  const opfXml = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${VOLUME_ID}</dc:identifier>
    <dc:title>テスト巻</dc:title>
    <dc:language>ja</dc:language>
    ${coverMeta}
  </metadata>
  <manifest>
    ${manifestItems.join("\n    ")}
  </manifest>
  <spine${opts.ncx ? ' toc="ncx"' : ""}>
    ${spineXml}
  </spine>
</package>`;

  const files: Record<string, any> = {
    mimetype: [encoder.encode("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": encoder.encode(`<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
    "OEBPS/content.opf": encoder.encode(opfXml),
  };

  if (opts.ncx) {
    const navPoints = opts.ncx.map((entry, idx) =>
      `<navPoint id="np-${idx + 1}" playOrder="${idx + 1}">` +
      `<navLabel><text>${escapeXml(entry.title)}</text></navLabel>` +
      `<content src="${escapeXml(relHref("OEBPS/toc.ncx", entry.path))}"/>` +
      `</navPoint>`
    ).join("\n    ");
    files["OEBPS/toc.ncx"] = encoder.encode(`<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${VOLUME_ID}"/></head>
  <docTitle><text>テスト巻</text></docTitle>
  <navMap>
    ${navPoints}
  </navMap>
</ncx>`);
  }

  if (opts.nav) {
    const items = opts.nav.entries.map((entry) =>
      `<li><a href="${escapeXml(relHref(opts.nav!.path, entry.path))}">${
        escapeXml(entry.title)
      }</a></li>`
    ).join("\n      ");
    files[opts.nav.path] = encoder.encode(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>目次</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <ol>
      ${items}
    </ol>
  </nav>
</body>
</html>`);
  }

  for (const [path, bytes] of Object.entries(opts.images ?? {})) {
    files[path] = bytes;
  }
  if (opts.cover) {
    files["OEBPS/Images/cover.jpg"] = COVER_BYTES;
  }
  for (const [path, xhtml] of Object.entries(opts.chapters)) {
    files[path] = encoder.encode(xhtml);
  }

  return zipSync(files, { level: 6 }) as Uint8Array;
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const CH1_IMAGES = {
  "OEBPS/Images/01.png": ILLUS_BYTES,
  "OEBPS/Images/diagram.svg": SVG_ATTACK_BYTES,
};

function buildBothChaptersEpub(opts: {
  gpt?: boolean;
  cover?: "property" | "meta" | "fuzzy" | null;
  includeImages?: boolean;
  ncx?: boolean;
  nav?: boolean;
}): Uint8Array {
  const includeImages = opts.includeImages !== false;
  const ch1 = opts.gpt
    ? buildCh1Translated(GPT_CH1_ZH1, GPT_CH1_ZH2, { includeImages })
    : buildCh1Translated(SAKURA_CH1_ZH1, SAKURA_CH1_ZH2, { includeImages });
  const ch2 = opts.gpt
    ? buildCh2GptUntranslated()
    : buildCh2SakuraTranslated();
  const tocEntries = [
    { path: CH1_PATH, title: "第一章 はじまり" },
    { path: CH2_PATH, title: "第二章 つづき" },
  ];
  const images: Record<string, Uint8Array> = includeImages
    ? { ...CH1_IMAGES }
    : {};
  return buildEpub({
    chapters: { [CH1_PATH]: ch1, [CH2_PATH]: ch2 },
    spine: [CH1_PATH, CH2_PATH],
    ncx: opts.ncx === false ? undefined : tocEntries,
    nav: opts.nav ? { path: "OEBPS/nav.xhtml", entries: tocEntries } : undefined,
    cover: opts.cover === undefined ? "property" : opts.cover,
    images,
  });
}

const GPT_EPUB = buildBothChaptersEpub({ gpt: true, cover: "property" });
const SAKURA_EPUB = buildBothChaptersEpub({ gpt: false, cover: "property" });
const GPT_NO_COVER_NO_IMAGES_EPUB = buildBothChaptersEpub({
  gpt: true,
  cover: null,
  includeImages: false,
});
const SAKURA_ONLY_EPUB = buildBothChaptersEpub({
  gpt: false,
  cover: "property",
});

const GPT_MAP = new Map<string, string | null>([
  [CH1_ID, "gpt-glossary-ch1"],
  [CH2_ID, null],
]);

const SAKURA_MAP = new Map<string, string | null>([
  [CH1_ID, "sakura-glossary-ch1"],
  [CH2_ID, "sakura-glossary-ch2"],
]);

const FIXED_NOW = "2026-02-03T04:05:06.000Z";
const FIXED_NOW_2 = "2026-02-04T04:05:06.000Z";

function assetsPrefix(): string {
  return `volumes/${safePathSegment(VOLUME_KEY)}.assets/`;
}

function decodeBytes(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

function parseXml(text: string): any {
  return new DOMParser().parseFromString(text, "text/xml");
}

// ---------------------------------------------------------------------------
// EPUB converter tests
// ---------------------------------------------------------------------------

Deno.test("Wenku EPUB -> JSONL: full GPT + Sakura conversion matches canonical contract", () => {
  const result = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    volumeTitle: "テスト巻",
    volumeTitleZh: "测试卷",
    gptEpubBytes: GPT_EPUB,
    sakuraEpubBytes: SAKURA_EPUB,
    gptTranslatedChapters: GPT_MAP,
    sakuraTranslatedChapters: SAKURA_MAP,
    nowIso: FIXED_NOW,
  });

  assertEquals(result.records.length, 2, "two chapter records");
  assertEquals(result.includedLangs, ["jp", "gpt", "sakura"], "includedLangs");
  assertEquals(result.counts, { total: 2, gpt: 1, sakura: 2 }, "counts");

  // Cover extraction + normalized path.
  assert(result.cover, "cover extracted");
  assertEquals(result.cover!.ext, "jpg", "cover ext");
  assertEquals(
    Array.from(result.cover!.bytes),
    Array.from(COVER_BYTES),
    "cover bytes",
  );

  // TOC uses `ch:<chapterId>` hrefs.
  assertEquals(result.toc, [
    { href: `ch:${CH1_ID}`, title: "第一章 はじまり" },
    { href: `ch:${CH2_ID}`, title: "第二章 つづき" },
  ], "TOC entries");

  const ch1 = result.records[0];
  assertEquals(Object.keys(ch1), [
    "v",
    "seq",
    "chapterId",
    "volumeKey",
    "volumeTitle",
    "volumeTitleZh",
    "volumeCover",
    "titleJp",
    "titleZh",
    "paragraphs",
    "gptParagraphs",
    "sakuraParagraphs",
    "jpHtmlParagraphs",
    "images",
    "gptGlossaryUuid",
    "sakuraGlossaryUuid",
    "lang",
    "primaryUtf8Bytes",
    "updatedAt",
    "contentHash",
  ], "canonical record keys");
  assertEquals(ch1.v, 1);
  assertEquals(ch1.seq, 0);
  assertEquals(ch1.chapterId, CH1_ID);
  assertEquals(ch1.volumeKey, VOLUME_KEY);
  assertEquals(ch1.volumeTitle, "テスト巻");
  assertEquals(ch1.volumeTitleZh, "测试卷");
  assertEquals(ch1.volumeCover, `volumes/${VOLUME_KEY}.cover.jpg`);
  assertEquals(ch1.titleJp, "第一章 はじまり");
  assertEquals(ch1.titleZh, null);
  assertEquals(ch1.paragraphs, CH1_JP_PARAGRAPHS);
  assertEquals(ch1.gptParagraphs, ["GPT 第一段译文。", ""]);
  assertEquals(ch1.sakuraParagraphs, [SAKURA_CH1_ZH1, SAKURA_CH1_ZH2]);
  assertEquals(ch1.jpHtmlParagraphs, [CH1_JP_HTML_0, null]);
  assertEquals(ch1.gptGlossaryUuid, "gpt-glossary-ch1");
  assertEquals(ch1.sakuraGlossaryUuid, "sakura-glossary-ch1");
  assertEquals(ch1.lang, "ja");
  assertEquals(ch1.updatedAt, FIXED_NOW);
  assertEquals(ch1.contentHash, null);
  assertEquals(
    ch1.primaryUtf8Bytes,
    computePrimaryUtf8Bytes({
      paragraphs: CH1_JP_PARAGRAPHS,
      gptParagraphs: ["GPT 第一段译文。", ""],
      sakuraParagraphs: [SAKURA_CH1_ZH1, SAKURA_CH1_ZH2],
    }),
    "primaryUtf8Bytes",
  );

  // Ruby plain text strips rt, while sanitized inline HTML preserves ruby/rt
  // and strips scripts, event handlers and all element attributes.
  assertNotIncludes(ch1.paragraphs[0], "ほんとう", "rt stripped from plain text");
  const html = ch1.jpHtmlParagraphs![0]!;
  assertIncludes(html, "<ruby>本当<rt>ほんとう</rt></ruby>", "ruby preserved");
  assertIncludes(html, "<em>重要</em>", "allowed inline tag kept");
  assertNotIncludes(html, "<script", "script tag stripped");
  assertNotIncludes(html, "alert(", "script body stripped");
  assertNotIncludes(html, "<span", "disallowed wrapper unwrapped");
  assertNotIncludes(html, "onclick", "event handler stripped");
  assertNotIncludes(html, "style=", "style attribute stripped");
  assertNotIncludes(html, "class=", "class attribute stripped");
  assertNotIncludes(html, "id=", "id attribute stripped");
  assertNotIncludes(ch1.gptParagraphs![0], "alert(", "ZH script stripped");

  // Illustrations anchored after paragraph 1, deduped into deterministic assets.
  assertEquals(ch1.images, [
    {
      afterParagraph: 1,
      assetPath: `volumes/${VOLUME_KEY}.assets/img-001.png`,
      alt: "挿絵",
    },
    {
      afterParagraph: 1,
      assetPath: `volumes/${VOLUME_KEY}.assets/img-002.svg`,
      alt: null,
    },
  ], "illustration anchors");
  assert(
    result.assets.has(`volumes/${VOLUME_KEY}.assets/img-001.png`),
    "png asset exists",
  );
  assertEquals(
    Array.from(result.assets.get(`volumes/${VOLUME_KEY}.assets/img-001.png`)!),
    Array.from(ILLUS_BYTES),
    "png bytes",
  );
  const svgText = decodeBytes(
    result.assets.get(`volumes/${VOLUME_KEY}.assets/img-002.svg`)!,
  );
  assertIncludes(svgText, "ok.png", "safe SVG image href retained");
  assertNotIncludes(svgText.toLowerCase(), "<script", "SVG script removed");
  assertNotIncludes(svgText.toLowerCase(), "onload", "SVG onload removed");
  assertNotIncludes(svgText.toLowerCase(), "onerror", "SVG onerror removed");
  assertNotIncludes(svgText.toLowerCase(), "foreignobject", "foreignObject removed");
  assertNotIncludes(svgText.toLowerCase(), "javascript:", "javascript URL removed");

  const ch2 = result.records[1];
  assertEquals(ch2.seq, 1);
  assertEquals(ch2.chapterId, CH2_ID);
  assertEquals(ch2.titleJp, "第二章 つづき");
  assertEquals(ch2.paragraphs, ["第二章の日本語。", "第二段落。"]);
  assertEquals(ch2.gptParagraphs, null);
  assertEquals(ch2.sakuraParagraphs, [
    "Sakura 第二章第一段译文。",
    "Sakura 第二章第二段译文。",
  ]);
  assertEquals(ch2.jpHtmlParagraphs, null);
  assertEquals(ch2.images, null);
  assertEquals(ch2.gptGlossaryUuid, null);
  assertEquals(ch2.sakuraGlossaryUuid, "sakura-glossary-ch2");
  assertEquals(ch2.volumeCover, `volumes/${VOLUME_KEY}.cover.jpg`);
  assertEquals(ch2.updatedAt, FIXED_NOW);

  // Direct helper coverage.
  const rubyP = parseXml(
    `<root><p><ruby>雪原<rt>せつげん</rt></ruby>の塔</p></root>`,
  ).querySelector("p");
  assertEquals(sanitizeJpInlineHtml(rubyP), {
    plain: "雪原の塔",
    html: "<ruby>雪原<rt>せつげん</rt></ruby>の塔",
  });
  const plainP = parseXml(
    `<root><p style="opacity:0.4;" onclick="x" class="c" id="i">ただの文<script>bad()</script></p></root>`,
  ).querySelector("p");
  assertEquals(sanitizeJpInlineHtml(plainP), {
    plain: "ただの文",
    html: null,
  });
});

Deno.test("Wenku EPUB -> JSONL: single-side lossless partial re-merge preserves Sakura", () => {
  const first = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    volumeTitle: "テスト巻",
    volumeTitleZh: "测试卷",
    sakuraEpubBytes: SAKURA_ONLY_EPUB,
    sakuraTranslatedChapters: SAKURA_MAP,
    nowIso: FIXED_NOW,
  });

  assertEquals(first.records.length, 2);
  assertEquals(first.includedLangs, ["jp", "sakura"]);
  assertEquals(first.counts, { total: 2, gpt: 0, sakura: 2 });
  const firstCh1 = first.records[0];
  const firstCh2 = first.records[1];
  assertEquals(firstCh1.gptParagraphs, null);
  assertEquals(firstCh1.sakuraParagraphs, [SAKURA_CH1_ZH1, SAKURA_CH1_ZH2]);
  assertEquals(firstCh1.sakuraGlossaryUuid, "sakura-glossary-ch1");
  assertEquals(firstCh2.gptParagraphs, null);
  assertEquals(firstCh2.sakuraParagraphs, [
    "Sakura 第二章第一段译文。",
    "Sakura 第二章第二段译文。",
  ]);
  assertEquals(firstCh2.sakuraGlossaryUuid, "sakura-glossary-ch2");
  assert(firstCh1.images && firstCh1.images.length === 2, "first images present");
  assert(first.assets.size >= 2, "first assets present");

  // GPT-only stream omits cover + illustrations: existing records/assets must
  // be preserved losslessly while GPT translations and glossary are added.
  const second = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    volumeTitle: "テスト巻",
    volumeTitleZh: "测试卷",
    gptEpubBytes: GPT_NO_COVER_NO_IMAGES_EPUB,
    existingRecords: first.records,
    existingAssets: first.assets,
    gptTranslatedChapters: GPT_MAP,
    nowIso: FIXED_NOW_2,
  });

  assertEquals(second.records.length, 2);
  assertEquals(second.includedLangs, ["jp", "gpt", "sakura"]);
  assertEquals(second.counts, { total: 2, gpt: 1, sakura: 2 });
  assertEquals(second.cover, null, "no new cover extracted");

  const secondCh1 = second.records[0];
  assertEquals(secondCh1.volumeCover, firstCh1.volumeCover, "existing cover path kept");
  assertEquals(secondCh1.paragraphs, CH1_JP_PARAGRAPHS);
  assertEquals(secondCh1.gptParagraphs, ["GPT 第一段译文。", ""]);
  assertEquals(
    secondCh1.sakuraParagraphs,
    firstCh1.sakuraParagraphs,
    "Sakura paragraphs preserved",
  );
  assertEquals(secondCh1.gptGlossaryUuid, "gpt-glossary-ch1");
  assertEquals(
    secondCh1.sakuraGlossaryUuid,
    "sakura-glossary-ch1",
    "Sakura glossary preserved",
  );
  assertEquals(
    secondCh1.jpHtmlParagraphs,
    firstCh1.jpHtmlParagraphs,
    "JP inline HTML preserved",
  );
  assertEquals(secondCh1.images, firstCh1.images, "existing images preserved");
  assertEquals(secondCh1.updatedAt, FIXED_NOW_2);

  const secondCh2 = second.records[1];
  assertEquals(secondCh2.gptParagraphs, null);
  assertEquals(secondCh2.sakuraParagraphs, firstCh2.sakuraParagraphs);
  assertEquals(secondCh2.sakuraGlossaryUuid, "sakura-glossary-ch2");
  assertEquals(secondCh2.gptGlossaryUuid, null);

  const pngPath = `volumes/${VOLUME_KEY}.assets/img-001.png`;
  assert(second.assets.has(pngPath), "existing illustration asset preserved");
  assertEquals(
    Array.from(second.assets.get(pngPath)!),
    Array.from(ILLUS_BYTES),
    "existing asset bytes preserved",
  );
});

Deno.test("Wenku EPUB -> JSONL: single-side partial re-merge preserves GPT", () => {
  const gptOnly = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    gptEpubBytes: GPT_EPUB,
    gptTranslatedChapters: GPT_MAP,
    nowIso: FIXED_NOW,
  });
  assertEquals(gptOnly.includedLangs, ["jp", "gpt"]);
  assertEquals(gptOnly.counts, { total: 2, gpt: 1, sakura: 0 });

  const merged = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    sakuraEpubBytes: SAKURA_EPUB,
    existingRecords: gptOnly.records,
    existingAssets: gptOnly.assets,
    sakuraTranslatedChapters: SAKURA_MAP,
    nowIso: FIXED_NOW_2,
  });
  assertEquals(merged.includedLangs, ["jp", "gpt", "sakura"]);
  assertEquals(merged.counts, { total: 2, gpt: 1, sakura: 2 });
  assertEquals(merged.records[0].gptParagraphs, ["GPT 第一段译文。", ""]);
  assertEquals(merged.records[0].gptGlossaryUuid, "gpt-glossary-ch1");
  assertEquals(merged.records[0].sakuraParagraphs, [SAKURA_CH1_ZH1, SAKURA_CH1_ZH2]);
  assertEquals(merged.records[0].sakuraGlossaryUuid, "sakura-glossary-ch1");
  assertEquals(merged.records[1].gptParagraphs, null);
  assertEquals(merged.records[1].sakuraParagraphs, [
    "Sakura 第二章第一段译文。",
    "Sakura 第二章第二段译文。",
  ]);
});

Deno.test("Wenku EPUB -> JSONL: image-only frontispiece spine chapter preserved", () => {
  const frontBody =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
    `<image xlink:href="../Images/front.jpg"/>` +
    `</svg>`;
  const frontEpub = buildEpub({
    chapters: { [FRONT_PATH]: xhtmlDoc("口絵", frontBody) },
    spine: [FRONT_PATH],
    ncx: [{ path: FRONT_PATH, title: "口絵" }],
    cover: null,
    images: { "OEBPS/Images/front.jpg": FRONT_BYTES },
  });

  const result = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    gptEpubBytes: frontEpub,
    nowIso: FIXED_NOW,
  });

  assertEquals(result.records.length, 1, "frontispiece record emitted");
  const rec = result.records[0];
  assertEquals(rec.seq, 0);
  assertEquals(rec.chapterId, FRONT_ID);
  assertEquals(rec.titleJp, "口絵");
  assertEquals(rec.paragraphs, []);
  assertEquals(rec.gptParagraphs, null);
  assertEquals(rec.sakuraParagraphs, null);
  assertEquals(rec.jpHtmlParagraphs, null);
  assertEquals(rec.images, [
    {
      afterParagraph: -1,
      assetPath: `volumes/${VOLUME_KEY}.assets/img-001.jpg`,
      alt: null,
    },
  ], "image-only images anchored before paragraph 0");
  assertEquals(rec.primaryUtf8Bytes, MIN_SECTION_BYTE_WEIGHT);
  assertEquals(rec.lang, "ja");
  assertEquals(rec.contentHash, null);
  assertEquals(result.includedLangs, ["jp"]);
  assertEquals(result.counts, { total: 1, gpt: 0, sakura: 0 });
  assertEquals(
    Array.from(result.assets.get(`volumes/${VOLUME_KEY}.assets/img-001.jpg`)!),
    Array.from(FRONT_BYTES),
    "frontispiece bytes extracted",
  );
});

Deno.test("Wenku EPUB -> JSONL: untranslated chapter produces JP-only record", () => {
  const untranslatedEpub = buildEpub({
    chapters: { [CH2_PATH]: buildCh2GptUntranslated() },
    spine: [CH2_PATH],
    ncx: [{ path: CH2_PATH, title: "第二章 つづき" }],
    cover: null,
  });

  const result = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    gptEpubBytes: untranslatedEpub,
    gptTranslatedChapters: GPT_MAP,
    nowIso: FIXED_NOW,
  });

  assertEquals(result.records.length, 1);
  const rec = result.records[0];
  assertEquals(rec.chapterId, CH2_ID);
  assertEquals(rec.titleJp, "第二章 つづき");
  assertEquals(rec.paragraphs, ["第二章の日本語。", "第二段落。"]);
  assertEquals(rec.gptParagraphs, null);
  assertEquals(rec.sakuraParagraphs, null);
  assertEquals(rec.jpHtmlParagraphs, null);
  assertEquals(rec.images, null);
  assertEquals(rec.gptGlossaryUuid, null);
  assertEquals(rec.sakuraGlossaryUuid, null);
  assertEquals(rec.titleZh, null);
  assertEquals(rec.volumeCover, null);
  assertEquals(result.includedLangs, ["jp"]);
  assertEquals(result.counts, { total: 1, gpt: 0, sakura: 0 });
});

Deno.test("Plan-A TXT: stamps volume metadata identically and preserves existing behavior", () => {
  const interleaved = [
    "第一話 はじまり",
    "第一话 开始",
    "本文です。",
    "正文。",
  ].join("\n") + "\n";

  const records = mergeWenkuPlanATxt({
    totalChunks: 1,
    gptText: interleaved,
    sakuraText: interleaved,
    volumeKey: VOLUME_KEY,
    volumeTitle: "テスト巻",
    volumeTitleZh: "测试卷",
    volumeCover: `volumes/${VOLUME_KEY}.cover.jpg`,
    nowIso: FIXED_NOW,
  });
  assertEquals(records.length, 1);
  const rec = records[0];
  assertEquals(rec.volumeKey, VOLUME_KEY);
  assertEquals(rec.volumeTitle, "テスト巻");
  assertEquals(rec.volumeTitleZh, "测试卷");
  assertEquals(rec.volumeCover, `volumes/${VOLUME_KEY}.cover.jpg`);
  assertEquals(rec.chapterId, "0000.txt");
  assertEquals(rec.titleJp, "第一話 はじまり");
  assertEquals(rec.titleZh, "第一话 开始");
  assertEquals(rec.paragraphs, ["第一話 はじまり", "本文です。"]);
  assertEquals(rec.gptParagraphs, ["第一话 开始", "正文。"]);
  assertEquals(rec.sakuraParagraphs, ["第一话 开始", "正文。"]);
  assertEquals(rec.updatedAt, FIXED_NOW);

  // Omitted fields keep the original record shape.
  const withoutFields = mergeWenkuPlanATxt({
    totalChunks: 1,
    gptText: interleaved,
    nowIso: FIXED_NOW,
  });
  assert(
    !("volumeKey" in withoutFields[0]),
    "volumeKey omitted when input field omitted",
  );
  assert(
    !("volumeTitle" in withoutFields[0]),
    "volumeTitle omitted when input field omitted",
  );
  assert(
    !("volumeTitleZh" in withoutFields[0]),
    "volumeTitleZh omitted when input field omitted",
  );
  assert(
    !("volumeCover" in withoutFields[0]),
    "volumeCover omitted when input field omitted",
  );

  // Re-merging existing records without explicit metadata keeps them losslessly.
  const carried = mergeWenkuPlanATxt({
    totalChunks: 1,
    existingRecords: records,
    nowIso: FIXED_NOW_2,
  });
  assertEquals(carried[0].volumeKey, VOLUME_KEY);
  assertEquals(carried[0].volumeTitle, "テスト巻");
  assertEquals(carried[0].volumeTitleZh, "测试卷");
  assertEquals(carried[0].volumeCover, `volumes/${VOLUME_KEY}.cover.jpg`);
  assertEquals(carried[0].paragraphs, rec.paragraphs);
  assertEquals(carried[0].gptParagraphs, rec.gptParagraphs);
  assertEquals(carried[0].sakuraParagraphs, rec.sakuraParagraphs);
});

Deno.test("Wenku EPUB -> JSONL: EPUB3 nav TOC, meta/fuzzy covers, traversal rejection", () => {
  const chapterBody =
    `<p>本文です。</p>\n<p><img src="../../../../outside.png"/></p>`;
  const epub = buildEpub({
    chapters: { [CH1_PATH]: xhtmlDoc("第一章", chapterBody) },
    spine: [CH1_PATH],
    nav: {
      path: "OEBPS/nav.xhtml",
      entries: [{ path: CH1_PATH, title: "ナビ第一章" }],
    },
    cover: "meta",
  });
  const result = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    gptEpubBytes: epub,
    nowIso: FIXED_NOW,
  });
  assertEquals(result.toc, [{ href: `ch:${CH1_ID}`, title: "ナビ第一章" }]);
  assert(result.cover, "meta cover extracted");
  assertEquals(result.cover!.ext, "jpg");
  assertEquals(Array.from(result.cover!.bytes), Array.from(COVER_BYTES));
  assertEquals(result.records[0].titleJp, "ナビ第一章");
  assertEquals(result.records[0].images, null, "zip traversal image rejected");

  const fuzzyEpub = buildEpub({
    chapters: { [CH1_PATH]: xhtmlDoc("第一章", "<p>本文です。</p>") },
    spine: [CH1_PATH],
    ncx: [{ path: CH1_PATH, title: "第一章" }],
    cover: "fuzzy",
  });
  const fuzzyResult = convertWenkuEpubToJsonl({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    volumeKey: VOLUME_KEY,
    gptEpubBytes: fuzzyEpub,
    nowIso: FIXED_NOW,
  });
  assert(fuzzyResult.cover, "fuzzy cover fallback extracted");
  assertEquals(fuzzyResult.cover!.ext, "jpg");
});
