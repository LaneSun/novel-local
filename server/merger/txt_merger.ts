// Wenku Plan-A `.txt` Volume JSONL Merger
//
// Mirrors upstream WenkuNovelVolumeRepository.kt `.txt` export chunking:
//   - JP text is split into 1,000-line chunks (0000.txt, 0001.txt, ...).
//   - In `mode=jp-zh`, each translated non-final chunk emits 2,000 lines
//     (jp[0], zh[0], ..., jp[999], zh[999]); the final chunk emits
//     2 * tailLen lines.
//   - Each untranslated chunk emits exactly one placeholder line.

import {
  computePrimaryUtf8Bytes,
  type ChapterJsonlRecord,
} from "../../shared/jsonl.ts";

export const MISSING_CHUNK_MARKER = "// 该分段翻译缺失。";

export interface MergeWenkuTxtInput {
  totalChunks: number;
  gptText?: string | null;
  sakuraText?: string | null;
  existingRecords?: ChapterJsonlRecord[] | null;
  gptTranslatedChunks?: Map<string, string | null> | null;
  sakuraTranslatedChunks?: Map<string, string | null> | null;
  volumeKey?: string | null;
  volumeTitle?: string | null;
  volumeTitleZh?: string | null;
  volumeCover?: string | null;
  nowIso?: string;
}

export interface ParsedWenkuTxtChunk {
  chunkIdx: number;
  chapterId: string;
  translated: boolean;
  jp: string[];
  zh: string[] | null;
}

const LINES_PER_CHUNK = 1000;
const INTERLEAVED_LINES_PER_CHUNK = LINES_PER_CHUNK * 2;
const TITLE_MAX_CHARS = 40;

function wenkuChunkChapterId(chunkIdx: number): string {
  return String(chunkIdx).padStart(4, "0") + ".txt";
}

function splitTxtLines(text: string): string[] {
  let normalized = (text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.charCodeAt(0) === 0xfeff) normalized = normalized.slice(1);
  if (normalized.length === 0) return [];
  return normalized.split("\n");
}

function isMissingMarkerLine(line: string): boolean {
  return line === MISSING_CHUNK_MARKER || line.trim() === MISSING_CHUNK_MARKER;
}

/**
 * Parses an upstream Wenku `mode=jp-zh` `.txt` stream into per-chunk JP/ZH
 * arrays. Chunk boundaries are fixed-width so a missing marker in one chunk
 * never desynchronizes later chunks.
 */
export function parseInterleavedWenkuTxt(
  text: string,
  totalChunks: number,
  translatedMask?: boolean[] | null,
): ParsedWenkuTxtChunk[] {
  const lines = splitTxtLines(text);
  let cursor = 0;
  const out: ParsedWenkuTxtChunk[] = [];
  const count = Math.max(0, Math.floor(totalChunks));

  for (let chunkIdx = 0; chunkIdx < count; chunkIdx++) {
    const chapterId = wenkuChunkChapterId(chunkIdx);
    const forcedMissing = translatedMask?.[chunkIdx] === false;
    const hasLine = cursor < lines.length;
    const markerLine = hasLine && isMissingMarkerLine(lines[cursor]);

    if (forcedMissing || markerLine) {
      if (hasLine) cursor += 1;
      out.push({
        chunkIdx,
        chapterId,
        translated: false,
        jp: [],
        zh: null,
      });
      continue;
    }

    const remaining = lines.length - cursor;
    if (chunkIdx === count - 1) {
      // Final chunk consumes all remaining paired lines.
      const pairCount = Math.floor(remaining / 2);
      const jp: string[] = [];
      const zh: string[] = [];
      for (let i = 0; i < pairCount; i++) {
        jp.push(lines[cursor + i * 2]);
        zh.push(lines[cursor + i * 2 + 1]);
      }
      cursor += pairCount * 2;
      if (cursor < lines.length) cursor = lines.length;
      out.push({
        chunkIdx,
        chapterId,
        translated: true,
        jp,
        zh,
      });
    } else {
      // Non-final translated chunk consumes exactly 2,000 lines.
      const take = Math.min(INTERLEAVED_LINES_PER_CHUNK, remaining);
      const pairCount = Math.floor(take / 2);
      const jp: string[] = [];
      const zh: string[] = [];
      for (let i = 0; i < pairCount; i++) {
        jp.push(lines[cursor + i * 2]);
        zh.push(lines[cursor + i * 2 + 1]);
      }
      cursor += take;
      out.push({
        chunkIdx,
        chapterId,
        translated: true,
        jp,
        zh,
      });
    }
  }

  return out;
}

function lookupTxtMap(
  map: Map<string, string | null> | null | undefined,
  chunkIdx: number,
  chapterId: string,
): { found: boolean; value: string | null } {
  if (!map) return { found: false, value: null };
  const candidates = [
    chapterId,
    String(chunkIdx),
    String(chunkIdx).padStart(4, "0"),
  ];
  for (const candidate of candidates) {
    if (map.has(candidate)) {
      return { found: true, value: map.get(candidate) ?? null };
    }
  }
  for (const [key, value] of map.entries()) {
    const base = key.replace(/\\/g, "/").split("/").pop() ?? key;
    if (base === chapterId) {
      return { found: true, value: value ?? null };
    }
  }
  return { found: false, value: null };
}

function buildTranslatedMask(
  totalChunks: number,
  map: Map<string, string | null> | null | undefined,
): boolean[] | null {
  if (!map) return null;
  const mask: boolean[] = [];
  for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
    const chapterId = wenkuChunkChapterId(chunkIdx);
    const hit = lookupTxtMap(map, chunkIdx, chapterId);
    mask.push(!(hit.found && hit.value === null));
  }
  return mask;
}

function pickHeadingIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const trimmed = String(lines[i] ?? "").trim();
    if (!trimmed) continue;
    if (Array.from(trimmed).length > TITLE_MAX_CHARS) continue;
    if (/[。．.!！?？…‥]$/u.test(trimmed)) continue;
    if (/^[「『“"'（(]/u.test(trimmed)) continue;
    if (!/[\p{L}\p{N}]/u.test(trimmed)) continue;
    return i;
  }
  return -1;
}

function fallbackChunkTitle(chunkIdx: number): string {
  return "分段 " + String(chunkIdx + 1).padStart(2, "0");
}

function deriveTitles(
  chunkIdx: number,
  paragraphs: string[],
  gptParagraphs: string[] | null,
  sakuraParagraphs: string[] | null,
  existingTitleZh: string | null,
): { titleJp: string; titleZh: string | null } {
  const fallback = fallbackChunkTitle(chunkIdx);
  const jpHeadingIdx = pickHeadingIndex(paragraphs);
  const titleJp = jpHeadingIdx >= 0 ? paragraphs[jpHeadingIdx].trim() : fallback;

  const zhLines =
    sakuraParagraphs && sakuraParagraphs.length > 0
      ? sakuraParagraphs
      : gptParagraphs && gptParagraphs.length > 0
      ? gptParagraphs
      : null;

  let titleZh: string | null = null;
  if (zhLines) {
    if (jpHeadingIdx >= 0 && jpHeadingIdx < zhLines.length) {
      const translatedHeading = String(zhLines[jpHeadingIdx] ?? "").trim();
      if (translatedHeading) titleZh = translatedHeading;
    }
    if (titleZh === null) {
      const zhHeadingIdx = pickHeadingIndex(zhLines);
      if (zhHeadingIdx >= 0) titleZh = zhLines[zhHeadingIdx].trim();
    }
  }
  if (titleZh === null && existingTitleZh) {
    titleZh = existingTitleZh;
  }
  return { titleJp, titleZh };
}

/**
 * Losslessly merges existing JSONL records with newly downloaded GPT and/or
 * Sakura Wenku `.txt` exports, aligned by chunk seq.
 */
export function mergeWenkuPlanATxt(input: MergeWenkuTxtInput): ChapterJsonlRecord[] {
  const totalChunks = Math.max(0, Math.floor(input.totalChunks ?? 0));

  const existingBySeq = new Map<number, ChapterJsonlRecord>();
  for (const rec of input.existingRecords ?? []) {
    if (rec && typeof rec.seq === "number") existingBySeq.set(rec.seq, rec);
  }

  const gptMask = buildTranslatedMask(totalChunks, input.gptTranslatedChunks ?? null);
  const sakuraMask = buildTranslatedMask(
    totalChunks,
    input.sakuraTranslatedChunks ?? null,
  );

  const gptParsed =
    input.gptText != null
      ? parseInterleavedWenkuTxt(input.gptText, totalChunks, gptMask)
      : null;
  const sakuraParsed =
    input.sakuraText != null
      ? parseInterleavedWenkuTxt(input.sakuraText, totalChunks, sakuraMask)
      : null;

  const gptByChunk = new Map<number, ParsedWenkuTxtChunk>();
  if (gptParsed) {
    for (const chunk of gptParsed) gptByChunk.set(chunk.chunkIdx, chunk);
  }
  const sakuraByChunk = new Map<number, ParsedWenkuTxtChunk>();
  if (sakuraParsed) {
    for (const chunk of sakuraParsed) sakuraByChunk.set(chunk.chunkIdx, chunk);
  }

  const updatedAt = input.nowIso ?? new Date().toISOString();
  const records: ChapterJsonlRecord[] = [];

  for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
    const chapterId = wenkuChunkChapterId(chunkIdx);
    const existing = existingBySeq.get(chunkIdx) ?? null;
    const gptEntry = gptByChunk.get(chunkIdx) ?? null;
    const sakuraEntry = sakuraByChunk.get(chunkIdx) ?? null;

    let paragraphs: string[] = Array.isArray(existing?.paragraphs)
      ? [...existing.paragraphs]
      : [];
    let gptParagraphs: string[] | null = Array.isArray(existing?.gptParagraphs)
      ? [...existing!.gptParagraphs!]
      : null;
    let sakuraParagraphs: string[] | null = Array.isArray(existing?.sakuraParagraphs)
      ? [...existing!.sakuraParagraphs!]
      : null;

    let newJpGpt: string[] | null = null;
    if (gptEntry && gptEntry.translated) {
      newJpGpt = [...gptEntry.jp];
      gptParagraphs = [...(gptEntry.zh ?? [])];
    }

    let newJpSakura: string[] | null = null;
    if (sakuraEntry && sakuraEntry.translated) {
      newJpSakura = [...sakuraEntry.jp];
      sakuraParagraphs = [...(sakuraEntry.zh ?? [])];
    }

    if (newJpGpt && newJpSakura && newJpGpt.length !== newJpSakura.length) {
      throw new Error(
        `Chunk ${chapterId} JP paragraph mismatch between GPT (${newJpGpt.length}) and Sakura (${newJpSakura.length})`,
      );
    }

    const newJp = newJpGpt ?? newJpSakura;
    if (newJp !== null) {
      paragraphs = [...newJp];
    }

    // Guarantee strict 1:1 alignment between JP and all stored translations.
    if (gptParagraphs !== null && gptParagraphs.length !== paragraphs.length) {
      throw new Error(
        `Chunk ${chapterId} GPT alignment error: jp=${paragraphs.length}, gpt=${gptParagraphs.length}`,
      );
    }
    if (sakuraParagraphs !== null && sakuraParagraphs.length !== paragraphs.length) {
      throw new Error(
        `Chunk ${chapterId} Sakura alignment error: jp=${paragraphs.length}, sakura=${sakuraParagraphs.length}`,
      );
    }

    const gptHit = lookupTxtMap(
      input.gptTranslatedChunks ?? null,
      chunkIdx,
      chapterId,
    );
    const sakuraHit = lookupTxtMap(
      input.sakuraTranslatedChunks ?? null,
      chunkIdx,
      chapterId,
    );

    let gptGlossaryUuid: string | null = existing?.gptGlossaryUuid ?? null;
    if (gptHit.found && gptHit.value !== null) gptGlossaryUuid = gptHit.value;
    if (gptParagraphs === null) gptGlossaryUuid = null;

    let sakuraGlossaryUuid: string | null = existing?.sakuraGlossaryUuid ?? null;
    if (sakuraHit.found && sakuraHit.value !== null) {
      sakuraGlossaryUuid = sakuraHit.value;
    }
    if (sakuraParagraphs === null) sakuraGlossaryUuid = null;

    const chunkTranslated =
      gptParagraphs !== null ||
      sakuraParagraphs !== null ||
      existing?.chunkTranslated === true;

    const existingTitleZh =
      typeof existing?.titleZh === "string" ? existing.titleZh : null;
    const { titleJp, titleZh } = deriveTitles(
      chunkIdx,
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
      existingTitleZh,
    );

    const primaryUtf8Bytes = computePrimaryUtf8Bytes({
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
    });

    const record: ChapterJsonlRecord = {
      v: 1,
      seq: chunkIdx,
      chapterId,
      titleJp,
      titleZh,
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
      gptGlossaryUuid,
      sakuraGlossaryUuid,
      chunkTranslated,
      primaryUtf8Bytes,
      updatedAt,
    };
    if (existing && existing.createAt !== undefined) {
      record.createAt = existing.createAt;
    }
    const volumeKey = input.volumeKey !== undefined
      ? (input.volumeKey ?? null)
      : existing?.volumeKey;
    if (volumeKey !== undefined) {
      record.volumeKey = volumeKey;
    }
    const volumeTitle = input.volumeTitle !== undefined
      ? (input.volumeTitle ?? null)
      : existing?.volumeTitle;
    if (volumeTitle !== undefined) {
      record.volumeTitle = volumeTitle;
    }
    const volumeTitleZh = input.volumeTitleZh !== undefined
      ? (input.volumeTitleZh ?? null)
      : existing?.volumeTitleZh;
    if (volumeTitleZh !== undefined) {
      record.volumeTitleZh = volumeTitleZh;
    }
    const volumeCover = input.volumeCover !== undefined
      ? (input.volumeCover ?? null)
      : existing?.volumeCover;
    if (volumeCover !== undefined) {
      record.volumeCover = volumeCover;
    }
    if (existing && existing.lang !== undefined) {
      record.lang = existing.lang;
    }
    records.push(record);
  }

  return records;
}
