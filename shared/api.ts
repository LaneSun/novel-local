// REST API DTOs shared between Deno server and SolidJS web client.

import type {
  BookKind,
  BookLanguage,
  FolderDefinition,
  FontInfo,
  LangKey,
  LocalBookFormat,
  ManualRetryItem,
  ReadingProgress,
  SkippedFontInfo,
  SyncLane,
  SyncLaneFilter,
  SyncRunRecord,
  TxtSplitConfig,
  TxtSplitPreset,
  WebNovelAuthor,
  WenkuVolumeFormat,
  WenkuVolumeTocEntry,
} from "./models.ts";
import type {
  AppSettingsDiskState,
  ReaderPreferences,
  SyncSettings,
  UiSettings,
} from "./prefs.ts";

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// ---------------------------------------------------------------------------
// Library & Book Detail
// ---------------------------------------------------------------------------

export interface BookSummaryDto {
  bookKey: string;
  kind: BookKind;
  providerId: string | null;
  remoteId: string | null;
  localFormat: LocalBookFormat | null;
  title: string;
  titleJp: string | null;
  titleZh: string | null;
  authors: string[];
  statusType: string | null;
  level: string | null;
  hasCover: boolean;
  coverEtag: string | null;
  folders: string[]; // folder IDs
  folderTitles: string[];
  /** Unit counts: chapters (web/local txt), volumes (wenku), or 1 (local epub) */
  remoteTotalCount: number;
  remoteGptCount: number;
  remoteSakuraCount: number;
  localUnitCount: number;
  localGptCount: number;
  localSakuraCount: number;
  gptRatio: number;
  sakuraRatio: number;
  downloadedRatio: number;
  autoSyncEnabled: boolean;
  progressFraction: number;
  progressLabel: string | null;
  lastReadAt: string | null;
  remoteUpdatedAt: string | null;
  syncedAt: string | null;
  addedAt: string;
}

export interface LibraryListResponse {
  items: BookSummaryDto[];
  total: number;
  folders: (FolderDefinition & { count: number })[];
  offset?: number;
  limit?: number;
  hasMore?: boolean;
}

export interface WebTocEntryDto {
  tocIndex: number;
  sectionIndex: number | null; // 0-based readable chapter index; null for headings
  chapterId: string | null;
  isHeading: boolean;
  titleJp: string;
  titleZh: string | null;
  createAt: number | null;
  downloaded: boolean;
  hasJp: boolean;
  hasGpt: boolean;
  hasSakura: boolean;
}

export interface WenkuVolumeDto {
  volumeKey: string;
  volumeId: string;
  title: string;
  titleZh: string | null;
  format: WenkuVolumeFormat;
  status: "ready" | "untranslated_remote_only" | "pending";
  hasCover: boolean;
  coverUrl: string | null;
  totalCount: number;
  gptCount: number;
  sakuraCount: number;
  includedLangs: LangKey[];
  fileSize: number;
  mergeRev: number;
  builtAt: string | null;
  toc: WenkuVolumeTocEntry[];
}

export interface BookVolumeGroupDto {
  volumeKey: string;
  title: string;
  titleZh: string | null;
  hasCover: boolean;
  coverUrl: string | null;
  chapterCount: number;
  downloadedCount: number;
  gptCount: number;
  sakuraCount: number;
  startTocIndex: number;
  endTocIndex: number;
}

export interface BookDetailDto extends BookSummaryDto {
  introduction: string;
  introductionJp: string | null;
  keywords: string[];
  attentions: string[];
  artists: string[];
  publisher: string | null;
  imprint: string | null;
  glossary: Record<string, string>;
  contentRevision: string;
  progress: ReadingProgress | null;
  /** Present for kind === "web" */
  webToc?: WebTocEntryDto[];
  /** Shared volume/arc groups derived from Web TOC headings (supports volume covers). */
  webVolumes?: BookVolumeGroupDto[];
  /** Present for kind === "wenku" */
  wenkuVolumes?: WenkuVolumeDto[];
  /** Present for kind === "local" */
  localMeta?: {
    format: LocalBookFormat;
    originalFilename: string;
    language: BookLanguage;
    detectedEncoding: string | null;
    encodingOverride: string | null;
    txtSplitConfig: TxtSplitConfig | null;
    chapterCount: number;
    toc: { sectionIndex: number; title: string; volumeTitle?: string | null }[];
  };
}

// ---------------------------------------------------------------------------
// Reader Manifest & Search
// ---------------------------------------------------------------------------

export interface ChapterManifestEntry {
  sectionIndex: number;
  chapterId: string;
  volumeKey?: string | null;
  volumeTitle: string | null;
  volumeTitleZh?: string | null;
  volumeCoverUrl?: string | null;
  titleJp: string | null;
  titleZh: string | null;
  size: number; // >= 256 primary UTF-8 bytes
  hasJp: boolean;
  hasGpt: boolean;
  hasSakura: boolean;
}

export interface ReaderManifestDto {
  bookKey: string;
  volumeKey: string | null;
  volumeTitle?: string | null;
  volumeCoverUrl?: string | null;
  kind: BookKind;
  readerType: "chapter-jsonl" | "epub";
  title: string;
  titleJp: string | null;
  authors: string[];
  language: string;
  contentRevision: string;
  mergeRev: number | null;
  hasCover: boolean;
  /** For readerType === "epub" */
  epubUrl?: string;
  /** For readerType === "chapter-jsonl" */
  sections?: ChapterManifestEntry[];
  /** For multi-volume Wenku next/prev volume navigation */
  adjacentVolumes?: {
    prev: { volumeKey: string; title: string } | null;
    next: { volumeKey: string; title: string } | null;
  };
  progress: ReadingProgress | null;
}

export interface SearchHitItem {
  pairIndex: number | null;
  lang: LangKey | "plain";
  occurrenceInScope: number;
  pre: string;
  match: string;
  post: string;
}

export interface SearchSectionGroup {
  volumeKey: string | null;
  sectionIndex: number;
  chapterId: string | null;
  sectionTitle: string;
  hits: SearchHitItem[];
}

export interface InBookSearchResponse {
  query: string;
  lang: "all" | LangKey | "plain";
  indexed: boolean;
  totalHits: number;
  truncated: boolean;
  groups: SearchSectionGroup[];
}

// ---------------------------------------------------------------------------
// Local Import Two-Step Preview & Commit
// ---------------------------------------------------------------------------

export interface ImportPreviewResponse {
  importToken: string;
  format: LocalBookFormat;
  originalFilename: string;
  fileSize: number;
  sha256: string;
  duplicateBookKey: string | null;
  suggestedTitle: string;
  suggestedAuthors: string[];
  suggestedLanguage: BookLanguage;
  hasCover: boolean;
  warnings: string[];
  /** TXT-specific preview */
  txt?: {
    detectedEncoding: string;
    effectiveEncoding: string;
    encodingCandidates: string[];
    snippet: string;
    splitPreset: TxtSplitPreset;
    customRegex: string | null;
    chapterCount: number;
    sampleToc: { index: number; title: string; volumeTitle?: string | null }[];
  };
  /** EPUB-specific preview */
  epub?: {
    spineCount: number;
    isVerticalRtl: boolean;
    publisher: string | null;
    description: string;
  };
}

export interface ImportCommitRequest {
  importToken: string;
  title: string;
  authors?: string[];
  introduction?: string;
  language?: BookLanguage;
  folders?: string[];
  tags?: string[];
  encodingOverride?: string | null;
  splitPreset?: TxtSplitPreset;
  customRegex?: string | null;
}

// ---------------------------------------------------------------------------
// Auth, Sync, Settings, Fonts & Admin
// ---------------------------------------------------------------------------

export type AuthState = "unconfigured" | "authenticated" | "expired" | "error";

export interface AuthStatusDto {
  configured: boolean;
  envKeysDetected: string[];
  state: AuthState;
  account: {
    usernameMasked: string;
    role: string;
    nsfwEligible: boolean;
  } | null;
  tokenExpiresAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
}

export type SyncMode = "delta" | "check_retranslations" | "force_full";

export interface SyncTriggerRequest {
  scope: "full" | "folder" | "book";
  /** Optional lane selector for "full" and "folder" scopes (default "all" dispatches web + wenku in parallel). */
  lane?: SyncLaneFilter;
  folderId?: string;
  bookKey?: string;
  mode?: SyncMode;
}

export interface SyncLaneTriggerItem {
  lane: SyncLane;
  status: "started" | "queued" | "coalesced";
  jobId: string;
}

export interface SyncTriggerResponse {
  status: "started" | "queued" | "coalesced";
  jobId: string;
  jobs?: SyncLaneTriggerItem[];
}

export interface SyncControlRequest {
  lane?: SyncLane;
}

export interface SyncRetryRequest {
  bookKey?: string;
  lane?: SyncLane;
}

export interface SyncRetryDismissRequest {
  bookKey?: string;
  lane?: SyncLane;
}

export interface RemoteFavoredFolderDto {
  id: string;
  title: string;
  enabled: boolean;
}

export interface RemoteFavoredFoldersResponse {
  web: RemoteFavoredFolderDto[];
  wenku: RemoteFavoredFolderDto[];
  fetchedAt: string;
}

export interface SyncAutoRetryItemDto {
  bookKey: string;
  lane: SyncLane;
  title: string;
  mode: SyncMode;
  attempt: number; // 1..maxAttempts
  maxAttempts: number; // 3
  nextRetryAt: string;
  lastErrorCode: string;
  lastErrorMessage: string;
  failedAt: string;
}

export type SyncBookStage =
  | "metadata"
  | "chapters"
  | "downloading_gpt"
  | "downloading_sakura"
  | "merging_volume";

export interface SyncActiveBookProgressDto {
  bookKey: string;
  title: string;
  stage: SyncBookStage;
  completedUnits: number;
  totalUnits: number;
  startedAt: string;
}

export interface SyncJobSummaryDto {
  jobId: string;
  lane: SyncLane;
  scope: "full" | "folder" | "book";
  targetId: string | null;
  mode: SyncMode;
  trigger: "manual" | "scheduled";
  status: "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
  phase:
    | "idle"
    | "authenticating"
    | "fetching_folders"
    | "diffing_library"
    | "syncing_web"
    | "syncing_wenku"
    | "retrying";
  startedAt: string;
  finishedAt: string | null;
  booksChecked: number;
  booksTotal: number;
  booksUpdated: number;
  chaptersDownloaded: number;
  volumesMerged: number;
  currentBookKey: string | null;
  currentBookTitle: string | null;
  currentBookStage: string | null;
  currentUnitDone: number;
  currentUnitTotal: number;
  /** All books currently syncing in parallel within this lane (stably ordered). */
  activeBooks?: SyncActiveBookProgressDto[];
  errorMessage: string | null;
}

export interface SyncQueueItemDto {
  jobId: string;
  lane: SyncLane;
  scope: "full" | "folder" | "book";
  targetId: string | null;
  mode: SyncMode;
  trigger: "manual" | "scheduled";
  queuedAt: string;
}

export interface SyncLaneSnapshotDto {
  lane: SyncLane;
  activeJob: SyncJobSummaryDto | null;
  queue: SyncQueueItemDto[];
}

export interface SyncStateSnapshotDto {
  /** Backward-compatible summary (first active job, preferring web then wenku). */
  activeJob: SyncJobSummaryDto | null;
  /** Backward-compatible flattened queue across all lanes. */
  queue: SyncQueueItemDto[];
  /** Independent parallel sync lanes for Web and Wenku. */
  lanes: {
    web: SyncLaneSnapshotDto;
    wenku: SyncLaneSnapshotDto;
  };
  /** Books currently awaiting automatic exponential-backoff retry (up to 3 attempts). */
  autoRetryQueue: SyncAutoRetryItemDto[];
  /** Books that exhausted automatic retries and await user manual retry. */
  manualRetryQueue: ManualRetryItem[];
  schedule: {
    enabled: boolean;
    intervalHours: number;
    lastRunAt: string | null;
    nextRunAt: string | null;
  };
  recentLogs: SyncLogEntryDto[];
  history: SyncRunRecord[];
}

export interface SyncLogEntryDto {
  id: number;
  ts: string;
  level: "info" | "change" | "warn" | "error";
  bookKey?: string | null;
  code?: string | null;
  message: string;
}

export interface RebuildStateSnapshotDto {
  state: "ready" | "phase1" | "phase2" | "reconciling";
  processed: number;
  total: number;
  message: string | null;
  lastRebuiltAt: string | null;
}

export interface SystemInfoDto {
  configFilePath: string;
  dataRoot: string;
  cacheDir: string;
  storeId: string;
  booksCount: { total: number; web: number; wenku: number; local: number };
  cacheSizes: { libraryDbBytes: number; searchDbBytes: number; thumbsBytes: number };
  rebuild: RebuildStateSnapshotDto;
}

export interface FontsListResponse {
  fonts: FontInfo[];
  skipped: SkippedFontInfo[];
}

export interface PrefsGetResponse {
  readerPrefs: ReaderPreferences;
  readerPrefsUpdatedAt: number;
}

export interface PrefsPutRequest {
  readerPrefs: ReaderPreferences;
  readerPrefsUpdatedAt: number;
}

export interface SettingsUpdateRequest {
  sync?: Partial<SyncSettings>;
  ui?: Partial<UiSettings>;
}

export interface BookPatchRequest {
  title?: string;
  authors?: string[];
  introduction?: string;
  folders?: string[];
  tags?: string[];
  autoSyncEnabled?: boolean;
  /** Local TXT re-decode / re-split */
  encodingOverride?: string | null;
  txtSplitConfig?: TxtSplitConfig;
}

export type SettingsResponse = AppSettingsDiskState;
export type AuthorDto = WebNovelAuthor;
