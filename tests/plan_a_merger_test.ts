// Plan-A Wenku EPUB + TXT merger verification tests.

import { unzipSync, zipSync } from "fflate";
import { DOMParser } from "linkedom";
import {
  EpubMergeAlignmentError,
  escapeNoveliaChapterId,
  isJvmBlank,
  mergeWenkuPlanAEpub,
  PLAN_A_CSS_PATH,
  PLAN_A_MANIFEST_PATH,
  type MergeWenkuEpubResult,
} from "../server/merger/epub_merger.ts";
import {
  MISSING_CHUNK_MARKER,
  mergeWenkuPlanATxt,
  parseInterleavedWenkuTxt,
  type ParsedWenkuTxtChunk,
} from "../server/merger/txt_merger.ts";
import type { ChapterJsonlRecord } from "../shared/jsonl.ts";
import type { NoveliaEpubMergeManifest } from "../shared/models.ts";

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Tiny assertion helpers (avoid network-dependent test deps)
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
      `Assertion failed${message ? ` (${message})` : ""}: expected to include ${JSON.stringify(needle)}`,
    );
  }
}

function assertNotIncludes(haystack: string, needle: string, message = ""): void {
  if (haystack.includes(needle)) {
    throw new Error(
      `Assertion failed${message ? ` (${message})` : ""}: did not expect ${JSON.stringify(needle)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Synthetic Novelia Wenku EPUB builders
// ---------------------------------------------------------------------------

const NOVEL_ID = "novel-test-001";
const VOLUME_ID = "volume-test-001";
const CH1_PATH = "OEBPS/Text/ch1.xhtml";
const CH2_PATH = "OEBPS/Text/ch2.xhtml";
const FRONT_PATH = "OEBPS/Text/front.xhtml";
const CH1_ID = escapeNoveliaChapterId(CH1_PATH);
const CH2_ID = escapeNoveliaChapterId(CH2_PATH);

const CH1_JP_P1 =
  `<p id="fn-1" style="opacity:0.4;">くわしい <ruby>本当<rt>ほんとう</rt></ruby>の話。<a id="ref-2"></a></p>`;
const CH1_JP_P2 = `<p style="opacity:0.4;">空の訳。</p>`;
const CH1_ILLUSTRATION = `<p><img src="../Images/01.jpg"/></p>`;

function xhtmlDoc(title: string, headExtra: string, body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ja" lang="ja">
<head><title>${title}</title>${headExtra}</head>
<body style="writing-mode: vertical-rl;">
${body}
</body>
</html>`;
}

const VERTICAL_STYLE = `<style type="text/css">html, body { writing-mode: vertical-rl; -epub-writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; } p { margin: 0; }</style>`;

function buildCh1Translated(zh1: string, zh2: string): string {
  return xhtmlDoc(
    "第一章",
    VERTICAL_STYLE,
    `${CH1_JP_P1}
<p>${zh1}</p>
${CH1_JP_P2}
${zh2 === "" ? "<p></p>" : `<p>${zh2}</p>`}
${CH1_ILLUSTRATION}`,
  );
}

function buildCh2GptUntranslated(): string {
  return xhtmlDoc(
    "第二章",
    VERTICAL_STYLE,
    `<p id="ch2-p1">第二章の日本語。</p>
<p>第二段落。</p>`,
  );
}

function buildCh2SakuraTranslated(): string {
  return xhtmlDoc(
    "第二章",
    VERTICAL_STYLE,
    `<p style="opacity:0.4;">第二章の日本語。</p>
<p>Sakura 第二章第一段译文。</p>
<p style="opacity:0.4;">第二段落。</p>
<p>Sakura 第二章第二段译文。</p>`,
  );
}

function buildFrontMatter(): string {
  return xhtmlDoc(
    "前書き",
    VERTICAL_STYLE,
    `<p>前書きのページ。</p>`,
  );
}

const CONTAINER_XML = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

const OPF_XML = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${VOLUME_ID}</dc:identifier>
    <dc:title>テスト巻</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="basecss" href="Styles/base.css" media-type="text/css"/>
    <item id="front" href="Text/front.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

const NCX_XML = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${VOLUME_ID}"/></head>
  <docTitle><text>テスト巻</text></docTitle>
  <navMap>
    <navPoint id="np-1" playOrder="1">
      <navLabel><text>第一章 はじまり</text></navLabel>
      <content src="Text/ch1.xhtml"/>
    </navPoint>
    <navPoint id="np-2" playOrder="2">
      <navLabel><text>第二章 つづき</text></navLabel>
      <content src="Text/ch2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`;

function buildSourceEpub(chapters: {
  ch1: string;
  ch2: string;
  front?: string;
}): Uint8Array {
  const files: Record<string, any> = {
    mimetype: [encoder.encode("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": encoder.encode(CONTAINER_XML),
    "OEBPS/content.opf": encoder.encode(OPF_XML),
    "OEBPS/toc.ncx": encoder.encode(NCX_XML),
    "OEBPS/Styles/base.css": encoder.encode(""),
    "OEBPS/Images/01.jpg": new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    [FRONT_PATH]: encoder.encode(chapters.front ?? buildFrontMatter()),
    [CH1_PATH]: encoder.encode(chapters.ch1),
    [CH2_PATH]: encoder.encode(chapters.ch2),
  };
  return zipSync(files, { level: 6 }) as Uint8Array;
}

const GPT_EPUB = buildSourceEpub({
  ch1: buildCh1Translated("GPT 第一段译文。", ""),
  ch2: buildCh2GptUntranslated(),
});

const SAKURA_EPUB = buildSourceEpub({
  ch1: buildCh1Translated("Sakura 第一段译文。", "Sakura 第二段译文。"),
  ch2: buildCh2SakuraTranslated(),
});

const GPT_MAP = new Map<string, string | null>([
  [CH1_ID, "gpt-glossary-ch1"],
  [CH2_ID, null],
]);

const SAKURA_MAP = new Map<string, string | null>([
  [CH1_ID, "sakura-glossary-ch1"],
  [CH2_ID, "sakura-glossary-ch2"],
]);

// ---------------------------------------------------------------------------
// ZIP / DOM inspection helpers
// ---------------------------------------------------------------------------

function firstZipEntryInfo(bytes: Uint8Array): {
  name: string;
  method: number;
  data: Uint8Array;
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const signature = view.getUint32(0, true);
  assertEquals(signature, 0x04034b50, "local file header signature");
  const method = view.getUint16(8, true);
  const compressedSize = view.getUint32(18, true);
  const nameLen = view.getUint16(26, true);
  const extraLen = view.getUint16(28, true);
  const name = new TextDecoder().decode(bytes.slice(30, 30 + nameLen));
  const dataStart = 30 + nameLen + extraLen;
  const data = bytes.slice(dataStart, dataStart + compressedSize);
  return { name, method, data };
}

function unzipText(bytes: Uint8Array, path: string): string {
  const zip = unzipSync(bytes);
  const entry = zip[path];
  assert(entry, `missing zip entry ${path}`);
  return new TextDecoder().decode(entry);
}

function parseXml(text: string): any {
  return new DOMParser().parseFromString(text, "text/xml");
}

function isInsidePair(el: any): boolean {
  let cur = el?.parentNode;
  while (cur) {
    const cls = String(cur.getAttribute?.("class") ?? "");
    if (cls.split(/\s+/).includes("nl-pair")) return true;
    cur = cur.parentNode;
  }
  return false;
}

function findByClassAndLang(root: any, cls: string, lang?: string): any[] {
  const out: any[] = [];
  for (const el of Array.from(root.querySelectorAll(`.${cls}`) ?? []) as any[]) {
    if (lang === undefined || el.getAttribute("data-lang") === lang) out.push(el);
  }
  return out;
}

function assertMimetypeEntry(epubBytes: Uint8Array): void {
  const first = firstZipEntryInfo(epubBytes);
  assertEquals(first.name, "mimetype", "first zip entry must be mimetype");
  assertEquals(first.method, 0, "mimetype must be STORED (uncompressed)");
  assertEquals(
    new TextDecoder().decode(first.data),
    "application/epub+zip",
    "mimetype payload",
  );
}

function assertChapter1Merged(
  epubBytes: Uint8Array,
  expectations: { gpt: boolean; sakura: boolean; gptFirst?: string; gptSecond?: string | null; sakuraFirst?: string; sakuraSecond?: string },
): void {
  const ch1Text = unzipText(epubBytes, CH1_PATH);
  const ch1Doc = parseXml(ch1Text);
  const pairs = findByClassAndLang(ch1Doc, "nl-pair");
  assertEquals(pairs.length, 2, "chapter1 non-blank paragraph pair count");

  const pair0 = pairs[0];
  assertEquals(pair0.getAttribute("id"), "fn-1", "pair0 id hoisted from jp p");
  assertEquals(pair0.getAttribute("data-orig-id"), "fn-1", "pair0 data-orig-id");
  assertEquals(pair0.getAttribute("data-p"), "0", "pair0 data-p");
  assertEquals(
    pair0.getAttribute("data-langs"),
    ["jp", expectations.gpt ? "gpt" : null, expectations.sakura ? "sakura" : null]
      .filter(Boolean)
      .join(" "),
    "pair0 data-langs",
  );

  // Leading anchor hoisted from nested <a id="ref-2"></a>.
  const pair0Children = Array.from(pair0.children ?? []) as any[];
  const anchors = pair0Children.filter((c) => String(c.getAttribute("class") ?? "").split(/\s+/).includes("nl-anchor"));
  assertEquals(anchors.length, 1, "pair0 anchor count");
  assertEquals(anchors[0].getAttribute("id"), "ref-2", "anchor id");
  assertEquals(pair0Children[0], anchors[0], "anchor must be leading child");

  const jp0 = findByClassAndLang(pair0, "nl-line", "jp")[0];
  assert(jp0, "pair0 jp line exists");
  assertEquals(jp0.getAttribute("xml:lang"), "ja", "jp xml:lang");
  assertEquals(jp0.getAttribute("lang"), "ja", "jp lang");
  assertEquals(jp0.getAttribute("style"), null, "opacity style stripped from translated jp");
  const ruby = jp0.querySelector("ruby");
  assert(ruby, "ruby preserved");
  assertEquals(String(ruby.textContent ?? ""), "本当ほんとう", "ruby text preserved");
  assert(jp0.querySelector("rt"), "rt preserved");
  const nestedA = jp0.querySelector("a");
  assert(nestedA, "nested anchor element preserved");
  assertEquals(nestedA.getAttribute("id"), null, "nested id removed");
  assertEquals(nestedA.getAttribute("data-orig-id"), "ref-2", "nested data-orig-id set");

  const gptLines0 = findByClassAndLang(pair0, "nl-line", "gpt");
  const sakuraLines0 = findByClassAndLang(pair0, "nl-line", "sakura");
  if (expectations.gpt) {
    assertEquals(gptLines0.length, 1, "pair0 gpt line present");
    assertEquals(String(gptLines0[0].textContent), expectations.gptFirst ?? "GPT 第一段译文。");
    assertEquals(gptLines0[0].getAttribute("xml:lang"), "zh-CN");
    assertEquals(gptLines0[0].getAttribute("lang"), "zh-CN");
  } else {
    assertEquals(gptLines0.length, 0, "pair0 gpt line omitted");
  }
  if (expectations.sakura) {
    assertEquals(sakuraLines0.length, 1, "pair0 sakura line present");
    assertEquals(
      String(sakuraLines0[0].textContent),
      expectations.sakuraFirst ?? "Sakura 第一段译文。",
    );
  } else {
    assertEquals(sakuraLines0.length, 0, "pair0 sakura line omitted");
  }

  // Pair 1: GPT translation is intentionally an empty <p></p>.
  const pair1 = pairs[1];
  assertEquals(pair1.getAttribute("data-p"), "1", "pair1 data-p");
  const jp1 = findByClassAndLang(pair1, "nl-line", "jp")[0];
  assert(jp1, "pair1 jp line exists");
  assertEquals(String(jp1.textContent), "空の訳。", "pair1 jp text");
  const gptLines1 = findByClassAndLang(pair1, "nl-line", "gpt");
  const sakuraLines1 = findByClassAndLang(pair1, "nl-line", "sakura");
  if (expectations.gpt) {
    assertEquals(gptLines1.length, 1, "pair1 gpt empty translation line preserved");
    assertEquals(String(gptLines1[0].textContent), expectations.gptSecond ?? "");
  } else {
    assertEquals(gptLines1.length, 0, "pair1 gpt line omitted");
  }
  if (expectations.sakura) {
    assertEquals(sakuraLines1.length, 1, "pair1 sakura line present");
    assertEquals(
      String(sakuraLines1[0].textContent),
      expectations.sakuraSecond ?? "Sakura 第二段译文。",
    );
  } else {
    assertEquals(sakuraLines1.length, 0, "pair1 sakura line omitted");
  }

  // Blank illustration paragraph must remain untouched outside .nl-pair.
  const allPs = Array.from(ch1Doc.querySelectorAll("p") ?? []) as any[];
  const illustrationP = allPs.find((p) => {
    const img = p.querySelector("img");
    return img && img.getAttribute("src") === "../Images/01.jpg";
  });
  assert(illustrationP, "illustration paragraph preserved");
  assert(!isInsidePair(illustrationP), "illustration paragraph outside .nl-pair");
  for (const pair of pairs) {
    assertEquals(pair.querySelectorAll("img").length, 0, "no img inside semantic pairs");
  }
}

function assertChapter2SakuraOnly(
  epubBytes: Uint8Array,
  expectedPair0Id: string | null = "ch2-p1",
): void {
  const ch2Text = unzipText(epubBytes, CH2_PATH);
  assertNotIncludes(ch2Text.toLowerCase(), "vertical-rl", "vertical writing mode stripped");
  assertNotIncludes(ch2Text.toLowerCase(), "writing-mode", "writing-mode declaration stripped");
  const ch2Doc = parseXml(ch2Text);
  const pairs = findByClassAndLang(ch2Doc, "nl-pair");
  assertEquals(pairs.length, 2, "chapter2 pair count");
  for (const pair of pairs) {
    assertEquals(pair.getAttribute("data-langs"), "jp sakura", "chapter2 jp+sakura only");
    assertEquals(findByClassAndLang(pair, "nl-line", "gpt").length, 0, "chapter2 has no gpt line");
    assertEquals(findByClassAndLang(pair, "nl-line", "sakura").length, 1, "chapter2 has sakura line");
  }
  assertEquals(
    String(findByClassAndLang(pairs[0], "nl-line", "jp")[0]?.textContent),
    "第二章の日本語。",
  );
  assertEquals(
    String(findByClassAndLang(pairs[0], "nl-line", "sakura")[0]?.textContent),
    "Sakura 第二章第一段译文。",
  );
  assertEquals(
    String(findByClassAndLang(pairs[1], "nl-line", "sakura")[0]?.textContent),
    "Sakura 第二章第二段译文。",
  );
  // JP bytesIn from the untranslated GPT stream preserves id="ch2-p1".
  assertEquals(pairs[0].getAttribute("id"), expectedPair0Id, "pair0 id expectation");
  if (expectedPair0Id && !/^nl-p-\d+$/.test(expectedPair0Id)) {
    assertEquals(pairs[0].getAttribute("data-orig-id"), expectedPair0Id);
  } else {
    assertEquals(pairs[0].getAttribute("data-orig-id"), null);
  }
}

function assertSharedEpubStructure(epubBytes: Uint8Array, expectedMergeRev: number): NoveliaEpubMergeManifest {
  assertMimetypeEntry(epubBytes);

  const css = unzipText(epubBytes, PLAN_A_CSS_PATH);
  assertNotIncludes(css.toLowerCase(), "flex", "Plan-A CSS must not use flexbox");
  assertIncludes(css, "writing-mode: horizontal-tb !important");
  assertIncludes(css, ".nl-pair");
  assertIncludes(css, "display: block;");
  assertIncludes(css, ".nl-anchor");
  assertIncludes(css, "height: 0;");
  assertIncludes(css, 'html[data-nl-hydrated="1"] .nl-line[data-slot="hidden"]');
  assertIncludes(css, 'html[data-nl-furigana="hide"] rt');
  assertIncludes(css, "html:not([data-nl-hydrated]) .nl-jp");

  for (const path of [CH1_PATH, CH2_PATH, FRONT_PATH]) {
    const doc = parseXml(unzipText(epubBytes, path));
    const links = Array.from(doc.querySelectorAll("link") ?? []) as any[];
    const cssLink = links.find((l) => l.getAttribute("rel") === "stylesheet" &&
      String(l.getAttribute("href") ?? "").endsWith("novelia-plan-a.css"));
    assert(cssLink, `stylesheet link injected in ${path}`);
    assertEquals(cssLink.getAttribute("href"), "../Styles/novelia-plan-a.css");
    assertEquals(cssLink.getAttribute("type"), "text/css");
  }

  // Front matter is not in the spine but still gets horizontal normalization.
  const frontText = unzipText(epubBytes, FRONT_PATH);
  assertNotIncludes(frontText.toLowerCase(), "vertical-rl");
  assertNotIncludes(frontText.toLowerCase(), "writing-mode");

  // OPF registers the CSS exactly once.
  const opf = parseXml(unzipText(epubBytes, "OEBPS/content.opf"));
  const items = Array.from(opf.querySelectorAll("item") ?? []) as any[];
  const cssItems = items.filter((it) =>
    String(it.getAttribute("href") ?? "").endsWith("novelia-plan-a.css")
  );
  assertEquals(cssItems.length, 1, "CSS manifest item registered exactly once");
  assertEquals(cssItems[0].getAttribute("media-type"), "text/css");
  assertEquals(cssItems[0].getAttribute("href"), "Styles/novelia-plan-a.css");

  const manifestText = unzipText(epubBytes, PLAN_A_MANIFEST_PATH);
  const manifest = JSON.parse(manifestText) as NoveliaEpubMergeManifest;
  assertEquals(manifest.schemaVersion, 1);
  assertEquals(manifest.novelId, NOVEL_ID);
  assertEquals(manifest.volumeId, VOLUME_ID);
  assertEquals(manifest.mergeRev, expectedMergeRev, "mergeRev");
  return manifest;
}

// ---------------------------------------------------------------------------
// EPUB Tests
// ---------------------------------------------------------------------------

Deno.test("Plan-A EPUB: merges GPT + Sakura with ruby, anchors, empty translation, illustration and vertical stripping", () => {
  assertEquals(isJvmBlank(" \u3000\u00A0\n"), true, "blank helper");
  assertEquals(isJvmBlank("x"), false, "non-blank helper");
  assertEquals(escapeNoveliaChapterId("/OEBPS/Text/ch1.xhtml"), ".OEBPS.Text.ch1.xhtml");
  assertEquals(escapeNoveliaChapterId("OEBPS/Text/ch1.xhtml"), "OEBPS.Text.ch1.xhtml");

  const result: MergeWenkuEpubResult = mergeWenkuPlanAEpub({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    counts: { total: 2, gpt: 1, sakura: 2 },
    gptEpubBytes: GPT_EPUB,
    sakuraEpubBytes: SAKURA_EPUB,
    gptTranslatedChapters: GPT_MAP,
    sakuraTranslatedChapters: SAKURA_MAP,
  });

  const manifest = assertSharedEpubStructure(result.epubBytes, 1);
  assertEquals(manifest.counts, { total: 2, gpt: 1, sakura: 2 }, "manifest counts");

  assertChapter1Merged(result.epubBytes, {
    gpt: true,
    sakura: true,
    gptFirst: "GPT 第一段译文。",
    gptSecond: "",
    sakuraFirst: "Sakura 第一段译文。",
    sakuraSecond: "Sakura 第二段译文。",
  });
  assertChapter2SakuraOnly(result.epubBytes);

  assertEquals(result.includedLangs, ["jp", "gpt", "sakura"], "includedLangs order");
  assertEquals(result.toc.length, 2, "TOC entry count");
  assertEquals(result.toc[0].title, "第一章 はじまり");
  assertEquals(result.toc[0].href, CH1_PATH);
  assertEquals(result.toc[1].title, "第二章 つづき");
  assertEquals(result.toc[1].href, CH2_PATH);

  const ch1 = manifest.chapters[CH1_ID];
  assert(ch1, "manifest has ch1");
  assertEquals(ch1.chapterId, CH1_ID);
  assertEquals(ch1.pairCount, 2);
  assertEquals(ch1.hasGpt, true);
  assertEquals(ch1.gptGlossaryId, "gpt-glossary-ch1");
  assertEquals(ch1.hasSakura, true);
  assertEquals(ch1.sakuraGlossaryId, "sakura-glossary-ch1");

  const ch2 = manifest.chapters[CH2_ID];
  assert(ch2, "manifest has ch2");
  assertEquals(ch2.pairCount, 2);
  assertEquals(ch2.hasGpt, false);
  assertEquals(ch2.gptGlossaryId, null);
  assertEquals(ch2.hasSakura, true);
  assertEquals(ch2.sakuraGlossaryId, "sakura-glossary-ch2");
});

Deno.test("Plan-A EPUB: partial lossless re-merge (Sakura-only -> +GPT) keeps all langs, mergeRev=2, stored mimetype first", () => {
  const first = mergeWenkuPlanAEpub({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    counts: { total: 2, gpt: 0, sakura: 2 },
    sakuraEpubBytes: SAKURA_EPUB,
    sakuraTranslatedChapters: SAKURA_MAP,
  });

  const firstManifest = assertSharedEpubStructure(first.epubBytes, 1);
  assertEquals(first.includedLangs, ["jp", "sakura"], "sakura-only includedLangs");
  assertEquals(firstManifest.chapters[CH1_ID].hasGpt, false);
  assertEquals(firstManifest.chapters[CH1_ID].hasSakura, true);
  assertEquals(firstManifest.chapters[CH2_ID].hasGpt, false);
  assertEquals(firstManifest.chapters[CH2_ID].hasSakura, true);

  // First merge must already contain JP + Sakura and no GPT.
  assertChapter1Merged(first.epubBytes, {
    gpt: false,
    sakura: true,
    sakuraFirst: "Sakura 第一段译文。",
    sakuraSecond: "Sakura 第二段译文。",
  });
  assertChapter2SakuraOnly(first.epubBytes, "nl-p-0");

  // Second merge: existing Plan-A EPUB + GPT stream. prevMergeRev intentionally
  // omitted: the merger reads the existing manifest's mergeRev (1) -> 2.
  const second = mergeWenkuPlanAEpub({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    counts: { total: 2, gpt: 1, sakura: 2 },
    existingPlanAEpubBytes: first.epubBytes,
    gptEpubBytes: GPT_EPUB,
    gptTranslatedChapters: GPT_MAP,
  });

  const secondManifest = assertSharedEpubStructure(second.epubBytes, 2);
  assertEquals(secondManifest.chapters[CH1_ID].hasGpt, true);
  assertEquals(secondManifest.chapters[CH1_ID].hasSakura, true);
  assertEquals(secondManifest.chapters[CH1_ID].gptGlossaryId, "gpt-glossary-ch1");
  // Sakura glossary id preserved losslessly from the previous Plan-A manifest.
  assertEquals(secondManifest.chapters[CH1_ID].sakuraGlossaryId, "sakura-glossary-ch1");
  assertEquals(secondManifest.chapters[CH2_ID].hasGpt, false);
  assertEquals(secondManifest.chapters[CH2_ID].hasSakura, true);
  assertEquals(secondManifest.chapters[CH2_ID].sakuraGlossaryId, "sakura-glossary-ch2");
  assertEquals(second.includedLangs, ["jp", "gpt", "sakura"]);

  // Lossless re-merge: JP (ruby/anchors), GPT, and Sakura are all intact.
  assertChapter1Merged(second.epubBytes, {
    gpt: true,
    sakura: true,
    gptFirst: "GPT 第一段译文。",
    gptSecond: "",
    sakuraFirst: "Sakura 第一段译文。",
    sakuraSecond: "Sakura 第二段译文。",
  });
  assertChapter2SakuraOnly(second.epubBytes);

  // No duplicate anchors after re-extraction/emission.
  const ch1Doc = parseXml(unzipText(second.epubBytes, CH1_PATH));
  const pair0 = findByClassAndLang(ch1Doc, "nl-pair")[0];
  const anchors = Array.from(pair0.querySelectorAll(".nl-anchor") ?? []) as any[];
  assertEquals(anchors.length, 1, "anchor not duplicated on re-merge");
  assertEquals(anchors[0].getAttribute("id"), "ref-2");
  const jp0 = findByClassAndLang(pair0, "nl-line", "jp")[0];
  assertIncludes(String(jp0.innerHTML), "<ruby>");

  // Explicit prevMergeRev also works.
  const third = mergeWenkuPlanAEpub({
    novelId: NOVEL_ID,
    volumeId: VOLUME_ID,
    counts: { total: 2, gpt: 1, sakura: 2 },
    existingPlanAEpubBytes: second.epubBytes,
    prevMergeRev: 41,
  });
  assertEquals(third.manifest.mergeRev, 42, "explicit prevMergeRev honored");
  assertSharedEpubStructure(third.epubBytes, 42);
});

Deno.test("Plan-A EPUB: cross-stream paragraph mismatch throws EpubMergeAlignmentError", () => {
  const mismatchedSakura = buildSourceEpub({
    ch1: xhtmlDoc(
      "第一章",
      VERTICAL_STYLE,
      `<p style="opacity:0.4;">ひとつだけの段落。</p>
<p>只有一个段落。</p>`,
    ),
    ch2: buildCh2SakuraTranslated(),
  });

  let caught: unknown = null;
  try {
    mergeWenkuPlanAEpub({
      novelId: NOVEL_ID,
      volumeId: VOLUME_ID,
      counts: { total: 2, gpt: 1, sakura: 2 },
      gptEpubBytes: GPT_EPUB,
      sakuraEpubBytes: mismatchedSakura,
    });
  } catch (err) {
    caught = err;
  }
  assert(caught instanceof EpubMergeAlignmentError, "throws EpubMergeAlignmentError");
});

// ---------------------------------------------------------------------------
// TXT merger tests
// ---------------------------------------------------------------------------

function makeChunk(
  prefix: string,
  jpHeading: string,
  zhHeading: string,
  count: number,
): { jp: string[]; zh: string[] } {
  const jp: string[] = [jpHeading];
  const zh: string[] = [zhHeading];
  for (let i = 1; i < count; i++) {
    const n = String(i).padStart(3, "0");
    jp.push(`${prefix}-jp-${n}`);
    zh.push(`${prefix}-zh-${n}`);
  }
  return { jp, zh };
}

function interleave(jp: string[], zh: string[]): string[] {
  assert(jp.length === zh.length, "interleave length match");
  const out: string[] = [];
  for (let i = 0; i < jp.length; i++) {
    out.push(jp[i], zh[i]);
  }
  return out;
}

Deno.test("Plan-A TXT: 3 chunks with GPT missing marker + partial lossless re-merge stays aligned", () => {
  assertEquals(MISSING_CHUNK_MARKER, "// 该分段翻译缺失。");

  const chunk0 = makeChunk("chunk0", "第一話 はじまり", "第一话 开始", 1000);
  const chunk1 = makeChunk("chunk1", "第二話 つづき", "第二话 续篇", 1000);
  const chunk2Jp = [
    "続きの文章です。",
    "二行目の文章です。",
    "三行目の文章です。",
  ];
  const chunk2GptZh = [
    "接下来的文章。",
    "第二行的文章。",
    "第三行的文章。",
  ];
  const chunk2SakuraZh = [
    "继续的文章。",
    "第二行文章。",
    "第三行文章。",
  ];

  // Distinct GPT lines for chunk1 used later in the re-merge.
  const chunk1GptZhNew = chunk1.zh.map((_, i) =>
    i === 0 ? "第二话 续篇（GPT）" : `chunk1-gpt-new-${String(i).padStart(3, "0")}`
  );

  const gptTextPartial = [
    ...interleave(chunk0.jp, chunk0.zh),
    MISSING_CHUNK_MARKER,
    ...interleave(chunk2Jp, chunk2GptZh),
  ].join("\n") + "\n";

  const sakuraTextFull = [
    ...interleave(chunk0.jp, chunk0.zh),
    ...interleave(chunk1.jp, chunk1.zh),
    ...interleave(chunk2Jp, chunk2SakuraZh),
  ].join("\n") + "\n";

  const first = mergeWenkuPlanATxt({
    totalChunks: 3,
    gptText: gptTextPartial,
    sakuraText: sakuraTextFull,
    gptTranslatedChunks: new Map<string, string | null>([
      ["0000.txt", "gpt-glossary-0"],
      ["0001.txt", null],
      ["0002.txt", "gpt-glossary-2"],
    ]),
    sakuraTranslatedChunks: new Map<string, string | null>([
      ["0000.txt", "sakura-glossary-0"],
      ["0001.txt", "sakura-glossary-1"],
      ["0002.txt", "sakura-glossary-2"],
    ]),
    nowIso: "2026-01-01T00:00:00.000Z",
  });

  assertEquals(first.length, 3, "3 chunks emitted");
  for (let i = 0; i < 3; i++) {
    assertEquals(first[i].seq, i);
    assertEquals(first[i].chapterId, String(i).padStart(4, "0") + ".txt");
    assertEquals(first[i].v, 1);
    assertEquals(first[i].updatedAt, "2026-01-01T00:00:00.000Z");
    assert(first[i].primaryUtf8Bytes >= 256, "primaryUtf8Bytes floor");
  }

  // Chunk 0
  assertEquals(first[0].paragraphs, chunk0.jp, "chunk0 JP aligned");
  assertEquals(first[0].gptParagraphs, chunk0.zh, "chunk0 GPT aligned");
  assertEquals(first[0].sakuraParagraphs, chunk0.zh, "chunk0 Sakura aligned");
  assertEquals(first[0].chunkTranslated, true);
  assertEquals(first[0].titleJp, "第一話 はじまり");
  assertEquals(first[0].titleZh, "第一话 开始");
  assertEquals(first[0].gptGlossaryUuid, "gpt-glossary-0");
  assertEquals(first[0].sakuraGlossaryUuid, "sakura-glossary-0");

  // Chunk 1: GPT missing marker, Sakura translated.
  assertEquals(first[1].paragraphs, chunk1.jp, "chunk1 JP from Sakura");
  assertEquals(first[1].gptParagraphs, null, "chunk1 GPT missing");
  assertEquals(first[1].sakuraParagraphs, chunk1.zh, "chunk1 Sakura aligned");
  assertEquals(first[1].chunkTranslated, true, "chunk translated when Sakura present");
  assertEquals(first[1].titleJp, "第二話 つづき");
  assertEquals(first[1].titleZh, "第二话 续篇");
  assertEquals(first[1].gptGlossaryUuid, null);
  assertEquals(first[1].sakuraGlossaryUuid, "sakura-glossary-1");

  // Chunk 2: must NOT be desynced by chunk 1's single marker line.
  assertEquals(first[2].paragraphs, chunk2Jp, "chunk2 JP aligned after marker");
  assertEquals(first[2].gptParagraphs, chunk2GptZh, "chunk2 GPT aligned after marker");
  assertEquals(first[2].sakuraParagraphs, chunk2SakuraZh, "chunk2 Sakura aligned");
  assertEquals(first[2].chunkTranslated, true);
  assertEquals(first[2].titleJp, "分段 03", "fallback chunk title");
  assertEquals(first[2].titleZh, null);
  assertEquals(first[2].gptGlossaryUuid, "gpt-glossary-2");
  assertEquals(first[2].sakuraGlossaryUuid, "sakura-glossary-2");

  // Partial re-merge: GPT now translates chunk 1 too; Sakura only comes from
  // existing records and must remain losslessly intact.
  const gptTextFull = [
    ...interleave(chunk0.jp, chunk0.zh),
    ...interleave(chunk1.jp, chunk1GptZhNew),
    ...interleave(chunk2Jp, chunk2GptZh),
  ].join("\n") + "\n";

  const second: ChapterJsonlRecord[] = mergeWenkuPlanATxt({
    totalChunks: 3,
    existingRecords: first,
    gptText: gptTextFull,
    gptTranslatedChunks: new Map<string, string | null>([
      ["0000.txt", "gpt-glossary-0"],
      ["0001.txt", "gpt-glossary-1-new"],
      ["0002.txt", "gpt-glossary-2"],
    ]),
    nowIso: "2026-01-02T00:00:00.000Z",
  });

  assertEquals(second.length, 3);
  // Chunk 1 now has both GPT and Sakura with exact alignment.
  assertEquals(second[1].paragraphs, chunk1.jp, "re-merge chunk1 JP intact");
  assertEquals(second[1].gptParagraphs, chunk1GptZhNew, "re-merge chunk1 GPT added");
  assertEquals(second[1].sakuraParagraphs, chunk1.zh, "re-merge chunk1 Sakura preserved");
  assertEquals(second[1].gptParagraphs![0], "第二话 续篇（GPT）");
  assertEquals(second[1].gptParagraphs![999], "chunk1-gpt-new-999");
  assertEquals(second[1].sakuraParagraphs![0], "第二话 续篇");
  assertEquals(second[1].sakuraParagraphs![999], "chunk1-zh-999");
  assertEquals(second[1].chunkTranslated, true);
  assertEquals(second[1].gptGlossaryUuid, "gpt-glossary-1-new");
  assertEquals(second[1].sakuraGlossaryUuid, "sakura-glossary-1");
  assertEquals(second[1].updatedAt, "2026-01-02T00:00:00.000Z");

  // Other chunks remain aligned and preserve both translations.
  assertEquals(second[0].paragraphs, chunk0.jp);
  assertEquals(second[0].gptParagraphs, chunk0.zh);
  assertEquals(second[0].sakuraParagraphs, chunk0.zh);
  assertEquals(second[2].paragraphs, chunk2Jp, "re-merge chunk2 JP aligned");
  assertEquals(second[2].gptParagraphs, chunk2GptZh, "re-merge chunk2 GPT aligned");
  assertEquals(second[2].sakuraParagraphs, chunk2SakuraZh, "re-merge chunk2 Sakura aligned");
  assertEquals(second[2].titleJp, "分段 03");
  assertEquals(second[0].titleJp, "第一話 はじまり");
  assertEquals(second[1].titleZh, "第二话 续篇");
});

Deno.test("Plan-A TXT: parseInterleavedWenkuTxt handles marker, final tail pairing and translatedMask", () => {
  const text = [
    MISSING_CHUNK_MARKER,
    "jp1-a",
    "zh1-a",
    "jp1-b",
    "zh1-b",
  ].join("\n");

  const parsed: ParsedWenkuTxtChunk[] = parseInterleavedWenkuTxt(text, 2);
  assertEquals(parsed.length, 2);
  assertEquals(parsed[0], {
    chunkIdx: 0,
    chapterId: "0000.txt",
    translated: false,
    jp: [],
    zh: null,
  });
  assertEquals(parsed[1], {
    chunkIdx: 1,
    chapterId: "0001.txt",
    translated: true,
    jp: ["jp1-a", "jp1-b"],
    zh: ["zh1-a", "zh1-b"],
  });

  // translatedMask false forces a chunk to consume exactly 1 line as missing.
  const masked = parseInterleavedWenkuTxt(
    ["discard me", "jpA", "zhA"].join("\n"),
    2,
    [false, true],
  );
  assertEquals(masked[0].translated, false);
  assertEquals(masked[0].jp, []);
  assertEquals(masked[1].translated, true);
  assertEquals(masked[1].jp, ["jpA"]);
  assertEquals(masked[1].zh, ["zhA"]);

  // Both sources missing marker -> chunkTranslated false, empty paragraphs.
  const empty = mergeWenkuPlanATxt({
    totalChunks: 1,
    gptText: MISSING_CHUNK_MARKER + "\n",
    sakuraText: MISSING_CHUNK_MARKER + "\n",
    nowIso: "2026-01-03T00:00:00.000Z",
  });
  assertEquals(empty.length, 1);
  assertEquals(empty[0].chunkTranslated, false);
  assertEquals(empty[0].paragraphs, []);
  assertEquals(empty[0].gptParagraphs, null);
  assertEquals(empty[0].sakuraParagraphs, null);
  assertEquals(empty[0].titleJp, "分段 01");
});
