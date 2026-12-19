// Unified JSONL (UTF-8 JSON Lines) record contract for all structured text storage:
//   - Web Novels:       web/<provider>/<safeNovelId>/chapters/pack-NNNN.jsonl
//   - Wenku volumes:    wenku/<wenkuId>/volumes/<volKey>.jsonl (both EPUB & TXT converted to canonical JSONL)
//   - Local .txt:       local/<ulid>/chapters.jsonl

import type { BookLanguage } from "./models.ts";

export const WEB_PACK_MAX_CHAPTERS = 100;
export const WEB_PACK_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB
export const WEB_SYNC_FLUSH_EVERY_CHAPTERS = 20;
export const WEB_SYNC_FLUSH_EVERY_MS = 15_000;
export const MIN_SECTION_BYTE_WEIGHT = 256;

export interface ChapterImageBlock {
  /** Paragraph index AFTER which this image appears (-1 = before paragraph 0, k = after paragraph k). */
  afterParagraph: number;
  /** Relative asset path served via `/api/books/:bookKey/assets/<assetPath>`. */
  assetPath: string;
  alt?: string | null;
  caption?: string | null;
  width?: number | null;
  height?: number | null;
}

export interface ChapterJsonlRecord {
  v: 1;
  /** Immutable 0-based sequence number. For Web novels, packNo = Math.floor(seq / 100). */
  seq: number;
  /** Novelia chapterId, Wenku EPUB/TXT chapterId, or Local id ("ch-0001"). */
  chapterId: string;
  /** Optional volume key (Wenku volumeKey or Web volume/arc key). */
  volumeKey?: string | null;
  /** Optional parent volume / arc divider title for nested TOC. */
  volumeTitle?: string | null;
  /** Optional localized (ZH) volume / arc title. */
  volumeTitleZh?: string | null;
  /** Optional relative volume cover path inside the book directory (e.g. `volumes/vol-01.cover.jpg`). */
  volumeCover?: string | null;
  titleJp?: string | null;
  titleZh?: string | null;
  /** Original plain-text paragraphs (JP for Novelia Web/Wenku; main body for Local TXT). */
  paragraphs: string[];
  /** GPT translated paragraphs (1:1 aligned with paragraphs), or null if absent. */
  gptParagraphs: string[] | null;
  /** Sakura translated paragraphs (1:1 aligned with paragraphs), or null if absent. */
  sakuraParagraphs: string[] | null;
  /**
   * Optional sanitized inline HTML for original JP paragraphs (preserving `<ruby><rt><rp>`, `<em>`, `<strong>`, `<br>`).
   * 1:1 aligned with `paragraphs`; null entries render plain `paragraphs[k]`.
   */
  jpHtmlParagraphs?: (string | null)[] | null;
  /** Optional illustrations/images anchored around paragraphs (e.g. extracted Wenku EPUB or Web illustrations). */
  images?: ChapterImageBlock[] | null;
  gptGlossaryUuid?: string | null;
  sakuraGlossaryUuid?: string | null;
  lang?: BookLanguage;
  /** For Wenku .txt chunks: false only when both GPT & Sakura emitted placeholder missing marker. */
  chunkTranslated?: boolean;
  /** Single-primary-language UTF-8 byte weight (used by foliate-js SectionProgress). */
  primaryUtf8Bytes: number;
  createAt?: number | null;
  updatedAt: string;
  contentHash?: string | null;
}

const encoder = new TextEncoder();

export function computePrimaryUtf8Bytes(rec: {
  paragraphs: string[];
  gptParagraphs?: string[] | null;
  sakuraParagraphs?: string[] | null;
}): number {
  const chosen =
    (rec.sakuraParagraphs && rec.sakuraParagraphs.length > 0 && rec.sakuraParagraphs) ||
    (rec.gptParagraphs && rec.gptParagraphs.length > 0 && rec.gptParagraphs) ||
    rec.paragraphs;
  let total = 0;
  for (let i = 0; i < chosen.length; i++) {
    total += encoder.encode(chosen[i]).byteLength + 1;
  }
  return Math.max(MIN_SECTION_BYTE_WEIGHT, total);
}

/** Format pack filename from 0-based pack index, e.g. pack-0000.jsonl */
export function packFilename(packNo: number): string {
  return `pack-${String(packNo).padStart(4, "0")}.jsonl`;
}
