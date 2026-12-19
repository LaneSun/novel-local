// Canonical domain models shared between Deno server and SolidJS web client.
// Zero Deno or DOM dependencies — pure TypeScript only.

export type BookKind = "web" | "wenku" | "local";
export type SyncLane = "web" | "wenku";
export type SyncLaneFilter = "all" | SyncLane;
export type LocalBookFormat = "epub" | "txt";
export type WenkuVolumeFormat = "epub" | "jsonl";
export type LangKey = "sakura" | "gpt" | "jp";
export type BookLanguage = "zh" | "ja" | "en" | "other";

export const RECORD_SEPARATOR = "\u001E";

/**
 * Canonical bookKey formats:
 *   - Web:   `web:<providerId>:<novelId>` (e.g. `web:syosetu:n9669bk`)
 *   - Wenku: `wenku:<wenkuId>`            (e.g. `wenku:65f1a2b3c4d5e6f7a8b9c0d1`)
 *   - Local: `local:<ulid>`               (e.g. `local:01JQ9A2B3C4D5E6F7G8H9J0K1M`)
 */
export type ParsedBookKey =
  | { kind: "web"; providerId: string; novelId: string }
  | { kind: "wenku"; wenkuId: string }
  | { kind: "local"; localId: string };

export function makeWebBookKey(providerId: string, novelId: string): string {
  return `web:${providerId}:${novelId}`;
}

export function makeWenkuBookKey(wenkuId: string): string {
  return `wenku:${wenkuId}`;
}

export function makeLocalBookKey(localId: string): string {
  return `local:${localId}`;
}

export function parseBookKey(bookKey: string): ParsedBookKey | null {
  if (bookKey.startsWith("web:")) {
    const firstSep = bookKey.indexOf(":", 4);
    if (firstSep <= 4 || firstSep === bookKey.length - 1) return null;
    return {
      kind: "web",
      providerId: bookKey.slice(4, firstSep),
      novelId: bookKey.slice(firstSep + 1),
    };
  }
  if (bookKey.startsWith("wenku:")) {
    const wenkuId = bookKey.slice(6);
    return wenkuId ? { kind: "wenku", wenkuId } : null;
  }
  if (bookKey.startsWith("local:")) {
    const localId = bookKey.slice(6);
    return localId ? { kind: "local", localId } : null;
  }
  return null;
}

/**
 * Deterministic, idempotent, pure ASCII `[a-z0-9._-]` filesystem-safe segment.
 * Never emits `%` so filenames never conflict with URL percent-decoding or
 * double-encode when `safePathSegment()` is invoked more than once.
 */
export function safePathSegment(raw: string): string {
  if (/^[a-z0-9._-]+$/.test(raw) && raw.length <= 120 && raw !== "." && raw !== "..") {
    return raw;
  }
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64)
    .replace(/[-.]+$/g, "");
  let h1 = 2166136261;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 16777619);
    h2 ^= code + Math.imul(i + 1, 0x85ebca6b);
    h2 = Math.imul(h2, 0xc2b2ae35);
  }
  const suffix = `h${(h1 >>> 0).toString(16).padStart(8, "0")}${
    (h2 >>> 0).toString(16).padStart(8, "0")
  }`;
  return slug.length > 0 ? `${slug}_${suffix}` : suffix;
}

export function safeBookKeyFilename(bookKey: string): string {
  const parsed = parseBookKey(bookKey);
  if (!parsed) return safePathSegment(bookKey);
  switch (parsed.kind) {
    case "web":
      return `web__${safePathSegment(parsed.providerId)}__${safePathSegment(parsed.novelId)}`;
    case "wenku":
      return `wenku__${safePathSegment(parsed.wenkuId)}`;
    case "local":
      return `local__${safePathSegment(parsed.localId)}`;
  }
}

// ---------------------------------------------------------------------------
// On-disk canonical metadata files in the NovelStore data root
// ---------------------------------------------------------------------------

export interface StoreManifest {
  formatVersion: 1;
  storeId: string;
  createdAt: string;
}

export interface WebNovelAuthor {
  name: string;
  link?: string | null;
}

export interface WebNovelTocItem {
  titleJp: string;
  titleZh?: string | null;
  chapterId?: string | null; // null/undefined = arc/volume divider heading
  createAt?: number | null;
}

export interface WebSyncWatermark {
  total: number;
  jp: number;
  gpt: number;
  sakura: number;
  remoteUpdateAt: number | null;
}

export interface BookVolumeMeta {
  volumeKey: string;
  title: string;
  titleZh?: string | null;
  coverFile?: string | null;
  chapterCount?: number;
}

export interface WebNovelDiskMeta {
  schemaVersion: 1;
  bookKey: string;
  providerId: string;
  novelId: string;
  wenkuId?: string | null;
  titleJp: string;
  titleZh?: string | null;
  authors: WebNovelAuthor[];
  type: string; // '连载中' | '已完结' | '短篇'
  attentions: string[];
  keywords: string[];
  introductionJp: string;
  introductionZh?: string | null;
  glossary: Record<string, string>;
  toc: WebNovelTocItem[];
  /** Optional grouped volumes/arcs (shared structure with Wenku; supports optional per-volume coverFile). */
  volumes?: BookVolumeMeta[];
  /** Immutable chapterId -> 0-based seq (pack = Math.floor(seq / 100)). Never shifts on mid-TOC inserts! */
  chapterSeqMap: Record<string, number>;
  nextChapterSeq: number;
  /** Local favorite folders/tags: one-time hydrated from Novelia on first ingestion, local-only thereafter. */
  localFolders: string[];
  foldersHydratedAt: string | null;
  /** Always true by default; user may explicitly pause auto-sync per book. */
  autoSyncEnabled: boolean;
  syncComplete: boolean;
  syncWatermark: WebSyncWatermark;
  addedAt: string;
  syncedAt: string | null;
  updatedAt: string;
}

export interface WenkuVolumeBibMeta {
  asin?: string;
  title: string;
  titleZh?: string | null;
  cover?: string | null;
  coverFile?: string | null;
  publisher?: string | null;
  imprint?: string | null;
  publishAt?: number | null;
}

export interface WenkuRemoteVolumeStatus {
  volumeId: string;
  volumeKey: string;
  total: number;
  gpt: number;
  sakura: number;
  format: WenkuVolumeFormat;
  status: "ready" | "untranslated_remote_only" | "pending";
}

export interface WenkuNovelDiskMeta {
  schemaVersion: 1;
  bookKey: string;
  wenkuId: string;
  title: string;
  titleZh?: string | null;
  coverUrl?: string | null;
  coverFile?: string | null;
  authors: string[];
  artists: string[];
  keywords: string[];
  publisher?: string | null;
  imprint?: string | null;
  latestPublishAt?: number | null;
  level: string;
  introduction: string;
  webIds: string[];
  glossary: Record<string, string>;
  bibVolumes: WenkuVolumeBibMeta[];
  remoteVolumes: WenkuRemoteVolumeStatus[];
  /** One-time hydrated from Novelia favorite folder on first ingestion, local-only thereafter. */
  localFolders: string[];
  foldersHydratedAt: string | null;
  autoSyncEnabled: boolean;
  addedAt: string;
  syncedAt: string | null;
  updatedAt: string;
}

export interface WenkuVolumeTocEntry {
  href: string;
  title: string;
  subitems?: WenkuVolumeTocEntry[];
}

export interface WenkuVolumeSidecarMeta {
  schemaVersion: 1;
  volumeId: string;
  volumeKey: string;
  file: string; // canonical `<volKey>.jsonl` (or legacy `<volKey>.epub`)
  format: WenkuVolumeFormat;
  /** Upstream Novelia source volume format before conversion ("epub" | "txt"). */
  sourceFormat?: "epub" | "txt";
  /** Optional volume display titles & relative cover path inside the book directory. */
  title?: string | null;
  titleZh?: string | null;
  coverFile?: string | null;
  chapterCount?: number;
  planAVersion: 1;
  mergeRev: number;
  sourceCounts: { total: number; gpt: number; sakura: number };
  includedLangs: LangKey[];
  fileSize: number;
  sha256: string;
  builtAt: string;
  toc: WenkuVolumeTocEntry[];
}

export interface NoveliaEpubMergeManifest {
  schemaVersion: 1;
  novelId: string;
  volumeId: string;
  mergedAt: string;
  mergeRev: number;
  counts: { total: number; gpt: number; sakura: number };
  chapters: Record<
    string,
    {
      chapterId: string;
      pairCount: number;
      hasGpt: boolean;
      gptGlossaryId: string | null;
      hasSakura: boolean;
      sakuraGlossaryId: string | null;
    }
  >;
}

export type TxtSplitPreset = "auto" | "zh-standard" | "jp-standard" | "en-standard" | "chunk-only" | "custom";

export interface TxtSplitConfig {
  preset: TxtSplitPreset;
  customRegex: string | null;
  fallbackChars: number; // default 12000
}

export interface LocalBookDiskMeta {
  schemaVersion: 1;
  bookKey: string;
  localId: string;
  title: string;
  authors: string[];
  introduction: string;
  language: BookLanguage;
  format: LocalBookFormat;
  originalFile: string; // "original.epub" | "original.txt"
  originalFilename: string;
  originalSha256: string;
  coverFile: string | null;
  /** TXT-specific encoding & split state */
  detectedEncoding?: string | null;
  encodingOverride?: string | null;
  txtSplitConfig?: TxtSplitConfig | null;
  chaptersFingerprint?: string | null;
  chapterCount?: number;
  /** Local favorite folders/tags */
  localFolders: string[];
  tags: string[];
  addedAt: string;
  updatedAt: string;
}

export interface FolderDefinition {
  id: string;
  title: string;
  sortOrder: number;
  createdAt: string;
}

export interface FoldersDiskState {
  schemaVersion: 1;
  updatedAt: string;
  folders: FolderDefinition[];
}

export interface ReadingProgress {
  schemaVersion: 1;
  bookKey: string;
  source: "local" | "novelia-hydrated";
  volumeKey: string | null;
  volumeMergeRev: number | null;
  sectionIndex: number;
  chapterId: string | null;
  pairIndex: number | null;
  cfi: string | null;
  fraction: number; // 0..1
  displayLabel: string; // e.g. "第 84 话 · 42%" or "第 05 卷 · 64%"
  lastReadAt: string;
  updatedAt: string;
  noveliaHydratedAt?: string | null;
  noveliaLastReadChapterId?: string | null;
}

export interface SyncRunRecord {
  jobId: string;
  lane?: SyncLane;
  scope: "full" | "folder" | "book";
  trigger: "manual" | "scheduled";
  startedAt: string;
  finishedAt: string;
  status: "completed" | "failed" | "cancelled";
  booksChecked: number;
  booksUpdated: number;
  chaptersDownloaded: number;
  volumesMerged: number;
  warningsCount: number;
  errorMessage?: string | null;
}

export interface ManualRetryItem {
  bookKey: string;
  lane: SyncLane;
  title: string;
  mode: "delta" | "check_retranslations" | "force_full";
  attempts: number;
  lastErrorCode: string;
  lastErrorMessage: string;
  firstFailedAt: string;
  lastFailedAt: string;
}

export interface SyncStatusDiskState {
  schemaVersion: 1;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
  history: SyncRunRecord[]; // capped to last 30 runs
  /** Books that failed after exhausting 3 automatic exponential-backoff retries; persisted for manual retry. */
  manualRetryQueue?: ManualRetryItem[];
}

export interface FontInfo {
  id: string;
  filename: string;
  familyName: string;
  format: "woff2" | "woff" | "ttf" | "otf";
  sizeBytes: number;
  etag: string;
}

export interface SkippedFontInfo {
  filename: string;
  reason: "ttc_unsupported" | "unsupported_ext";
}
