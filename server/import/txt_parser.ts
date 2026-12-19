// Pure Local TXT encoding detection, filename metadata parsing, chapter splitting,
// JSONL record conversion, and fingerprint helpers.

import type { BookLanguage, TxtSplitConfig } from "@shared/models.ts";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import { computePrimaryUtf8Bytes } from "@shared/jsonl.ts";

export const SUPPORTED_TXT_ENCODINGS = [
  "utf-8",
  "gb18030",
  "big5",
  "shift_jis",
  "euc-jp",
  "utf-16le",
  "utf-16be",
] as const;

const CANDIDATE_ENCODINGS = ["gb18030", "big5", "shift_jis", "euc-jp"] as const;
const SAMPLE_BYTES = 64 * 1024;

// Frequently used CJK ideographs (simplified/traditional/Japanese). Correctly
// decoded Chinese/Japanese novel text contains these much more often than
// text produced by decoding with the wrong legacy encoding.
const COMMON_CJK_CHARS = new Set(
  Array.from(
    "的一是不了在人有我他这這中大来來上国國个個到说說们們为為子和你地出道也时時年得就那要下以生会會自着著去之过過家学學对對可她里裡裏后後小么麼心多天而能好都然没沒日于於起还還发發成事只作当當想看文无無开開手十用主行方又如前所本见見经經头頭面公同三已老从從动動两兩長长知民样樣现現分将將外但身些与與高意进進把法此实實回二理美点點月明其种種声聲全工己话話儿兒者向情部正名定女问問力机機给給等几幾很业業最间間新什打便位因重被走电電四第门門相次东東政海口使教西再平真听聽世气氣北少关關并並内內加化由却卻代军軍产產入先山五太水万萬市眼体體别別处處总總才场場师師书書比住员員九笑性通目华華报報立马馬命张張活难難神数數件安表原车車白应應路期叫死常提感金何更反合放做系计計或司利受光王果亲親界及今京务務制解各任至清物台象记記边邊共风風战戰干接它许許八特觉覺望直服毛林题題建南度统統色字请請交爱愛让讓认認算论論百吃义義科怎元社术術结結六功指思非流每青管夫连連远遠资資队隊跟带帶花快条條院变變联聯言权權往展该該领領传傳近留红紅治决決周保达達办辦运運武半候七必城父强強步完革深区區即求品士转轉量空甚众眾技轻輕程告江语語英基派满滿式李息写寫呢识識极極令黄黃德收脸臉钱錢党黨倒未持取设設始版双雙历歷越史商千片容研像找友孩站广廣改议議形委早房音火际際则則首单据據导導影失拿网網香似斯专專石若兵弟谁誰校读讀志飞飛观觀争爭究包组組造落视視济濟喜离離虽雖坐集编編宝寶谈談府拉黑且随隨格尽盡剑劍讲講布杀殺微怕母调調局根曾准团團段终終乐樂切级級克精哪官示冷域呀吾輩猫名前無語説説話章始",
  ),
);

function countCodePoints(text: string): number {
  let n = 0;
  for (const _ch of text) n++;
  return n;
}

function scoreDecodedText(
  text: string,
  fatalOk: boolean,
): { score: number; kanaCount: number } {
  let score = fatalOk ? 0 : -50;
  let kanaCount = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfffd) {
      score -= 25;
    } else if (cp >= 0x4e00 && cp <= 0x9fff) {
      score += 2;
      if (COMMON_CJK_CHARS.has(ch)) score += 2;
    } else if (cp >= 0x3040 && cp <= 0x30ff) {
      score += 8;
      kanaCount++;
    } else if (
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff01 && cp <= 0xff60)
    ) {
      score += 2;
    } else if (cp >= 0x3400 && cp <= 0x4dbf) {
      score += 1;
    } else if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) {
      score -= 10;
    } else if (cp >= 0xe000 && cp <= 0xf8ff) {
      score -= 8;
    } else if (cp >= 0xff61 && cp <= 0xff9f) {
      score -= 6;
    } else if (
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xf900 && cp <= 0xfaff)
    ) {
      score -= 4;
    }
  }
  return { score, kanaCount };
}

function decodeWithFatalFallback(
  bytes: Uint8Array,
  encoding: string,
): { text: string; fatalOk: boolean } {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return { text, fatalOk: true };
  } catch {
    const text = new TextDecoder(encoding, { fatal: false }).decode(bytes);
    return { text, fatalOk: false };
  }
}

export function decodeTxtWithEncoding(
  bytes: Uint8Array,
  encoding: string,
): string {
  const decoder = new TextDecoder(encoding);
  let text = decoder.decode(bytes);
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  return text;
}

export function detectTxtEncoding(
  bytes: Uint8Array,
): { detectedEncoding: string; candidates: string[]; decoded: string } {
  // 1. BOM checks.
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return {
      detectedEncoding: "utf-8",
      candidates: ["utf-8"],
      decoded: decodeTxtWithEncoding(bytes, "utf-8"),
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      detectedEncoding: "utf-16le",
      candidates: ["utf-16le"],
      decoded: decodeTxtWithEncoding(bytes, "utf-16le"),
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      detectedEncoding: "utf-16be",
      candidates: ["utf-16be"],
      decoded: decodeTxtWithEncoding(bytes, "utf-16be"),
    };
  }

  // 2. Full-buffer fatal UTF-8.
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      detectedEncoding: "utf-8",
      candidates: ["utf-8"],
      decoded: decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded,
    };
  } catch {
    // Not valid UTF-8; continue with legacy candidate scoring.
  }

  // 3. Score legacy East Asian encodings on the first 64 KiB.
  const sample = bytes.length > SAMPLE_BYTES
    ? bytes.subarray(0, SAMPLE_BYTES)
    : bytes;
  const scored = CANDIDATE_ENCODINGS.map((encoding, order) => {
    const { text, fatalOk } = decodeWithFatalFallback(sample, encoding);
    const { score, kanaCount } = scoreDecodedText(text, fatalOk);
    return {
      encoding,
      order,
      score,
      kanaCount,
    };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // GB18030 and EUC-JP overlap on kana byte rows; when scores tie and kana
    // are present, EUC-JP is the more accurate label.
    if (
      (a.encoding === "gb18030" && b.encoding === "euc-jp" && b.kanaCount > 0) ||
      (a.encoding === "euc-jp" && b.encoding === "gb18030" && a.kanaCount > 0)
    ) {
      return a.encoding === "euc-jp" ? -1 : 1;
    }
    return a.order - b.order;
  });

  const winner = scored[0]?.encoding ?? "utf-8";
  const candidates = scored.map((s) => s.encoding);
  const decoded = decodeTxtWithEncoding(bytes, winner);
  return { detectedEncoding: winner, candidates, decoded };
}

export function detectTextLanguage(text: string): BookLanguage {
  let sampled = 0;
  let kana = 0;
  let cjk = 0;
  let latin = 0;

  for (const ch of text) {
    if (/\s/u.test(ch)) continue;
    sampled++;
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x3040 && cp <= 0x30ff) {
      kana++;
    } else if (cp >= 0x4e00 && cp <= 0x9fff) {
      cjk++;
    } else if (
      (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)
    ) {
      latin++;
    }
    if (sampled >= 20_000) break;
  }

  if (sampled === 0) return "other";
  if (kana / sampled >= 0.08) return "ja";
  if (cjk / sampled >= 0.2) return "zh";
  if (latin / sampled >= 0.5) return "en";
  return "other";
}

function cleanFilenameText(raw: string): string {
  return raw.replace(/\s+/gu, " ").trim();
}

function splitFilenameAuthors(raw: string): string[] {
  return raw
    .split(/[,，、&/]|(?:\s+and\s+)/iu)
    .map((s) => cleanFilenameText(s))
    .filter((s) => s.length > 0);
}

export function parseFilenameMetadata(
  filename: string,
): { title: string; authors: string[] } {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  let stem = base;
  const dot = stem.lastIndexOf(".");
  if (dot > 0 && dot < stem.length - 1) {
    const ext = stem.slice(dot + 1);
    if (/^[A-Za-z0-9]{1,8}$/.test(ext)) stem = stem.slice(0, dot);
  }
  const cleanStem = cleanFilenameText(stem);

  // [Author] Title / 【Author】Title
  let m = cleanStem.match(/^[[【]([^\]】]+)[\]】]\s*(.+)$/u);
  if (m) {
    const title = cleanFilenameText(m[2]);
    const authors = splitFilenameAuthors(m[1]);
    if (title && authors.length > 0) return { title, authors };
  }

  // 《Title》作者：Author
  m = cleanStem.match(/^《(.+?)》\s*作者\s*[:：]\s*(.+)$/u);
  if (m) {
    const title = cleanFilenameText(m[1]);
    const authors = splitFilenameAuthors(m[2]);
    if (title && authors.length > 0) return { title, authors };
  }

  // Title (Author) / Title （Author）
  m = cleanStem.match(/^(.+?)\s*[（(]([^()（）]+)[)）]\s*$/u);
  if (m) {
    const title = cleanFilenameText(m[1]);
    const authors = splitFilenameAuthors(m[2]);
    if (title && authors.length > 0) return { title, authors };
  }

  // Title - Author
  m = cleanStem.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  if (m) {
    const title = cleanFilenameText(m[1]);
    const authors = splitFilenameAuthors(m[2]);
    if (title && authors.length > 0) return { title, authors };
  }

  return { title: cleanStem, authors: [] };
}

export interface ParsedTxtChapter {
  title: string;
  volumeTitle: string | null;
  paragraphs: string[];
}

const VOLUME_HEADING_RE =
  /^第[零一二三四五六七八九十百千万两〇0-9０-９]+[卷巻部辑編篇册集](?:[\s　:：\-—].*)?$/u;

const ZH_STANDARD_RE =
  /^(?:第[零一二三四五六七八九十百千万两〇0-9０-９]+[章回节節话話集幕折](?:[\s　:：\-—].*)?|(?:序[章言幕話]?|楔子|引子|前言|尾声|终章|終章|后记|後記|番外.*|外传.*)(?:[\s　:：\-—].*)?)$/u;

const JP_STANDARD_RE =
  /^(?:第[零一二三四五六七八九十百千万〇0-9０-９]+[話话章節节幕](?:[\s　:：\-—].*)?|(?:プロローグ|エピローグ|あとがき|序章|終章|幕間.*|番外.*)(?:[\s　:：\-—].*)?)$/u;

const EN_STANDARD_RE =
  /^(?:(?:Chapter|Ch\.?|Part|Episode|Ep\.?|Act)\s+(?:[0-9]+|[IVXLCDM]+)(?:[\s:.\-—].*)?|(?:Prologue|Epilogue|Afterword|Interlude)(?:[\s:.\-—].*)?)$/i;

const NUMERIC_HEADING_RE = /^0?(\d+)[\.．、\s　]+\S+/;

const OPENING_DIALOGUE_QUOTES = [
  "「",
  "『",
  "“",
  '"',
  "（",
  "(",
];

function isHeadingCandidateLine(trimmed: string): boolean {
  if (trimmed.length === 0) return false;
  const len = countCodePoints(trimmed);
  if (len < 1 || len > 60) return false;
  for (const quote of OPENING_DIALOGUE_QUOTES) {
    if (trimmed.startsWith(quote)) return false;
  }
  return true;
}

function normalizeParagraphLine(line: string): string {
  return line
    .replace(/\u001E/g, " ")
    .replace(/^[ \t\u3000]+/u, "")
    .replace(/[ \t\u3000]+$/u, "");
}

function extractParagraphs(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const normalized = normalizeParagraphLine(line);
    if (normalized.length > 0) out.push(normalized);
  }
  return out;
}

function countNonWhitespaceChars(text: string): number {
  return text.replace(/\s+/gu, "").length;
}

function chunkParagraphs(
  paragraphs: string[],
  targetChars: number,
): string[][] {
  const target = targetChars > 0 ? targetChars : 12_000;
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentLen = 0;

  for (const p of paragraphs) {
    const addLen = current.length === 0 ? p.length : 1 + p.length;
    if (current.length > 0 && currentLen + addLen > target) {
      chunks.push(current);
      current = [p];
      currentLen = p.length;
    } else {
      current.push(p);
      currentLen += addLen;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

type ChapterTester = (trimmedLine: string) => boolean;

function buildChapterTester(
  lines: string[],
  config: TxtSplitConfig,
): ChapterTester | null {
  switch (config.preset) {
    case "chunk-only":
      return null;
    case "zh-standard":
      return (t) => ZH_STANDARD_RE.test(t);
    case "jp-standard":
      return (t) => JP_STANDARD_RE.test(t);
    case "en-standard":
      return (t) => EN_STANDARD_RE.test(t);
    case "auto": {
      const numericNumbers: number[] = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!isHeadingCandidateLine(trimmed)) continue;
        if (VOLUME_HEADING_RE.test(trimmed)) continue;
        const m = NUMERIC_HEADING_RE.exec(trimmed);
        if (m) numericNumbers.push(Number(m[1]));
      }
      let useNumeric = numericNumbers.length >= 3;
      if (useNumeric) {
        for (let i = 1; i < numericNumbers.length; i++) {
          if (!(numericNumbers[i] > numericNumbers[i - 1])) {
            useNumeric = false;
            break;
          }
        }
      }
      return (t) =>
        ZH_STANDARD_RE.test(t) ||
        JP_STANDARD_RE.test(t) ||
        EN_STANDARD_RE.test(t) ||
        (useNumeric && NUMERIC_HEADING_RE.test(t));
    }
    case "custom": {
      const pattern = config.customRegex;
      if (pattern === null || pattern === undefined || pattern === "") {
        throw new Error("自定义章节正则无效：正则表达式不能为空");
      }
      let compiled: RegExp;
      try {
        compiled = new RegExp(pattern, "u");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`自定义章节正则无效：${detail}`);
      }
      return (t) => compiled.test(t);
    }
    default:
      throw new Error(`不支持的 TXT 分章预设：${String(config.preset)}`);
  }
}

interface DetectedChapter {
  title: string;
  volumeTitle: string | null;
  paragraphs: string[];
  fromHeading: boolean;
}

interface ChapterDraft {
  title: string;
  volumeTitle: string | null;
  lines: string[];
  fromHeading: boolean;
}

export function splitTxtChapters(
  rawText: string,
  config: TxtSplitConfig,
): ParsedTxtChapter[] {
  const normalizedText = rawText
    .replace(/\uFEFF/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = normalizedText.split("\n");

  const chapterTester = buildChapterTester(lines, config);
  const chapters: DetectedChapter[] = [];
  let implicitParagraphs: string[] = [];
  let detectedHeadingCount = 0;
  let lastHeadingTitle: string | null = null;

  if (chapterTester === null) {
    // chunk-only: skip heading detection entirely.
    implicitParagraphs = extractParagraphs(lines);
  } else {
    let currentVolume: string | null = null;
    let seenFirstHeading = false;
    let cur: ChapterDraft | null = null;
    let preambleLines: string[] = [];
    let orphanLines: string[] = [];

    const flushPreamble = () => {
      if (preambleLines.length === 0) return;
      const paras = extractParagraphs(preambleLines);
      preambleLines = [];
      if (paras.length === 0) return;
      if (countNonWhitespaceChars(paras.join("")) >= 50) {
        chapters.push({
          title: "序 / 前言",
          volumeTitle: null,
          paragraphs: paras,
          fromHeading: false,
        });
      }
    };

    const flushOrphan = () => {
      if (orphanLines.length === 0) return;
      const paras = extractParagraphs(orphanLines);
      orphanLines = [];
      if (paras.length === 0) return;
      chapters.push({
        title: currentVolume ?? "正文",
        volumeTitle: currentVolume,
        paragraphs: paras,
        fromHeading: false,
      });
    };

    const flushCur = () => {
      if (!cur) return;
      const draft = cur;
      cur = null;
      const paras = extractParagraphs(draft.lines);
      if (paras.length === 0) return;
      chapters.push({
        title: draft.title,
        volumeTitle: draft.volumeTitle,
        paragraphs: paras,
        fromHeading: draft.fromHeading,
      });
      if (draft.fromHeading) detectedHeadingCount++;
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const candidate = isHeadingCandidateLine(trimmed);

      if (candidate && VOLUME_HEADING_RE.test(trimmed)) {
        if (!seenFirstHeading) {
          seenFirstHeading = true;
          flushPreamble();
        }
        flushCur();
        flushOrphan();
        currentVolume = trimmed;
        lastHeadingTitle = trimmed;
        continue;
      }

      if (candidate && chapterTester(trimmed)) {
        if (!seenFirstHeading) {
          seenFirstHeading = true;
          flushPreamble();
        }
        flushCur();
        const carriedLines = orphanLines;
        orphanLines = [];
        cur = {
          title: trimmed,
          volumeTitle: currentVolume,
          lines: carriedLines,
          fromHeading: true,
        };
        lastHeadingTitle = trimmed;
        continue;
      }

      if (cur) {
        cur.lines.push(line);
      } else if (!seenFirstHeading) {
        preambleLines.push(line);
      } else {
        orphanLines.push(line);
      }
    }

    flushCur();
    flushOrphan();

    if (!seenFirstHeading) {
      implicitParagraphs = extractParagraphs(preambleLines);
      preambleLines = [];
    }
  }

  const fallbackTarget = Number.isFinite(config.fallbackChars) &&
      config.fallbackChars > 0
    ? Math.trunc(config.fallbackChars)
    : 12_000;

  const finalChapters: ParsedTxtChapter[] = [];

  if (implicitParagraphs.length > 0) {
    const chunks = chunkParagraphs(implicitParagraphs, fallbackTarget);
    chunks.forEach((paras, idx) => {
      finalChapters.push({
        title: `第 ${idx + 1} 节`,
        volumeTitle: null,
        paragraphs: paras,
      });
    });
  } else {
    const autoSubdivideAll = detectedHeadingCount <= 1;
    for (const ch of chapters) {
      const chapterChars = ch.paragraphs.join("\n").length;
      if (autoSubdivideAll || chapterChars > 45_000) {
        const chunks = chunkParagraphs(ch.paragraphs, fallbackTarget);
        if (chunks.length <= 1) {
          finalChapters.push({
            title: ch.title || "第 1 节",
            volumeTitle: ch.volumeTitle,
            paragraphs: chunks[0] ?? ch.paragraphs,
          });
        } else {
          const total = chunks.length;
          chunks.forEach((paras, idx) => {
            const title = ch.title
              ? `${ch.title} (${idx + 1}/${total})`
              : `第 ${idx + 1} 节`;
            finalChapters.push({
              title,
              volumeTitle: ch.volumeTitle,
              paragraphs: paras,
            });
          });
        }
      } else {
        finalChapters.push({
          title: ch.title,
          volumeTitle: ch.volumeTitle,
          paragraphs: ch.paragraphs,
        });
      }
    }
  }

  if (finalChapters.length === 0) {
    if (normalizedText.trim().length === 0) return [];
    finalChapters.push({
      title: lastHeadingTitle ?? "正文",
      volumeTitle: null,
      paragraphs: [],
    });
  }

  return finalChapters;
}

export function txtChaptersToJsonlRecords(
  chapters: ParsedTxtChapter[],
  lang: BookLanguage,
  nowIso: string,
): ChapterJsonlRecord[] {
  return chapters.map((chapter, seq) => {
    const record: ChapterJsonlRecord = {
      v: 1,
      seq,
      chapterId: `ch-${String(seq + 1).padStart(4, "0")}`,
      volumeTitle: chapter.volumeTitle,
      titleJp: chapter.title,
      titleZh: lang === "ja" ? null : chapter.title,
      paragraphs: chapter.paragraphs,
      gptParagraphs: null,
      sakuraParagraphs: null,
      lang,
      primaryUtf8Bytes: computePrimaryUtf8Bytes({
        paragraphs: chapter.paragraphs,
        gptParagraphs: null,
        sakuraParagraphs: null,
      }),
      updatedAt: nowIso,
    };
    return record;
  });
}

export async function computeTxtFingerprint(
  originalSha256: string,
  effectiveEncoding: string,
  config: TxtSplitConfig,
): Promise<string> {
  const fallbackChars = Number.isFinite(config.fallbackChars) &&
      config.fallbackChars > 0
    ? Math.trunc(config.fallbackChars)
    : 12_000;
  const payload = JSON.stringify({
    v: 1,
    originalSha256,
    effectiveEncoding,
    preset: config.preset,
    customRegex: config.customRegex ?? null,
    fallbackChars,
  });
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
