// Tests for Local TXT and EPUB import parsers.

import { strToU8, zipSync } from "fflate";
import type { TxtSplitConfig } from "../shared/models.ts";
import { computePrimaryUtf8Bytes } from "../shared/jsonl.ts";
import {
  computeTxtFingerprint,
  decodeTxtWithEncoding,
  detectTextLanguage,
  detectTxtEncoding,
  parseFilenameMetadata,
  splitTxtChapters,
  SUPPORTED_TXT_ENCODINGS,
  txtChaptersToJsonlRecords,
} from "../server/import/txt_parser.ts";
import {
  EPUB_MAX_COMPRESSION_RATIO,
  EPUB_MAX_ENTRIES,
  EPUB_MAX_UNCOMPRESSED_BYTES,
  EpubValidationError,
  extractEpubSectionTexts,
  validateAndParseEpub,
} from "../server/import/epub_parser.ts";

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(
      `${message ?? "assertEquals failed"}\n  expected: ${e}\n  actual:   ${a}`,
    );
  }
}

function assertMatch(actual: string, re: RegExp, message?: string): void {
  if (!re.test(actual)) {
    throw new Error(
      `${message ?? "assertMatch failed"}: ${JSON.stringify(actual)} does not match ${re}`,
    );
  }
}

function assertThrows(
  fn: () => unknown,
  check?: (err: unknown) => void,
  message = "expected function to throw",
): void {
  try {
    fn();
  } catch (err) {
    if (check) check(err);
    return;
  }
  throw new Error(message);
}

function makeConfig(
  preset: TxtSplitConfig["preset"],
  override: Partial<TxtSplitConfig> = {},
): TxtSplitConfig {
  return {
    preset,
    customRegex: override.customRegex ?? null,
    fallbackChars: override.fallbackChars ?? 12_000,
  };
}

const SHIFT_JIS_TEXT =
  "第一章 始まり\n吾輩は猫である。名前はまだ無い。\nこれは日本語の小説のテキストです。";
const SHIFT_JIS_BYTES = new Uint8Array([
  145,
  230,
  136,
  234,
  143,
  205,
  32,
  142,
  110,
  130,
  220,
  130,
  232,
  10,
  140,
  225,
  148,
  121,
  130,
  205,
  148,
  76,
  130,
  197,
  130,
  160,
  130,
  233,
  129,
  66,
  150,
  188,
  145,
  79,
  130,
  205,
  130,
  220,
  130,
  190,
  150,
  179,
  130,
  162,
  129,
  66,
  10,
  130,
  177,
  130,
  234,
  130,
  205,
  147,
  250,
  150,
  123,
  140,
  234,
  130,
  204,
  143,
  172,
  144,
  224,
  130,
  204,
  131,
  101,
  131,
  76,
  131,
  88,
  131,
  103,
  130,
  197,
  130,
  183,
  129,
  66,
]);

const GBK_TEXT =
  "第一章 开始\n这是一个中文小说的测试文本。我们在这里讲述一个关于冒险的故事。\n";
const GBK_BYTES = new Uint8Array([
  181,
  218,
  210,
  187,
  213,
  194,
  32,
  191,
  170,
  202,
  188,
  10,
  213,
  226,
  202,
  199,
  210,
  187,
  184,
  246,
  214,
  208,
  206,
  196,
  208,
  161,
  203,
  181,
  181,
  196,
  178,
  226,
  202,
  212,
  206,
  196,
  177,
  190,
  161,
  163,
  206,
  210,
  195,
  199,
  212,
  218,
  213,
  226,
  192,
  239,
  189,
  178,
  202,
  246,
  210,
  187,
  184,
  246,
  185,
  216,
  211,
  218,
  195,
  176,
  207,
  213,
  181,
  196,
  185,
  202,
  202,
  194,
  161,
  163,
  10,
]);

function utf16leWithBom(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out[2 + i * 2] = code & 0xff;
    out[3 + i * 2] = (code >> 8) & 0xff;
  }
  return out;
}

Deno.test("TXT: SUPPORTED_TXT_ENCODINGS contains required set", () => {
  assertEquals(Array.from(SUPPORTED_TXT_ENCODINGS), [
    "utf-8",
    "gb18030",
    "big5",
    "shift_jis",
    "euc-jp",
    "utf-16le",
    "utf-16be",
  ]);
});

Deno.test("TXT: detects UTF-8 and strips BOM on decode", () => {
  const text = "第一章 开始\n这是 UTF-8 的测试文本。\n";
  const bytes = new TextEncoder().encode(text);
  const result = detectTxtEncoding(bytes);
  assertEquals(result.detectedEncoding, "utf-8");
  assertEquals(result.decoded, text);
  assertEquals(result.candidates[0], "utf-8");

  const bomBytes = new Uint8Array(3 + bytes.length);
  bomBytes.set([0xef, 0xbb, 0xbf]);
  bomBytes.set(bytes, 3);
  const bomResult = detectTxtEncoding(bomBytes);
  assertEquals(bomResult.detectedEncoding, "utf-8");
  assertEquals(bomResult.decoded, text);
  assert(!bomResult.decoded.startsWith("\uFEFF"));

  assertEquals(
    decodeTxtWithEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]), "utf-8"),
    "A",
  );
});

Deno.test("TXT: detects UTF-16LE with BOM", () => {
  const text = "第一章 开始\n这是 UTF-16LE 的小说文本。\n";
  const bytes = utf16leWithBom(text);
  const result = detectTxtEncoding(bytes);
  assertEquals(result.detectedEncoding, "utf-16le");
  assertEquals(result.decoded, text);
  assert(!result.decoded.startsWith("\uFEFF"));
  assertEquals(decodeTxtWithEncoding(bytes, "utf-16le"), text);
});

Deno.test("TXT: detects synthetic Shift-JIS Japanese bytes", () => {
  const result = detectTxtEncoding(SHIFT_JIS_BYTES);
  assertEquals(result.detectedEncoding, "shift_jis");
  assertEquals(result.decoded, SHIFT_JIS_TEXT);
  assertEquals(result.candidates[0], "shift_jis");
  assertEquals(detectTextLanguage(result.decoded), "ja");
});

Deno.test("TXT: detects synthetic GBK/GB18030 Chinese bytes", () => {
  const result = detectTxtEncoding(GBK_BYTES);
  assertEquals(result.detectedEncoding, "gb18030");
  assertEquals(result.decoded, GBK_TEXT);
  assertEquals(result.candidates[0], "gb18030");
  assertEquals(detectTextLanguage(result.decoded), "zh");
});

Deno.test("TXT: detectTextLanguage classifies ja/zh/en/other", () => {
  assertEquals(
    detectTextLanguage("むかしむかし、あるところにおじいさんがいました。"),
    "ja",
  );
  assertEquals(detectTextLanguage("这是一个中文句子，用来测试语言检测。"), "zh");
  assertEquals(
    detectTextLanguage("This is a fairly long English sentence for detection."),
    "en",
  );
  assertEquals(detectTextLanguage("1234567890 !!! ???"), "other");
  assertEquals(detectTextLanguage("   \n\t "), "other");
});

Deno.test("TXT: parseFilenameMetadata handles common filename patterns", () => {
  assertEquals(parseFilenameMetadata("[村上春树] 挪威的森林.txt"), {
    title: "挪威的森林",
    authors: ["村上春树"],
  });
  assertEquals(parseFilenameMetadata("【夏目漱石】吾輩は猫である.epub"), {
    title: "吾輩は猫である",
    authors: ["夏目漱石"],
  });
  assertEquals(parseFilenameMetadata("Dune (Frank Herbert).epub"), {
    title: "Dune",
    authors: ["Frank Herbert"],
  });
  assertEquals(parseFilenameMetadata("《三体》作者：刘慈欣.txt"), {
    title: "三体",
    authors: ["刘慈欣"],
  });
  assertEquals(parseFilenameMetadata("The Hobbit - J.R.R. Tolkien.txt"), {
    title: "The Hobbit",
    authors: ["J.R.R. Tolkien"],
  });
  assertEquals(parseFilenameMetadata("plain_novel_name.txt"), {
    title: "plain_novel_name",
    authors: [],
  });
});

Deno.test("TXT: zh-standard splitting, preamble, volume grouping, quote guard, paragraph normalization", () => {
  const preamble =
    "这是一段写在正文之前的引言内容，用来测试前言章节是否正确生成，并且这里的非空白文字总数需要超过五十个字符，确保前言章节会出现。";
  assert(preamble.replace(/\s+/gu, "").length >= 50);
  const raw = [
    preamble,
    "第一卷 风起云涌",
    "第一章 初见",
    "「第一章 并不是标题，而是对话」",
    "　　这是第一章的正文。   ",
    "***",
    "第二段\u001E内容",
    "第二章 再会",
    "  第二章的正文",
  ].join("\r\n");

  const chapters = splitTxtChapters(raw, makeConfig("zh-standard"));
  assertEquals(chapters.map((c) => c.title), [
    "序 / 前言",
    "第一章 初见",
    "第二章 再会",
  ]);
  assertEquals(chapters[0].volumeTitle, null);
  assertEquals(chapters[1].volumeTitle, "第一卷 风起云涌");
  assertEquals(chapters[2].volumeTitle, "第一卷 风起云涌");
  assertEquals(chapters[1].paragraphs, [
    "「第一章 并不是标题，而是对话」",
    "这是第一章的正文。",
    "***",
    "第二段 内容",
  ]);
  assertEquals(chapters[2].paragraphs, ["第二章的正文"]);
});

Deno.test("TXT: jp-standard and en-standard splitting", () => {
  const jpRaw = [
    "プロローグ",
    "昔々あるところに、おじいさんがいました。",
    "第一章 はじまり",
    "吾輩は猫である。",
    "「第一章 これは台詞です」",
    "幕間 休憩",
    "少し休みます。",
  ].join("\n");
  const jpChapters = splitTxtChapters(jpRaw, makeConfig("jp-standard"));
  assertEquals(jpChapters.map((c) => c.title), [
    "プロローグ",
    "第一章 はじまり",
    "幕間 休憩",
  ]);
  assertEquals(jpChapters[1].paragraphs, [
    "吾輩は猫である。",
    "「第一章 これは台詞です」",
  ]);

  const enRaw = [
    "Prologue",
    "Once upon a time there was a lonely road.",
    "Chapter 1: The Beginning",
    "It was a dark and stormy night.",
    "Chapter II - The End",
    "The finish.",
  ].join("\n");
  const enChapters = splitTxtChapters(enRaw, makeConfig("en-standard"));
  assertEquals(enChapters.map((c) => c.title), [
    "Prologue",
    "Chapter 1: The Beginning",
    "Chapter II - The End",
  ]);
});

Deno.test("TXT: auto preset handles numeric headings only when >=3 monotonic", () => {
  const numericRaw = [
    "1. 开始",
    "第一段内容。",
    "2. 继续",
    "第二段内容。",
    "3. 结束",
    "第三段内容。",
  ].join("\n");
  const numericChapters = splitTxtChapters(numericRaw, makeConfig("auto"));
  assertEquals(numericChapters.map((c) => c.title), [
    "1. 开始",
    "2. 继续",
    "3. 结束",
  ]);

  const nonMonotonic = [
    "1. 开始",
    "第一段。",
    "3. 跳号",
    "第二段。",
    "2. 倒退",
    "第三段。",
  ].join("\n");
  const chunks = splitTxtChapters(nonMonotonic, makeConfig("auto"));
  assertEquals(chunks.length, 1);
  assertMatch(chunks[0].title, /^第 \d+ 节$/);
  assert(chunks[0].paragraphs.includes("1. 开始"));
});

Deno.test("TXT: custom regex valid and invalid handling", () => {
  const raw = "## 第一节\n内容一\n## 第二节\n内容二";
  const chapters = splitTxtChapters(
    raw,
    makeConfig("custom", { customRegex: "^##\\s+.+$" }),
  );
  assertEquals(chapters.map((c) => c.title), ["## 第一节", "## 第二节"]);
  assertEquals(chapters[0].paragraphs, ["内容一"]);

  assertThrows(
    () => splitTxtChapters(raw, makeConfig("custom", { customRegex: "[" })),
    (err) => {
      assert(err instanceof Error);
      assertMatch(err.message, /正则/);
    },
  );
  assertThrows(
    () => splitTxtChapters(raw, makeConfig("custom", { customRegex: null })),
    (err) => {
      assert(err instanceof Error);
      assertMatch(err.message, /正则/);
    },
  );
});

Deno.test("TXT: chunk-only splits directly into paragraph-aligned chunks", () => {
  const raw = "第一段内容\n第二段内容\n第三段内容";
  const singleChunk = splitTxtChapters(raw, makeConfig("chunk-only"));
  assertEquals(singleChunk.length, 1);
  assertEquals(singleChunk[0].title, "第 1 节");
  assertEquals(singleChunk[0].paragraphs, ["第一段内容", "第二段内容", "第三段内容"]);

  const smallChunks = splitTxtChapters(
    raw,
    makeConfig("chunk-only", { fallbackChars: 6 }),
  );
  assert(smallChunks.length >= 2);
  assertEquals(smallChunks[0].title, "第 1 节");
  assertEquals(smallChunks[1].title, "第 2 节");
  assertEquals(
    smallChunks.flatMap((c) => c.paragraphs),
    ["第一段内容", "第二段内容", "第三段内容"],
  );
});

Deno.test("TXT: blank input returns no chapters, plain text falls back to chunks", () => {
  assertEquals(splitTxtChapters("   \n\t\n  ", makeConfig("auto")), []);
  const plain = splitTxtChapters(
    "这是一段没有任何章节标题的纯文本内容。\n第二段纯文本。",
    makeConfig("zh-standard"),
  );
  assertEquals(plain.length, 1);
  assertEquals(plain[0].title, "第 1 节");
  assertEquals(plain[0].paragraphs, [
    "这是一段没有任何章节标题的纯文本内容。",
    "第二段纯文本。",
  ]);
});

Deno.test("TXT: anti-stall chunking splits >45k chapter on paragraph boundaries", () => {
  const volumeTitle = "第一卷 长卷";
  const chapterTitle = "第一章 很长";
  const paragraphs: string[] = [];
  for (let i = 0; i < 420; i++) {
    paragraphs.push(
      `这是第${i}段内容，` + "用于测试超长章节的自动分段功能。".repeat(8),
    );
  }
  const raw = [
    volumeTitle,
    chapterTitle,
    ...paragraphs,
  ].join("\n");
  assert(paragraphs.join("\n").length > 45_000);

  const chapters = splitTxtChapters(
    raw,
    makeConfig("zh-standard", { fallbackChars: 12_000 }),
  );
  assert(chapters.length > 1, "expected anti-stall subdivision");
  assertEquals(
    chapters.flatMap((c) => c.paragraphs),
    paragraphs,
    "chunking must preserve all paragraphs in order",
  );
  chapters.forEach((chapter, idx) => {
    assertEquals(chapter.volumeTitle, volumeTitle);
    assertEquals(chapter.title, `${chapterTitle} (${idx + 1}/${chapters.length})`);
    assert(chapter.paragraphs.length > 0);
    assert(chapter.paragraphs.join("\n").length <= 12_000);
  });
});

Deno.test("TXT: JSONL records and fingerprint", async () => {
  const chapters = [
    {
      title: "第一章",
      volumeTitle: "第一卷",
      paragraphs: ["你好", "世界"],
    },
    { title: "第二章", volumeTitle: null, paragraphs: ["第二段内容"] },
  ];
  const now = "2026-01-02T03:04:05.000Z";
  const records = txtChaptersToJsonlRecords(chapters, "zh", now);
  assertEquals(records.length, 2);
  assertEquals(records[0].v, 1);
  assertEquals(records[0].seq, 0);
  assertEquals(records[0].chapterId, "ch-0001");
  assertEquals(records[1].seq, 1);
  assertEquals(records[1].chapterId, "ch-0002");
  assertEquals(records[0].volumeTitle, "第一卷");
  assertEquals(records[0].titleJp, "第一章");
  assertEquals(records[0].paragraphs, ["你好", "世界"]);
  assertEquals(records[0].gptParagraphs, null);
  assertEquals(records[0].sakuraParagraphs, null);
  assertEquals(records[0].lang, "zh");
  assertEquals(records[0].updatedAt, now);
  assertEquals(
    records[0].primaryUtf8Bytes,
    computePrimaryUtf8Bytes({
      paragraphs: chapters[0].paragraphs,
      gptParagraphs: null,
      sakuraParagraphs: null,
    }),
  );
  assert(records[0].primaryUtf8Bytes >= 256);

  const config = makeConfig("auto");
  const fp1 = await computeTxtFingerprint("abc123", "utf-8", config);
  const fp2 = await computeTxtFingerprint("abc123", "utf-8", config);
  const fp3 = await computeTxtFingerprint("abc123", "gb18030", config);
  const fp4 = await computeTxtFingerprint(
    "abc123",
    "utf-8",
    makeConfig("zh-standard"),
  );
  assertEquals(fp1, fp2);
  assertMatch(fp1, /^[0-9a-f]{64}$/);
  assert(fp1 !== fp3);
  assert(fp1 !== fp4);
});

// ---------------------------------------------------------------------------
// EPUB fixtures
// ---------------------------------------------------------------------------

const PNG_COVER_BYTES = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x01,
  0x02,
  0x03,
]);

function makeZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const zippable: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(files)) {
    zippable[name] = typeof data === "string" ? strToU8(data) : data;
  }
  return zipSync(zippable);
}

function baseEpubFiles(): Record<string, string | Uint8Array> {
  return {
    "mimetype": "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    "OEBPS/content.opf": `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>星のテスト</dc:title>
    <dc:creator>テスト著者</dc:creator>
    <dc:creator>第二著者</dc:creator>
    <dc:language>ja</dc:language>
    <dc:publisher>テスト出版</dc:publisher>
    <dc:description>&lt;p&gt;テストの説明です。&lt;/p&gt;</dc:description>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
    "OEBPS/toc.ncx": `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="bookid"/></head>
  <docTitle><text>星のテスト</text></docTitle>
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>第一章 魔法</text></navLabel>
      <content src="Text/ch1.xhtml"/>
    </navPoint>
    <navPoint id="np2" playOrder="2">
      <navLabel><text>第二章 普通</text></navLabel>
      <content src="Text/ch2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`,
    "OEBPS/images/cover.png": PNG_COVER_BYTES,
    "OEBPS/Text/ch1.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第一章</title><style>.vertical { writing-mode: vertical-rl; }</style></head>
<body>
  <div class="nl-pair" data-p="1">
    <span class="nl-line" data-lang="jp">二番目の<ruby>魔法<rt>まほう</rt></ruby>です。</span>
    <span class="nl-line" data-lang="gpt">第二个魔法。</span>
    <span class="nl-line" data-lang="sakura">桜の魔法。</span>
  </div>
  <div class="nl-pair" data-p="0">
    <span class="nl-line" data-lang="jp"><ruby>魔法<rt>まほう</rt></ruby>を使う。<br/>次の行\u001E区切り</span>
    <span class="nl-line" data-lang="gpt">使用魔法。\n下一行 分隔</span>
    <span class="nl-line" data-lang="sakura">魔法を使う。</span>
  </div>
  <script>var evil = "まほう";</script>
</body>
</html>`,
    "OEBPS/Text/ch2.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><style>p { color: red; }</style></head>
<body>
  <h1>第二章 <ruby>漢字<rt>かんじ</rt></ruby></h1>
  <p>これは<ruby>魔法<rt>まほう</rt></ruby>のテストです。</p>
  <p>　<ruby>漢字<rt>かんじ</rt></ruby>と<ruby>魔法<rt>まほう</rt></ruby>。</p>
  <script>secretFunction();</script>
  <p>---</p>
</body>
</html>`,
  };
}

Deno.test("EPUB: constants match security limits", () => {
  assertEquals(EPUB_MAX_UNCOMPRESSED_BYTES, 500 * 1024 * 1024);
  assertEquals(EPUB_MAX_ENTRIES, 10_000);
  assertEquals(EPUB_MAX_COMPRESSION_RATIO, 100);
});

Deno.test("EPUB: validates metadata, cover, NCX TOC, vertical CSS, and Plan-A extraction", () => {
  const epub = makeZip(baseEpubFiles());
  const info = validateAndParseEpub(epub);
  assertEquals(info.title, "星のテスト");
  assertEquals(info.authors, ["テスト著者", "第二著者"]);
  assertEquals(info.language, "ja");
  assertEquals(info.publisher, "テスト出版");
  assertEquals(info.description, "テストの説明です。");
  assertEquals(info.spineCount, 2);
  assertEquals(info.isVerticalRtl, true);
  assert(info.cover !== null);
  assertEquals(info.cover.ext, ".png");
  assertEquals(info.cover.mimeType, "image/png");
  assertEquals(Array.from(info.cover.bytes), Array.from(PNG_COVER_BYTES));
  assertEquals(info.toc, [
    { href: "OEBPS/Text/ch1.xhtml", title: "第一章 魔法" },
    { href: "OEBPS/Text/ch2.xhtml", title: "第二章 普通" },
  ]);
  assertEquals(info.warnings, []);

  const sections = extractEpubSectionTexts(epub);
  assertEquals(sections.length, 2);
  const ch1 = sections[0];
  assertEquals(ch1.sectionIndex, 0);
  assertEquals(ch1.href, "OEBPS/Text/ch1.xhtml");
  assertEquals(ch1.title, "第一章 魔法");
  assertEquals(ch1.isPlanA, true);
  assertEquals(ch1.plainParagraphs, []);
  assertEquals(ch1.jpParagraphs.length, 2);
  assertEquals(ch1.jpParagraphs[0], "魔法を使う。 次の行 区切り");
  assertEquals(ch1.jpParagraphs[1], "二番目の魔法です。");
  assert(ch1.jpParagraphs[0].includes("魔法"));
  assert(!ch1.jpParagraphs.join("").includes("まほう"));
  assertEquals(ch1.gptParagraphs, ["使用魔法。 下一行 分隔", "第二个魔法。"]);
  assertEquals(ch1.sakuraParagraphs, ["魔法を使う。", "桜の魔法。"]);

  const ch2 = sections[1];
  assertEquals(ch2.sectionIndex, 1);
  assertEquals(ch2.href, "OEBPS/Text/ch2.xhtml");
  assertEquals(ch2.title, "第二章 普通");
  assertEquals(ch2.isPlanA, false);
  assertEquals(ch2.jpParagraphs, []);
  assertEquals(ch2.gptParagraphs, []);
  assertEquals(ch2.sakuraParagraphs, []);
  assertEquals(ch2.plainParagraphs, [
    "第二章 漢字",
    "これは魔法のテストです。",
    "漢字と魔法。",
    "---",
  ]);
  assert(!ch2.plainParagraphs.join("").includes("かんじ"));
  assert(!ch2.plainParagraphs.join("").includes("まほう"));
  assert(!ch2.plainParagraphs.join("").includes("secretFunction"));
  assert(!ch2.plainParagraphs.join("").includes("color"));
});

Deno.test("EPUB: rejects DRM encryption and allows IDPF/Adobe font obfuscation", () => {
  const drmFiles = baseEpubFiles();
  drmFiles["META-INF/encryption.xml"] = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
  xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/Text/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;
  assertThrows(
    () => validateAndParseEpub(makeZip(drmFiles)),
    (err) => {
      assert(err instanceof EpubValidationError);
      assertEquals(err.code, "DRM_PROTECTED");
      assertEquals(err.message, "该 EPUB 包含 DRM 加密保护，无法导入");
    },
  );

  for (
    const algorithm of [
      "http://www.idpf.org/2008/embedding",
      "http://ns.adobe.com/pdf/enc#RC",
    ]
  ) {
    const allowedFiles = baseEpubFiles();
    allowedFiles["META-INF/encryption.xml"] = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
  xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="${algorithm}"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/Fonts/font.otf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;
    const info = validateAndParseEpub(makeZip(allowedFiles));
    assertEquals(info.title, "星のテスト");
  }
});

Deno.test("EPUB: rejects path traversal, invalid ZIP magic, and unsafe paths", () => {
  const traversalFiles = baseEpubFiles();
  traversalFiles["../evil.txt"] = "evil";
  assertThrows(
    () => validateAndParseEpub(makeZip(traversalFiles)),
    (err) => {
      assert(err instanceof EpubValidationError);
      assertEquals(err.code, "PATH_TRAVERSAL");
    },
  );

  const nestedTraversal = baseEpubFiles();
  nestedTraversal["OEBPS/Text/../../evil.txt"] = "evil";
  assertThrows(
    () => validateAndParseEpub(makeZip(nestedTraversal)),
    (err) => {
      assert(err instanceof EpubValidationError);
      assertEquals(err.code, "PATH_TRAVERSAL");
    },
  );

  const absolutePath = baseEpubFiles();
  absolutePath["/etc/passwd"] = "evil";
  assertThrows(
    () => validateAndParseEpub(makeZip(absolutePath)),
    (err) => {
      assert(err instanceof EpubValidationError);
      assertEquals(err.code, "PATH_TRAVERSAL");
    },
  );

  assertThrows(
    () => validateAndParseEpub(strToU8("this is not a zip file")),
    (err) => {
      assert(err instanceof EpubValidationError);
      assertEquals(err.code, "INVALID_ZIP");
    },
  );
});

Deno.test("EPUB: EPUB 3 nav TOC, cover-image property, and primary-writing-mode meta", () => {
  const coverBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]);
  const files: Record<string, string | Uint8Array> = {
    "mimetype": "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    "OEBPS/content.opf": `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>EPUB3 Book</dc:title>
    <dc:creator>Author Three</dc:creator>
    <dc:language>en-US</dc:language>
    <meta property="primary-writing-mode">vertical-rl</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="img/cover.webp" media-type="image/webp" properties="cover-image"/>
    <item id="c1" href="Text/c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c1"/></spine>
</package>`,
    "OEBPS/nav.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <nav epub:type="toc">
    <ol><li><a href="Text/c1.xhtml">EPUB3 导航章节</a></li></ol>
  </nav>
</body>
</html>`,
    "OEBPS/img/cover.webp": coverBytes,
    "OEBPS/Text/c1.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body><p>Hello from EPUB3.</p></body>
</html>`,
  };
  const epub = makeZip(files);
  const info = validateAndParseEpub(epub);
  assertEquals(info.title, "EPUB3 Book");
  assertEquals(info.authors, ["Author Three"]);
  assertEquals(info.language, "en");
  assertEquals(info.isVerticalRtl, true);
  assertEquals(info.spineCount, 1);
  assert(info.cover !== null);
  assertEquals(info.cover.ext, ".webp");
  assertEquals(info.cover.mimeType, "image/webp");
  assertEquals(Array.from(info.cover.bytes), Array.from(coverBytes));
  assertEquals(info.toc, [
    { href: "OEBPS/Text/c1.xhtml", title: "EPUB3 导航章节" },
  ]);

  const sections = extractEpubSectionTexts(epub);
  assertEquals(sections.length, 1);
  assertEquals(sections[0].title, "EPUB3 导航章节");
  assertEquals(sections[0].plainParagraphs, ["Hello from EPUB3."]);
});

Deno.test("EPUB: rtl page-progression-direction is detected", () => {
  const files = baseEpubFiles();
  files["OEBPS/content.opf"] = (files["OEBPS/content.opf"] as string)
    .replace("<spine toc=\"ncx\">", "<spine toc=\"ncx\" page-progression-direction=\"rtl\">");
  // Remove the vertical CSS so this test isolates RTL detection.
  files["OEBPS/Text/ch1.xhtml"] = (files["OEBPS/Text/ch1.xhtml"] as string)
    .replace(" writing-mode: vertical-rl;", " color: black;");
  const info = validateAndParseEpub(makeZip(files));
  assertEquals(info.isVerticalRtl, true);
});
