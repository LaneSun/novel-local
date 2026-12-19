import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import { atomicWriteBytes } from "./fs_atomic.ts";

const encoder = new TextEncoder();

export interface JsonlLineIndex {
  seq: number;
  chapterId: string;
  volumeTitle: string | null;
  titleJp: string | null;
  titleZh: string | null;
  byteOffset: number;
  byteLength: number;
  primaryUtf8Bytes: number;
  paragraphCount: number;
  hasJp: boolean;
  hasGpt: boolean;
  hasSakura: boolean;
  gptGlossaryUuid: string | null;
  sakuraGlossaryUuid: string | null;
  updatedAt: string;
  contentHash: string | null;
}

export interface JsonlIndexedRecord {
  record: ChapterJsonlRecord;
  byteOffset: number;
  byteLength: number;
}

export async function readJsonlWithOffsets(
  filePath: string,
): Promise<JsonlIndexedRecord[]> {
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(filePath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return [];
    throw err;
  }

  const decoder = new TextDecoder();
  const result: JsonlIndexedRecord[] = [];
  let lineStart = 0;

  for (let i = 0; i <= bytes.byteLength; i++) {
    const atEnd = i === bytes.byteLength;
    if (!atEnd && bytes[i] !== 0x0a) continue;

    let lineEnd = i;
    if (lineEnd > lineStart && bytes[lineEnd - 1] === 0x0d) {
      lineEnd--;
    }
    if (lineEnd > lineStart) {
      const lineBytes = bytes.subarray(lineStart, lineEnd);
      const record = JSON.parse(decoder.decode(lineBytes)) as ChapterJsonlRecord;
      result.push({
        record,
        byteOffset: lineStart,
        byteLength: lineEnd - lineStart,
      });
    }
    lineStart = i + 1;
  }

  return result;
}

export async function readJsonlSliceBytes(
  filePath: string,
  byteOffset: number,
  byteLength: number,
): Promise<Uint8Array> {
  if (byteOffset < 0 || byteLength < 0) {
    throw new RangeError("byteOffset and byteLength must be non-negative");
  }
  const file = await Deno.open(filePath, { read: true });
  try {
    await file.seek(byteOffset, Deno.SeekMode.Start);
    const out = new Uint8Array(byteLength);
    let read = 0;
    while (read < byteLength) {
      const n = await file.read(out.subarray(read));
      if (n === null || n === 0) {
        throw new Error(
          `Unexpected EOF reading ${byteLength - read} remaining bytes from ${filePath}`,
        );
      }
      read += n;
    }
    return out;
  } finally {
    file.close();
  }
}

function buildLineIndex(
  record: ChapterJsonlRecord,
  byteOffset: number,
  byteLength: number,
): JsonlLineIndex {
  return {
    seq: record.seq,
    chapterId: record.chapterId,
    volumeTitle: record.volumeTitle ?? null,
    titleJp: record.titleJp ?? null,
    titleZh: record.titleZh ?? null,
    byteOffset,
    byteLength,
    primaryUtf8Bytes: record.primaryUtf8Bytes,
    paragraphCount: record.paragraphs.length,
    hasJp: record.paragraphs.length > 0,
    hasGpt: Array.isArray(record.gptParagraphs) && record.gptParagraphs.length > 0,
    hasSakura: Array.isArray(record.sakuraParagraphs) &&
      record.sakuraParagraphs.length > 0,
    gptGlossaryUuid: record.gptGlossaryUuid ?? null,
    sakuraGlossaryUuid: record.sakuraGlossaryUuid ?? null,
    updatedAt: record.updatedAt,
    contentHash: record.contentHash ?? null,
  };
}

export async function writeJsonlAtomic(
  dataRoot: string,
  filePath: string,
  records: ChapterJsonlRecord[],
): Promise<JsonlLineIndex[]> {
  const encodedLines: Uint8Array[] = [];
  const index: JsonlLineIndex[] = [];
  let totalBytes = 0;

  for (const record of records) {
    const lineBytes = encoder.encode(JSON.stringify(record));
    index.push(buildLineIndex(record, totalBytes, lineBytes.byteLength));
    encodedLines.push(lineBytes);
    totalBytes += lineBytes.byteLength + 1; // trailing '\n'
  }

  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const lineBytes of encodedLines) {
    out.set(lineBytes, cursor);
    cursor += lineBytes.byteLength;
    out[cursor] = 0x0a;
    cursor++;
  }

  await atomicWriteBytes(dataRoot, filePath, out);
  return index;
}

export async function upsertWebPackRecords(
  dataRoot: string,
  packPath: string,
  updates: ChapterJsonlRecord[],
): Promise<JsonlLineIndex[]> {
  const existing = await readJsonlWithOffsets(packPath);
  const byChapterId = new Map<string, ChapterJsonlRecord>();
  for (const entry of existing) {
    byChapterId.set(entry.record.chapterId, entry.record);
  }
  for (const record of updates) {
    byChapterId.set(record.chapterId, record);
  }
  const merged = Array.from(byChapterId.values()).sort((a, b) => a.seq - b.seq);
  return await writeJsonlAtomic(dataRoot, packPath, merged);
}
