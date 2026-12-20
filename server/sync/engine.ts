// Novelia Delta Sync Engine
//
// Two independent parallel lanes (Web + Wenku) with per-lane FIFO queues,
// pause/resume/cancel, per-lane auto-retry queues with exponential backoff,
// persistent manual retry queue, web 3-tier delta downloads, Wenku canonical
// JSONL volume merges, and SSE progress.

import { join } from "@std/path";
import type {
  SyncActiveBookProgressDto,
  SyncAutoRetryItemDto,
  SyncBookStage,
  SyncJobSummaryDto,
  SyncLaneSnapshotDto,
  SyncLaneTriggerItem,
  SyncLogEntryDto,
  SyncMode,
  SyncQueueItemDto,
  SyncRetryDismissRequest,
  SyncRetryRequest,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
  SyncTriggerResponse,
} from "@shared/api.ts";
import type { ServerSseEvent, SyncWarningCode } from "@shared/sse.ts";
import {
  makeWebBookKey,
  makeWenkuBookKey,
  parseBookKey,
  safePathSegment,
  type BookVolumeMeta,
  type LangKey,
  type ManualRetryItem,
  type NoveliaEpubMergeManifest,
  type ReadingProgress,
  type SyncLane,
  type SyncRunRecord,
  type SyncStatusDiskState,
  type WebNovelAuthor,
  type WebNovelDiskMeta,
  type WebNovelTocItem,
  type WebSyncWatermark,
  type WenkuNovelDiskMeta,
  type WenkuRemoteVolumeStatus,
  type WenkuVolumeBibMeta,
  type WenkuVolumeFormat,
  type WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import {
  computePrimaryUtf8Bytes,
  packFilename,
  WEB_PACK_MAX_CHAPTERS,
  type ChapterJsonlRecord,
} from "@shared/jsonl.ts";
import { atomicWriteBytes, sha256Hex } from "../storage/fs_atomic.ts";
import {
  readJsonlWithOffsets,
  upsertWebPackRecords,
  writeJsonlAtomic,
} from "../storage/jsonl.ts";
import {
  foldersPath,
  progressPath,
  syncStatusPath,
  toRelPath,
  webMetaPath,
  webPackPath,
  wenkuBookDir,
  wenkuMetaPath,
  wenkuVolumeAssetsDir,
  wenkuVolumeCoverPath,
  wenkuVolumeFilePath,
  wenkuVolumeMetaPath,
} from "../storage/paths.ts";
import type { NovelStore } from "../storage/store.ts";
import type { LibraryDb } from "../db/library_db.ts";
import type { SearchDb } from "../db/search_db.ts";
import {
  SyncDb,
  type PersistedAutoRetryRow,
  type PersistedSyncTarget,
} from "../db/sync_db.ts";
import type { NoveliaAuthManager } from "../novelia/auth.ts";
import {
  NoveliaApiError,
  type NoveliaClient,
  type RemoteWebChapterDto,
  type RemoteWebNovelDto,
  type RemoteWebNovelOutline,
  type RemoteWebTranslateTaskDto,
  type RemoteWenkuNovelDto,
  type RemoteWenkuTranslateTaskDto,
} from "../novelia/client.ts";
import {
  EpubMergeAlignmentError,
  escapeNoveliaChapterId,
} from "../merger/epub_merger.ts";
import { convertWenkuEpubToJsonl } from "../merger/wenku_epub_to_jsonl.ts";
import { mergeWenkuPlanATxt } from "../merger/txt_merger.ts";
import type { SseEventHub } from "./event_hub.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const MAX_HISTORY = 30;
const MAX_RECENT_LOGS = 200;
const DEFAULT_PROGRESS_EMIT_INTERVAL_MS = 200;
const DEFAULT_FLUSH_CHAPTER_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 15_000;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_MESSAGE =
  "Circuit breaker tripped after 5 consecutive book failures";

type SyncScope = "full" | "folder" | "book";
type JobStatus = SyncJobSummaryDto["status"];
type JobPhase = SyncJobSummaryDto["phase"];
type ProgressStage = SyncBookStage;

const MODE_RANK: Record<SyncMode, number> = {
  delta: 1,
  check_retranslations: 2,
  force_full: 3,
};

export class SyncEngineError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 500, message?: string) {
    super(message ?? code);
    this.name = "SyncEngineError";
    this.code = code;
    this.status = status;
  }
}

export type SyncTriggerResult = SyncTriggerResponse;

export interface SyncEngineOptions {
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  auth: Pick<NoveliaAuthManager, "getAccessToken" | "getStatus">;
  client: Pick<
    NoveliaClient,
    | "listFavored"
    | "listAllFavoredWeb"
    | "listAllFavoredWenku"
    | "getWebNovel"
    | "getWebChapter"
    | "getWebTranslateOutline"
    | "getWenkuNovel"
    | "getWenkuTranslateOutline"
    | "downloadWenkuVolumeStream"
    | "downloadCover"
  >;
  events: SseEventHub;
  getScheduleSnapshot?: () => SyncStateSnapshotDto["schedule"];
  now?: () => Date;
  progressEmitIntervalMs?: number;
  flushChapterBatchSize?: number;
  flushIntervalMs?: number;
  retryBackoffBaseMs?: number;
  maxAutoRetries?: number;
  syncDb?: SyncDb;
}

interface EngineJob {
  jobId: string;
  lane: SyncLane;
  scope: SyncScope;
  targetId: string | null;
  mode: SyncMode;
  trigger: "manual" | "scheduled";
  status: JobStatus;
  phase: JobPhase;
  queuedAt: string;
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
  errorMessage: string | null;
  warningsCount: number;
  controller: AbortController;
  paused: boolean;
  cancelRequested: boolean;
  resumeWaiters: Array<() => void>;
  activeBooks: Map<string, SyncActiveBookProgressDto>;
  lastBookProgressEmit: Map<string, { ms: number; signature: string }>;
  retryOnly?: boolean;
}

interface SyncTarget {
  bookKey: string;
  kind: "web" | "wenku";
  providerId?: string;
  novelId?: string;
  wenkuId?: string;
  outline?: RemoteWebNovelOutline;
  title?: string;
  folderTitles: string[];
}

interface JobContext {
  favoredIdToTitle: Map<string, string>;
  favoredIds: Set<string>;
  folderTitlesByBook: Map<string, string[]>;
}

interface AutoRetryEntry extends SyncAutoRetryItemDto {
  target: SyncTarget;
}

interface LaneRuntime {
  lane: SyncLane;
  activeJob: EngineJob | null;
  queue: EngineJob[];
  workerPromise: Promise<void> | null;
  autoRetryQueue: AutoRetryEntry[];
}

type BookOutcome =
  | { kind: "success" }
  | { kind: "skipped_disabled" }
  | { kind: "nsfw_skipped" }
  | { kind: "partial_failure"; code: string; message: string };

function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException) return err.name === "AbortError";
  if (err instanceof Error) return err.name === "AbortError";
  return false;
}

function getErrorCode(err: unknown): string | null {
  if (err instanceof NoveliaApiError) return err.code;
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeMode(mode: unknown): SyncMode {
  if (mode === undefined || mode === null) return "delta";
  if (mode === "delta" || mode === "check_retranslations" || mode === "force_full") {
    return mode;
  }
  throw new SyncEngineError("INVALID_SYNC_MODE", 400);
}

function blankWatermark(): WebSyncWatermark {
  return { total: 0, jp: 0, gpt: 0, sakura: 0, remoteUpdateAt: null };
}

function defaultSchedule(): SyncStateSnapshotDto["schedule"] {
  return { enabled: false, intervalHours: 24, lastRunAt: null, nextRunAt: null };
}

function buildWebTranslateOutlineMap(
  outline: RemoteWebTranslateTaskDto | null,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!outline) return map;
  const top = nonEmptyString(outline.glossaryUuid);
  for (const entry of Array.isArray(outline.toc) ? outline.toc : []) {
    const cid = nonEmptyString(entry?.chapterId);
    if (!cid) continue;
    const raw = entry.glossaryUuid;
    if (typeof raw === "string") {
      if (raw.length > 0) map.set(cid, raw);
    } else if (raw === undefined && top) {
      map.set(cid, top);
    }
  }
  return map;
}

function buildWenkuOutlineGlossaryMap(
  outline: RemoteWenkuTranslateTaskDto | null,
): Map<string, string | null> | null {
  if (!outline || !Array.isArray(outline.toc) || outline.toc.length === 0) {
    return null;
  }
  const map = new Map<string, string | null>();
  const top = nonEmptyString(outline.glossaryUuid);
  for (const entry of outline.toc) {
    const cid = nonEmptyString(entry?.chapterId);
    if (!cid) continue;
    const id = nonEmptyString(entry.glossaryId) ?? nonEmptyString(entry.glossaryUuid);
    let val: string | null;
    if (id !== null) {
      val = id;
    } else if (entry.glossaryId === null || entry.glossaryUuid === null) {
      val = null;
    } else {
      val = top;
    }
    map.set(cid, val);
  }
  return map.size > 0 ? map : null;
}

function findEmbeddedManifestChapter(
  chapters: Record<string, any>,
  values: any[],
  chapterId: string,
): any | null {
  const escaped = escapeNoveliaChapterId(chapterId);
  const norm = (value: string): string =>
    value.replace(/\\/g, "/").replace(/^\.+/, "").replace(/^\/+/, "");
  const candidates = new Set<string>([
    chapterId,
    escaped,
    "." + escaped,
    escaped.replace(/^\.+/, ""),
    norm(chapterId),
  ]);
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(chapters, candidate)) {
      return chapters[candidate];
    }
  }
  const targetNorm = norm(escaped);
  for (const info of values) {
    const infoChapterId = typeof info?.chapterId === "string" ? info.chapterId : "";
    if (!infoChapterId) continue;
    const infoEscaped = escapeNoveliaChapterId(infoChapterId);
    if (
      infoChapterId === chapterId ||
      norm(infoChapterId) === norm(chapterId) ||
      norm(infoEscaped) === targetNorm ||
      infoEscaped === escaped
    ) {
      return info;
    }
  }
  return null;
}

export class SyncEngine {
  private readonly store: NovelStore;
  private readonly libraryDb: LibraryDb;
  private readonly searchDb: SearchDb;
  private readonly auth: Pick<NoveliaAuthManager, "getAccessToken" | "getStatus">;
  private readonly client: SyncEngineOptions["client"];
  private readonly events: SseEventHub;
  private readonly nowFn: () => Date;
  private readonly progressEmitIntervalMs: number;
  private readonly flushChapterBatchSize: number;
  private readonly flushIntervalMs: number;

  private scheduleProvider: (() => SyncStateSnapshotDto["schedule"]) | null;
  private fallbackSchedule: SyncStateSnapshotDto["schedule"] = defaultSchedule();

  private readonly lanes: Map<SyncLane, LaneRuntime>;
  private manualRetryQueue: ManualRetryItem[] = [];
  private readonly retryBackoffBaseMs: number;
  private readonly maxAutoRetries: number;
  private statusWriteChain: Promise<void> = Promise.resolve();
  private idleWaiters: Array<() => void> = [];
  private syncDb: SyncDb | null = null;
  private ownedSyncDb = false;
  private shuttingDown = false;

  private recentLogs: SyncLogEntryDto[] = [];
  private nextLogId = 1;
  private history: SyncRunRecord[] = [];
  private revisionCounter = 0;

  constructor(options: SyncEngineOptions) {
    this.store = options.store;
    this.libraryDb = options.libraryDb;
    this.searchDb = options.searchDb;
    this.auth = options.auth;
    this.client = options.client;
    this.events = options.events;
    this.nowFn = options.now ?? (() => new Date());
    this.progressEmitIntervalMs = Math.max(
      0,
      options.progressEmitIntervalMs ?? DEFAULT_PROGRESS_EMIT_INTERVAL_MS,
    );
    this.flushChapterBatchSize = Math.max(
      1,
      Math.trunc(options.flushChapterBatchSize ?? DEFAULT_FLUSH_CHAPTER_BATCH_SIZE),
    );
    this.flushIntervalMs = Math.max(
      0,
      options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
    );
    this.retryBackoffBaseMs = Math.max(
      0,
      options.retryBackoffBaseMs ?? 5_000,
    );
    this.maxAutoRetries = Math.max(
      1,
      Math.trunc(options.maxAutoRetries ?? 3),
    );
    this.lanes = new Map<SyncLane, LaneRuntime>([
      [
        "web",
        {
          lane: "web",
          activeJob: null,
          queue: [],
          workerPromise: null,
          autoRetryQueue: [],
        },
      ],
      [
        "wenku",
        {
          lane: "wenku",
          activeJob: null,
          queue: [],
          workerPromise: null,
          autoRetryQueue: [],
        },
      ],
    ]);
    this.scheduleProvider = options.getScheduleSnapshot ?? null;
    if (options.syncDb) {
      this.syncDb = options.syncDb;
    }
  }

  private ensureSyncDb(): SyncDb {
    if (this.syncDb) return this.syncDb;
    const db = new SyncDb(this.store.dataRoot);
    this.syncDb = db;
    this.ownedSyncDb = true;
    return db;
  }

  close(): void {
    if (!this.ownedSyncDb || !this.syncDb) return;
    try {
      this.syncDb.close();
    } catch {
      // Ignore close errors during cleanup.
    }
    this.syncDb = null;
    this.ownedSyncDb = false;
  }

  private async resolveWebConcurrency(): Promise<number> {
    try {
      const settings = await this.store.readSettings();
      const raw = Number(settings.sync.jsonConcurrency);
      if (!Number.isFinite(raw)) return 2;
      return Math.min(8, Math.max(1, Math.trunc(raw)));
    } catch {
      return 2;
    }
  }

  private getLane(lane: SyncLane): LaneRuntime {
    const runtime = this.lanes.get(lane);
    if (!runtime) throw new SyncEngineError("INVALID_LANE", 400);
    return runtime;
  }

  setScheduleProvider(fn: () => SyncStateSnapshotDto["schedule"]): void {
    this.scheduleProvider = fn;
  }

  getScheduleSnapshot(): SyncStateSnapshotDto["schedule"] {
    if (this.scheduleProvider) {
      try {
        return this.scheduleProvider();
      } catch {
        return { ...this.fallbackSchedule };
      }
    }
    return { ...this.fallbackSchedule };
  }

  private toPersistedAutoRetryRow(item: AutoRetryEntry): PersistedAutoRetryRow {
    const target: PersistedSyncTarget = {
      bookKey: item.target.bookKey,
      kind: item.target.kind,
      providerId: item.target.providerId,
      novelId: item.target.novelId,
      wenkuId: item.target.wenkuId,
      title: item.target.title,
      folderTitles: [...item.target.folderTitles],
    };
    return {
      bookKey: item.bookKey,
      lane: item.lane,
      title: item.title,
      mode: item.mode,
      attempt: item.attempt,
      maxAttempts: item.maxAttempts,
      nextRetryAt: item.nextRetryAt,
      lastErrorCode: item.lastErrorCode,
      lastErrorMessage: item.lastErrorMessage,
      failedAt: item.failedAt,
      target,
    };
  }

  private jobFromQueueItem(item: SyncQueueItemDto): EngineJob {
    return {
      jobId: item.jobId,
      lane: item.lane,
      scope: item.scope,
      targetId: item.targetId,
      mode: item.mode,
      trigger: item.trigger,
      status: "queued",
      phase: "idle",
      queuedAt: item.queuedAt,
      startedAt: item.queuedAt,
      finishedAt: null,
      booksChecked: 0,
      booksTotal: 0,
      booksUpdated: 0,
      chaptersDownloaded: 0,
      volumesMerged: 0,
      currentBookKey: null,
      currentBookTitle: null,
      currentBookStage: null,
      currentUnitDone: 0,
      currentUnitTotal: 0,
      errorMessage: null,
      warningsCount: 0,
      controller: new AbortController(),
      paused: false,
      cancelRequested: false,
      resumeWaiters: [],
      activeBooks: new Map(),
      lastBookProgressEmit: new Map(),
    };
  }

  async initHistory(): Promise<void> {
    const db = this.ensureSyncDb();
    const status = await this.readSyncStatusFull();
    const legacyHistory = Array.isArray(status.history)
      ? status.history.slice(0, MAX_HISTORY)
      : [];
    const deduped = new Map<string, ManualRetryItem>();
    for (const item of status.manualRetryQueue ?? []) {
      if (!item || typeof item.bookKey !== "string" || !item.bookKey) continue;
      if (item.lane !== "web" && item.lane !== "wenku") continue;
      deduped.set(item.bookKey, { ...item });
    }
    const legacyManualRetry = Array.from(deduped.values());

    if (db.getMeta("migrated_from_json") !== "1") {
      if (db.listManualRetry().length === 0 && legacyManualRetry.length > 0) {
        db.replaceAllManualRetry(legacyManualRetry);
      }
      if (legacyHistory.length > 0) {
        db.seedHistoryIfEmpty(legacyHistory, MAX_HISTORY);
      }
      db.setMeta("migrated_from_json", "1");
    }

    this.manualRetryQueue = db.listManualRetry();
    this.history = db.listHistory(MAX_HISTORY);
    this.recentLogs = db.listRecentLogs(MAX_RECENT_LOGS);
    let maxLogId = 0;
    for (const entry of this.recentLogs) {
      if (entry.id > maxLogId) maxLogId = entry.id;
    }
    this.nextLogId = maxLogId + 1;

    for (const lane of ["web", "wenku"] as const) {
      const runtime = this.getLane(lane);
      runtime.autoRetryQueue = db.listAutoRetry(lane).map((row) => ({
        bookKey: row.bookKey,
        lane: row.lane,
        title: row.title,
        mode: row.mode,
        attempt: row.attempt,
        maxAttempts: row.maxAttempts,
        nextRetryAt: row.nextRetryAt,
        lastErrorCode: row.lastErrorCode,
        lastErrorMessage: row.lastErrorMessage,
        failedAt: row.failedAt,
        target: { ...row.target, folderTitles: [...row.target.folderTitles] },
      }));
      runtime.queue = db.listQueuedJobs(lane).map((item) =>
        this.jobFromQueueItem(item)
      );
    }

    this.fallbackSchedule = {
      ...this.fallbackSchedule,
      lastRunAt: status.lastScheduledRunAt ?? null,
      nextRunAt: status.nextScheduledRunAt ?? null,
    };
    try {
      const settings = await this.store.readSettings();
      this.fallbackSchedule = {
        ...this.fallbackSchedule,
        enabled: settings.sync.autoSyncEnabled,
        intervalHours: settings.sync.autoSyncIntervalHours,
      };
    } catch {
      // Keep defaults when settings cannot be read.
    }
  }

  // -------------------------------------------------------------------------
  // Sync status persistence (history + schedule + manual retry queue)
  // -------------------------------------------------------------------------

  private async readManualRetryQueueFromDisk(): Promise<ManualRetryItem[]> {
    try {
      const text = await Deno.readTextFile(syncStatusPath(this.store.dataRoot));
      const parsed = JSON.parse(text) as Partial<SyncStatusDiskState> | null;
      if (parsed && Array.isArray(parsed.manualRetryQueue)) {
        return parsed.manualRetryQueue.filter((item) =>
          !!item && typeof item === "object" &&
          typeof item.bookKey === "string" && item.bookKey.length > 0 &&
          (item.lane === "web" || item.lane === "wenku")
        ) as ManualRetryItem[];
      }
    } catch (err) {
      if (
        !(err instanceof Deno.errors.NotFound) &&
        !(err instanceof Deno.errors.NotADirectory) &&
        !(err instanceof SyntaxError)
      ) {
        // Fall through to in-memory/empty queue.
      }
    }
    return [];
  }

  private async readSyncStatusFull(): Promise<SyncStatusDiskState> {
    const status = await this.store.readSyncStatus();
    const rawManual = await this.readManualRetryQueueFromDisk();
    const storeManual = Array.isArray(
        (status as SyncStatusDiskState & { manualRetryQueue?: unknown })
          .manualRetryQueue,
      )
      ? ((status as SyncStatusDiskState).manualRetryQueue ?? [])
      : [];
    return {
      schemaVersion: 1,
      lastScheduledRunAt: status.lastScheduledRunAt ?? null,
      nextScheduledRunAt: status.nextScheduledRunAt ?? null,
      history: Array.isArray(status.history) ? status.history : [],
      manualRetryQueue: rawManual.length > 0 ? rawManual : storeManual,
    };
  }

  private async mutateSyncStatus(
    mutator: (disk: SyncStatusDiskState) => SyncStatusDiskState,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      await this.store.updateSyncStatus((disk) => {
        const next = mutator(disk);
        return {
          schemaVersion: 1,
          lastScheduledRunAt: next.lastScheduledRunAt ?? null,
          nextScheduledRunAt: next.nextScheduledRunAt ?? null,
          history: Array.isArray(next.history) ? next.history : [],
          manualRetryQueue: Array.isArray(next.manualRetryQueue)
            ? next.manualRetryQueue.map((item) => ({ ...item }))
            : [],
        };
      });
    };
    const chained = this.statusWriteChain.then(run, run);
    this.statusWriteChain = chained.catch(() => {});
    await chained;
  }

  private async persistManualRetryQueue(job?: EngineJob | null): Promise<void> {
    const snapshot = this.manualRetryQueue.map((item) => ({ ...item }));
    try {
      this.ensureSyncDb().replaceAllManualRetry(snapshot);
    } catch (err) {
      if (job) {
        this.appendLog(
          job,
          "warn",
          `Failed to persist manual retry queue to SQLite: ${
            errorMessage(err)
          }`,
          { code: "RETRY_PERSIST_FAILED" },
        );
      }
    }
    try {
      await this.mutateSyncStatus((disk) => ({
        ...disk,
        manualRetryQueue: snapshot,
      }));
    } catch (err) {
      if (job) {
        this.appendLog(
          job,
          "warn",
          `Failed to persist manual retry queue: ${errorMessage(err)}`,
          { code: "RETRY_PERSIST_FAILED" },
        );
      }
    }
  }

  private emitRetryUpdated(): void {
    this.events.publish({
      type: "sync.retry_updated",
      ts: this.nowIso(),
      autoRetryQueue: this.getAutoRetrySnapshot(),
      manualRetryQueue: this.manualRetryQueue.map((item) => ({ ...item })),
    });
  }

  private getAutoRetrySnapshot(): SyncAutoRetryItemDto[] {
    const all: SyncAutoRetryItemDto[] = [];
    for (const lane of ["web", "wenku"] as const) {
      for (const item of this.getLane(lane).autoRetryQueue) {
        all.push({
          bookKey: item.bookKey,
          lane: item.lane,
          title: item.title,
          mode: item.mode,
          attempt: item.attempt,
          maxAttempts: item.maxAttempts,
          nextRetryAt: item.nextRetryAt,
          lastErrorCode: item.lastErrorCode,
          lastErrorMessage: item.lastErrorMessage,
          failedAt: item.failedAt,
        });
      }
    }
    all.sort((a, b) => {
      const at = Date.parse(a.nextRetryAt);
      const bt = Date.parse(b.nextRetryAt);
      const av = Number.isFinite(at) ? at : 0;
      const bv = Number.isFinite(bt) ? bt : 0;
      return av - bv;
    });
    return all;
  }

  // -------------------------------------------------------------------------
  // Time / logging / SSE helpers
  // -------------------------------------------------------------------------

  private nowDate(): Date {
    return this.nowFn();
  }

  private nowIso(): string {
    return this.nowDate().toISOString();
  }

  private nextRevision(_bookKey: string): string {
    this.revisionCounter += 1;
    return `rev-sync-${this.nowDate().getTime()}-${this.revisionCounter}`;
  }

  private appendLog(
    _job: EngineJob | null,
    level: SyncLogEntryDto["level"],
    message: string,
    opts?: { bookKey?: string | null; code?: string | null },
  ): SyncLogEntryDto {
    const ts = this.nowIso();
    const bookKey = opts?.bookKey ?? null;
    const code = opts?.code ?? null;
    let id = this.nextLogId++;
    try {
      const persisted = this.ensureSyncDb().appendLog(
        { ts, level, bookKey, code, message },
        MAX_RECENT_LOGS,
      );
      if (persisted.id > 0) {
        id = persisted.id;
        if (id >= this.nextLogId) this.nextLogId = id + 1;
      }
    } catch {
      // Logging must never crash the sync engine when SQLite is unavailable.
    }
    const entry: SyncLogEntryDto = {
      id,
      ts,
      level,
      bookKey,
      code,
      message,
    };
    this.recentLogs.push(entry);
    if (this.recentLogs.length > MAX_RECENT_LOGS) {
      this.recentLogs.splice(0, this.recentLogs.length - MAX_RECENT_LOGS);
    }
    this.events.publish({ type: "sync.log", ts: entry.ts, entry });
    return entry;
  }

  private emitItemWarning(
    job: EngineJob,
    bookKey: string,
    code: SyncWarningCode,
    message: string,
  ): void {
    job.warningsCount += 1;
    const event: ServerSseEvent = {
      type: "sync.item_warning",
      ts: this.nowIso(),
      lane: job.lane,
      jobId: job.jobId,
      bookKey,
      code,
      message,
    };
    this.events.publish(event);
  }

  private setPhase(job: EngineJob, phase: JobPhase): void {
    if (job.phase === phase) return;
    job.phase = phase;
    this.events.publish({
      type: "sync.phase_changed",
      ts: this.nowIso(),
      lane: job.lane,
      jobId: job.jobId,
      phase,
    });
  }

  private toJobSummary(job: EngineJob): SyncJobSummaryDto {
    return {
      jobId: job.jobId,
      lane: job.lane,
      scope: job.scope,
      targetId: job.targetId,
      mode: job.mode,
      trigger: job.trigger,
      status: job.status,
      phase: job.phase,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      booksChecked: job.booksChecked,
      booksTotal: job.booksTotal,
      booksUpdated: job.booksUpdated,
      chaptersDownloaded: job.chaptersDownloaded,
      volumesMerged: job.volumesMerged,
      currentBookKey: job.currentBookKey,
      currentBookTitle: job.currentBookTitle,
      currentBookStage: job.currentBookStage,
      currentUnitDone: job.currentUnitDone,
      currentUnitTotal: job.currentUnitTotal,
      activeBooks: this.getActiveBooksSnapshot(job),
      errorMessage: job.errorMessage,
    };
  }

  private getActiveBooksSnapshot(job: EngineJob): SyncActiveBookProgressDto[] {
    return Array.from(job.activeBooks.values(), (entry) => ({ ...entry }))
      .sort((a, b) =>
        a.startedAt.localeCompare(b.startedAt) ||
        a.bookKey.localeCompare(b.bookKey)
      );
  }

  private toQueueItem(job: EngineJob): SyncQueueItemDto {
    return {
      jobId: job.jobId,
      lane: job.lane,
      scope: job.scope,
      targetId: job.targetId,
      mode: job.mode,
      trigger: job.trigger,
      queuedAt: job.queuedAt,
    };
  }

  private toLaneSnapshot(runtime: LaneRuntime): SyncLaneSnapshotDto {
    return {
      lane: runtime.lane,
      activeJob: runtime.activeJob ? this.toJobSummary(runtime.activeJob) : null,
      queue: runtime.queue.map((item) => this.toQueueItem(item)),
    };
  }

  private getLanesSnapshot(): {
    web: SyncLaneSnapshotDto;
    wenku: SyncLaneSnapshotDto;
  } {
    return {
      web: this.toLaneSnapshot(this.getLane("web")),
      wenku: this.toLaneSnapshot(this.getLane("wenku")),
    };
  }

  private emitJobEvent(
    type:
      | "sync.job_queued"
      | "sync.job_started"
      | "sync.job_paused"
      | "sync.job_resumed"
      | "sync.job_completed"
      | "sync.job_failed"
      | "sync.job_cancelled",
    job: EngineJob,
  ): void {
    const webQueue = this.getLane("web").queue.map((item) =>
      this.toQueueItem(item)
    );
    const wenkuQueue = this.getLane("wenku").queue.map((item) =>
      this.toQueueItem(item)
    );
    const event: ServerSseEvent = {
      type,
      ts: this.nowIso(),
      lane: job.lane,
      job: this.toJobSummary(job),
      queue: [...webQueue, ...wenkuQueue],
      lanes: this.getLanesSnapshot(),
    };
    this.events.publish(event);
  }

  private updateBookProgress(
    job: EngineJob,
    info: {
      bookKey: string;
      title: string;
      stage: ProgressStage;
      completedUnits: number;
      totalUnits: number;
    },
    force = false,
  ): void {
    const now = this.nowDate();
    const existing = job.activeBooks.get(info.bookKey);
    job.activeBooks.set(info.bookKey, {
      bookKey: info.bookKey,
      title: info.title,
      stage: info.stage,
      completedUnits: info.completedUnits,
      totalUnits: info.totalUnits,
      startedAt: existing?.startedAt ?? now.toISOString(),
    });
    job.currentBookKey = info.bookKey;
    job.currentBookTitle = info.title;
    job.currentBookStage = info.stage;
    job.currentUnitDone = info.completedUnits;
    job.currentUnitTotal = info.totalUnits;

    const signature = `${info.stage}\u0000${info.title}`;
    const last = job.lastBookProgressEmit.get(info.bookKey);
    const signatureChanged = !last || last.signature !== signature;
    const elapsed = now.getTime() - (last?.ms ?? 0);
    if (!force && !signatureChanged && elapsed < this.progressEmitIntervalMs) {
      return;
    }
    job.lastBookProgressEmit.set(info.bookKey, {
      ms: now.getTime(),
      signature,
    });
    const event: ServerSseEvent = {
      type: "sync.book_progress",
      ts: now.toISOString(),
      lane: job.lane,
      jobId: job.jobId,
      bookKey: info.bookKey,
      title: info.title,
      booksChecked: job.booksChecked,
      booksTotal: job.booksTotal,
      stage: info.stage,
      completedUnits: info.completedUnits,
      totalUnits: info.totalUnits,
      activeBooks: this.getActiveBooksSnapshot(job),
    };
    this.events.publish(event);
  }

  private clearActiveBook(job: EngineJob, bookKey: string): void {
    const finished = job.activeBooks.get(bookKey);
    job.activeBooks.delete(bookKey);
    job.lastBookProgressEmit.delete(bookKey);
    const activeBooks = this.getActiveBooksSnapshot(job);
    if (activeBooks.length > 0) {
      const first = activeBooks[0];
      job.currentBookKey = first.bookKey;
      job.currentBookTitle = first.title;
      job.currentBookStage = first.stage;
      job.currentUnitDone = first.completedUnits;
      job.currentUnitTotal = first.totalUnits;
    } else {
      job.currentBookKey = null;
      job.currentBookTitle = null;
      job.currentBookStage = null;
      job.currentUnitDone = 0;
      job.currentUnitTotal = 0;
    }
    const event: ServerSseEvent = {
      type: "sync.book_progress",
      ts: this.nowDate().toISOString(),
      lane: job.lane,
      jobId: job.jobId,
      bookKey,
      title: finished?.title ?? "",
      booksChecked: job.booksChecked,
      booksTotal: job.booksTotal,
      stage: finished?.stage ?? "metadata",
      completedUnits: finished?.completedUnits ?? 0,
      totalUnits: finished?.totalUnits ?? 0,
      activeBooks,
    };
    this.events.publish(event);
  }

  // -------------------------------------------------------------------------
  // Pause / abort primitives
  // -------------------------------------------------------------------------

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw abortError();
  }

  private async awaitAbortable<T>(
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) throw abortError();
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async waitIfPaused(job: EngineJob, signal: AbortSignal): Promise<void> {
    this.throwIfAborted(signal);
    while (job.paused && !job.cancelRequested) {
      const gate = new Promise<void>((resolve) => {
        job.resumeWaiters.push(resolve);
      });
      await this.awaitAbortable(gate, signal);
    }
    this.throwIfAborted(signal);
  }

  private async guarded<T>(
    job: EngineJob,
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> {
    await this.waitIfPaused(job, signal);
    return await this.awaitAbortable(operation(), signal);
  }

  private async sleepAbortable(
    job: EngineJob,
    signal: AbortSignal,
    ms: number,
  ): Promise<void> {
    await this.waitIfPaused(job, signal);
    this.throwIfAborted(signal);
    const waitMs = Math.max(0, ms);
    if (waitMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    await this.waitIfPaused(job, signal);
    this.throwIfAborted(signal);
  }

  private async runDiscoveryWithRetry<T>(
    job: EngineJob,
    signal: AbortSignal,
    label: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await this.guarded(job, signal, operation);
      } catch (err) {
        if (isAbortError(err) || signal.aborted || job.cancelRequested) {
          throw err;
        }
        const code = getErrorCode(err);
        if (code === "NSFW_AGE_RESTRICTED" || code === "NSFW_ACCOUNT_TOO_YOUNG") {
          throw err;
        }
        if (attempt >= this.maxAutoRetries) throw err;
        attempt += 1;
        const delayMs = this.retryBackoffBaseMs * Math.pow(2, attempt - 1);
        this.appendLog(
          job,
          "warn",
          `${label} failed: ${
            errorMessage(err)
          }; retrying (${attempt}/${this.maxAutoRetries}) in ${delayMs}ms`,
          { code: code ?? "SYNC_DISCOVERY_RETRY" },
        );
        await this.sleepAbortable(job, signal, delayMs);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Queue / trigger / lifecycle API
  // -------------------------------------------------------------------------

  private resolveTargetLanes(laneFilter: unknown): SyncLane[] {
    if (
      laneFilter === undefined || laneFilter === null || laneFilter === "all"
    ) {
      return ["web", "wenku"];
    }
    if (laneFilter === "web" || laneFilter === "wenku") return [laneFilter];
    throw new SyncEngineError("INVALID_LANE", 400);
  }

  trigger(
    req: SyncTriggerRequest,
    trigger: "manual" | "scheduled" = "manual",
  ): SyncTriggerResponse {
    const scope = req?.scope;
    if (scope !== "full" && scope !== "folder" && scope !== "book") {
      throw new SyncEngineError("INVALID_SCOPE", 400);
    }

    const mode = normalizeMode(req.mode);
    let targetId: string | null = null;
    let lanes: SyncLane[] = ["web", "wenku"];
    if (scope === "folder") {
      if (typeof req.folderId !== "string" || req.folderId.trim().length === 0) {
        throw new SyncEngineError("INVALID_FOLDER_ID", 400);
      }
      targetId = req.folderId;
      lanes = this.resolveTargetLanes(req.lane);
    } else if (scope === "book") {
      const bookKey = typeof req.bookKey === "string" ? req.bookKey : "";
      const parsed = parseBookKey(bookKey);
      if (!parsed || parsed.kind === "local") {
        throw new SyncEngineError("LOCAL_BOOK_NOT_SYNCABLE", 400);
      }
      targetId = bookKey;
      lanes = [parsed.kind];
    } else {
      lanes = this.resolveTargetLanes(req.lane);
    }

    const jobs: SyncLaneTriggerItem[] = [];
    for (const lane of lanes) {
      jobs.push(this.triggerLane(lane, scope, targetId, mode, trigger));
    }
    const status = jobs.some((item) => item.status === "started")
      ? "started"
      : jobs.some((item) => item.status === "queued")
      ? "queued"
      : "coalesced";
    return {
      status,
      jobId: jobs[0]?.jobId ?? "",
      jobs,
    };
  }

  private triggerLane(
    lane: SyncLane,
    scope: SyncScope,
    targetId: string | null,
    mode: SyncMode,
    trigger: "manual" | "scheduled",
  ): SyncLaneTriggerItem {
    const runtime = this.getLane(lane);
    const requestedRank = MODE_RANK[mode];
    const sameTarget = (job: EngineJob): boolean =>
      job.scope === scope && (job.targetId ?? null) === (targetId ?? null);

    if (trigger === "scheduled" && scope === "full") {
      if (runtime.activeJob && runtime.activeJob.scope === "full") {
        return {
          lane,
          status: "coalesced",
          jobId: runtime.activeJob.jobId,
        };
      }
      const queuedFull = runtime.queue.find((job) => job.scope === "full");
      if (queuedFull) {
        return { lane, status: "coalesced", jobId: queuedFull.jobId };
      }
    }

    const queuedSame = runtime.queue.find(sameTarget);
    if (queuedSame) {
      if (requestedRank > MODE_RANK[queuedSame.mode]) {
        queuedSame.mode = mode;
        this.ensureSyncDb().upsertQueuedJob(this.toQueueItem(queuedSame));
      }
      return { lane, status: "coalesced", jobId: queuedSame.jobId };
    }

    if (
      runtime.activeJob &&
      sameTarget(runtime.activeJob) &&
      requestedRank <= MODE_RANK[runtime.activeJob.mode]
    ) {
      return { lane, status: "coalesced", jobId: runtime.activeJob.jobId };
    }

    const createdAt = this.nowIso();
    const job: EngineJob = {
      jobId: `sync_${crypto.randomUUID()}`,
      lane,
      scope,
      targetId,
      mode,
      trigger,
      status: "queued",
      phase: "idle",
      queuedAt: createdAt,
      startedAt: createdAt,
      finishedAt: null,
      booksChecked: 0,
      booksTotal: 0,
      booksUpdated: 0,
      chaptersDownloaded: 0,
      volumesMerged: 0,
      currentBookKey: null,
      currentBookTitle: null,
      currentBookStage: null,
      currentUnitDone: 0,
      currentUnitTotal: 0,
      errorMessage: null,
      warningsCount: 0,
      controller: new AbortController(),
      paused: false,
      cancelRequested: false,
      resumeWaiters: [],
      activeBooks: new Map(),
      lastBookProgressEmit: new Map(),
    };

    if (!runtime.activeJob && runtime.queue.length === 0) {
      this.activateJob(runtime, job);
      this.startLaneWorker(lane);
      return { lane, status: "started", jobId: job.jobId };
    }

    runtime.queue.push(job);
    this.ensureSyncDb().upsertQueuedJob(this.toQueueItem(job));
    this.emitJobEvent("sync.job_queued", job);
    return { lane, status: "queued", jobId: job.jobId };
  }

  private activateJob(runtime: LaneRuntime, job: EngineJob): void {
    job.status = "running";
    job.startedAt = this.nowIso();
    runtime.activeJob = job;
    this.appendLog(
      job,
      "info",
      `Sync job started (${job.scope}, ${job.mode})`,
      { code: "SYNC_JOB_STARTED" },
    );
    this.emitJobEvent("sync.job_started", job);
  }

  private startLaneWorker(lane: SyncLane): void {
    const runtime = this.getLane(lane);
    if (runtime.workerPromise) return;
    runtime.workerPromise = (async () => {
      try {
        while (runtime.activeJob || runtime.queue.length > 0) {
          if (this.shuttingDown) break;
          if (!runtime.activeJob) {
            const next = runtime.queue.shift();
            if (!next) break;
            this.ensureSyncDb().deleteQueuedJob(next.jobId);
            this.activateJob(runtime, next);
          }
          const job = runtime.activeJob!;
          await this.executeJob(job);
          await this.finalizeJob(job);
          if (runtime.activeJob === job) runtime.activeJob = null;
        }
      } finally {
        runtime.workerPromise = null;
        if (this.shuttingDown) {
          this.maybeResolveIdleWaiters();
        } else if (runtime.activeJob || runtime.queue.length > 0) {
          this.startLaneWorker(lane);
        } else {
          this.maybeResolveIdleWaiters();
        }
      }
    })();
  }

  private isAllIdle(): boolean {
    for (const runtime of this.lanes.values()) {
      if (runtime.activeJob || runtime.workerPromise) {
        return false;
      }
      if (!this.shuttingDown && runtime.queue.length > 0) {
        return false;
      }
    }
    return true;
  }

  private maybeResolveIdleWaiters(): void {
    if (!this.isAllIdle()) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  waitForIdle(): Promise<void> {
    const lanesIdle = this.isAllIdle()
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    return lanesIdle.then(async () => {
      try {
        await this.statusWriteChain;
      } catch {
        // Status persistence failures are logged at the write site.
      }
    });
  }

  private controlLanes(lane?: SyncLane): LaneRuntime[] {
    if (lane === undefined) {
      return [this.getLane("web"), this.getLane("wenku")];
    }
    const runtime = this.lanes.get(lane);
    return runtime ? [runtime] : [];
  }

  pause(lane?: SyncLane): boolean {
    let pausedAny = false;
    for (const runtime of this.controlLanes(lane)) {
      const job = runtime.activeJob;
      if (!job || job.status !== "running") continue;
      job.paused = true;
      job.status = "paused";
      this.emitJobEvent("sync.job_paused", job);
      pausedAny = true;
    }
    return pausedAny;
  }

  resume(lane?: SyncLane): boolean {
    let resumedAny = false;
    for (const runtime of this.controlLanes(lane)) {
      const job = runtime.activeJob;
      if (!job || job.status !== "paused" || !job.paused) continue;
      job.paused = false;
      job.status = "running";
      const waiters = job.resumeWaiters.splice(0);
      for (const resolve of waiters) resolve();
      this.emitJobEvent("sync.job_resumed", job);
      resumedAny = true;
    }
    return resumedAny;
  }

  cancel(lane?: SyncLane): boolean {
    let cancelledAny = false;
    for (const runtime of this.controlLanes(lane)) {
      const job = runtime.activeJob;
      if (!job) continue;
      if (
        job.status === "completed" ||
        job.status === "failed" ||
        job.status === "cancelled"
      ) {
        continue;
      }
      job.cancelRequested = true;
      job.controller.abort();
      job.paused = false;
      const waiters = job.resumeWaiters.splice(0);
      for (const resolve of waiters) resolve();
      cancelledAny = true;
    }
    return cancelledAny;
  }

  /**
   * Graceful server shutdown: persist the currently running job ahead of the
   * lane queue, abort in-flight work without draining auto-retries to manual,
   * and stop workers from claiming new jobs.
   */
  prepareShutdown(): void {
    this.shuttingDown = true;
    const db = this.ensureSyncDb();
    for (const lane of ["web", "wenku"] as const) {
      const runtime = this.getLane(lane);
      const active = runtime.activeJob;
      if (active && (active.status === "running" || active.status === "paused")) {
        const toPersist: SyncQueueItemDto[] = [];
        const seen = new Set<string>();
        const add = (job: EngineJob): void => {
          if (seen.has(job.jobId)) return;
          seen.add(job.jobId);
          toPersist.push(this.toQueueItem(job));
        };
        // Only re-queue the active job if it has not yet finished its main pass;
        // synthetic retry-only jobs or jobs already in "retrying" phase resume
        // directly from persisted `sync_auto_retry` rows on restart.
        if (!active.retryOnly && active.phase !== "retrying") {
          add(active);
        }
        for (const job of runtime.queue) add(job);
        db.replaceLaneQueue(lane, toPersist);
        active.paused = false;
        const waiters = active.resumeWaiters.splice(0);
        for (const resolve of waiters) resolve();
        active.controller.abort();
      } else if (runtime.queue.length > 0) {
        db.replaceLaneQueue(
          lane,
          runtime.queue.map((job) => this.toQueueItem(job)),
        );
      }
    }
  }

  private createRetryDrainJob(lane: SyncLane, mode: SyncMode): EngineJob {
    const createdAt = this.nowIso();
    return {
      jobId: `sync_${crypto.randomUUID()}`,
      lane,
      scope: "book",
      targetId: null,
      mode,
      trigger: "scheduled",
      status: "queued",
      phase: "idle",
      queuedAt: createdAt,
      startedAt: createdAt,
      finishedAt: null,
      booksChecked: 0,
      booksTotal: 0,
      booksUpdated: 0,
      chaptersDownloaded: 0,
      volumesMerged: 0,
      currentBookKey: null,
      currentBookTitle: null,
      currentBookStage: null,
      currentUnitDone: 0,
      currentUnitTotal: 0,
      errorMessage: null,
      warningsCount: 0,
      controller: new AbortController(),
      paused: false,
      cancelRequested: false,
      resumeWaiters: [],
      activeBooks: new Map(),
      lastBookProgressEmit: new Map(),
      retryOnly: true,
    };
  }

  /**
   * Resume persisted lane queues and auto-retry queues on startup. Only called
   * explicitly (server boot / tests that verify startup resumption).
   */
  resumePersistedQueues(): void {
    for (const lane of ["web", "wenku"] as const) {
      const runtime = this.getLane(lane);
      if (runtime.activeJob) continue;
      if (runtime.queue.length > 0) {
        this.startLaneWorker(lane);
        continue;
      }
      if (runtime.autoRetryQueue.length > 0) {
        const mode = runtime.autoRetryQueue[0].mode;
        const job = this.createRetryDrainJob(lane, mode);
        this.activateJob(runtime, job);
        this.startLaneWorker(lane);
      }
    }
  }

  getSnapshot(): SyncStateSnapshotDto {
    const webRuntime = this.getLane("web");
    const wenkuRuntime = this.getLane("wenku");
    const activeJob = webRuntime.activeJob
      ? this.toJobSummary(webRuntime.activeJob)
      : wenkuRuntime.activeJob
      ? this.toJobSummary(wenkuRuntime.activeJob)
      : null;
    const queue = [
      ...webRuntime.queue.map((job) => this.toQueueItem(job)),
      ...wenkuRuntime.queue.map((job) => this.toQueueItem(job)),
    ];
    return {
      activeJob,
      queue,
      lanes: this.getLanesSnapshot(),
      autoRetryQueue: this.getAutoRetrySnapshot(),
      manualRetryQueue: this.manualRetryQueue.map((item) => ({ ...item })),
      schedule: this.getScheduleSnapshot(),
      recentLogs: [...this.recentLogs],
      history: [...this.history],
    };
  }

  // -------------------------------------------------------------------------
  // Manual retry queue API
  // -------------------------------------------------------------------------

  retryManual(req?: SyncRetryRequest): SyncTriggerResponse {
    const bookKey = typeof req?.bookKey === "string" && req.bookKey.length > 0
      ? req.bookKey
      : null;
    const laneFilter = req?.lane !== undefined ? req.lane : null;
    const matches = this.manualRetryQueue.filter((item) => {
      if (bookKey !== null) return item.bookKey === bookKey;
      if (laneFilter !== null) return item.lane === laneFilter;
      return true;
    });
    if (matches.length === 0) {
      return { status: "coalesced", jobId: "", jobs: [] };
    }
    const matchedKeys = new Set(matches.map((item) => item.bookKey));
    this.manualRetryQueue = this.manualRetryQueue.filter((item) =>
      !matchedKeys.has(item.bookKey)
    );
    void this.persistManualRetryQueue().catch(() => {});
    this.emitRetryUpdated();

    const jobs: SyncLaneTriggerItem[] = [];
    for (const item of matches) {
      jobs.push(
        this.triggerLane(
          item.lane,
          "book",
          item.bookKey,
          item.mode,
          "manual",
        ),
      );
    }
    const status = jobs.some((item) => item.status === "started")
      ? "started"
      : jobs.some((item) => item.status === "queued")
      ? "queued"
      : "coalesced";
    return {
      status,
      jobId: jobs[0]?.jobId ?? "",
      jobs,
    };
  }

  async dismissManualRetry(
    req?: SyncRetryDismissRequest,
  ): Promise<{ removed: number }> {
    const bookKey = typeof req?.bookKey === "string" && req.bookKey.length > 0
      ? req.bookKey
      : null;
    const laneFilter = req?.lane !== undefined ? req.lane : null;
    const before = this.manualRetryQueue.length;
    this.manualRetryQueue = this.manualRetryQueue.filter((item) => {
      if (bookKey !== null) return item.bookKey !== bookKey;
      if (laneFilter !== null) return item.lane !== laneFilter;
      return false;
    });
    const removed = before - this.manualRetryQueue.length;
    await this.persistManualRetryQueue();
    this.emitRetryUpdated();
    return { removed };
  }

  private async executeJob(job: EngineJob): Promise<void> {
    const signal = job.controller.signal;
    const runtime = this.getLane(job.lane);
    try {
      await this.runJobBody(job, signal);
      if (job.cancelRequested || signal.aborted) {
        job.status = "cancelled";
      } else {
        job.status = "completed";
      }
    } catch (err) {
      if (job.cancelRequested || signal.aborted || isAbortError(err)) {
        job.status = "cancelled";
      } else {
        job.status = "failed";
        job.errorMessage = errorMessage(err);
        this.appendLog(job, "error", job.errorMessage, {
          code: getErrorCode(err) ?? "SYNC_FAILED",
        });
      }
    }
    if (
      !this.shuttingDown && (job.cancelRequested || signal.aborted) &&
      runtime.autoRetryQueue.length > 0
    ) {
      await this.drainAutoRetryQueueToManual(job, runtime);
    }
  }

  private async finalizeJob(job: EngineJob): Promise<void> {
    if (this.shuttingDown) {
      const runtime = this.getLane(job.lane);
      if (runtime.activeJob === job) runtime.activeJob = null;
      return;
    }
    if (job.phase !== "idle") {
      this.setPhase(job, "idle");
    }
    job.finishedAt = this.nowIso();
    const status = job.status as SyncRunRecord["status"];
    const record: SyncRunRecord = {
      jobId: job.jobId,
      lane: job.lane,
      scope: job.scope,
      trigger: job.trigger,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      status,
      booksChecked: job.booksChecked,
      booksUpdated: job.booksUpdated,
      chaptersDownloaded: job.chaptersDownloaded,
      volumesMerged: job.volumesMerged,
      warningsCount: job.warningsCount,
      errorMessage: job.errorMessage,
    };
    this.history = [record, ...this.history].slice(0, MAX_HISTORY);
    try {
      this.ensureSyncDb().insertHistory(record, MAX_HISTORY);
    } catch {
      // History mirroring to SQLite must not break job finalization.
    }
    try {
      let nextHistory: SyncRunRecord[] = this.history;
      await this.mutateSyncStatus((disk) => {
        nextHistory = [record, ...(Array.isArray(disk.history) ? disk.history : [])]
          .slice(0, MAX_HISTORY);
        return {
          ...disk,
          history: nextHistory,
        };
      });
      this.history = nextHistory;
    } catch (err) {
      this.appendLog(job, "warn", `Failed to persist sync history: ${errorMessage(err)}`, {
        code: "HISTORY_PERSIST_FAILED",
      });
    }

    const eventType =
      status === "completed"
        ? "sync.job_completed"
        : status === "cancelled"
        ? "sync.job_cancelled"
        : "sync.job_failed";
    this.appendLog(
      job,
      status === "failed" ? "error" : "info",
      `Sync job ${status} (${job.scope}, ${job.mode})`,
      { code: `SYNC_JOB_${status.toUpperCase()}` },
    );
    const runtime = this.getLane(job.lane);
    if (runtime.activeJob === job) runtime.activeJob = null;
    job.activeBooks.clear();
    job.lastBookProgressEmit.clear();
    this.emitJobEvent(eventType, job);
  }

  private resolveTargetTitle(job: EngineJob, target: SyncTarget): string {
    const currentTitle = job.currentBookKey === target.bookKey
      ? nonEmptyString(job.currentBookTitle)
      : null;
    if (currentTitle && currentTitle !== target.bookKey) return currentTitle;
    if (nonEmptyString(target.title)) return target.title!;
    if (currentTitle) return currentTitle;
    if (target.outline) {
      return target.outline.titleZh || target.outline.titleJp || target.bookKey;
    }
    return target.bookKey;
  }

  private upsertAutoRetryItem(
    job: EngineJob,
    runtime: LaneRuntime,
    target: SyncTarget,
    code: string,
    message: string,
  ): AutoRetryEntry {
    const now = this.nowDate();
    const nowMs = now.getTime();
    const item: AutoRetryEntry = {
      bookKey: target.bookKey,
      lane: job.lane,
      title: this.resolveTargetTitle(job, target),
      mode: job.mode,
      attempt: 1,
      maxAttempts: this.maxAutoRetries,
      nextRetryAt: new Date(nowMs + this.retryBackoffBaseMs).toISOString(),
      lastErrorCode: code,
      lastErrorMessage: message,
      failedAt: now.toISOString(),
      target,
    };
    const existingIndex = runtime.autoRetryQueue.findIndex((entry) =>
      entry.bookKey === target.bookKey
    );
    if (existingIndex >= 0) {
      runtime.autoRetryQueue[existingIndex] = item;
    } else {
      runtime.autoRetryQueue.push(item);
    }
    this.ensureSyncDb().upsertAutoRetry(this.toPersistedAutoRetryRow(item));
    this.emitRetryUpdated();
    return item;
  }

  private upsertManualRetryItem(
    entry: Pick<
      AutoRetryEntry,
      | "bookKey"
      | "lane"
      | "title"
      | "mode"
      | "attempt"
      | "failedAt"
    >,
    code: string,
    message: string,
  ): void {
    const nowIso = this.nowIso();
    const existing = this.manualRetryQueue.find((item) =>
      item.bookKey === entry.bookKey
    );
    if (existing) {
      existing.lane = entry.lane;
      existing.title = entry.title;
      existing.mode = entry.mode;
      existing.attempts = (Number(existing.attempts) || 0) +
        Math.max(1, entry.attempt);
      existing.lastErrorCode = code;
      existing.lastErrorMessage = message;
      existing.lastFailedAt = nowIso;
      this.ensureSyncDb().upsertManualRetry({ ...existing });
      return;
    }
    const item: ManualRetryItem = {
      bookKey: entry.bookKey,
      lane: entry.lane,
      title: entry.title,
      mode: entry.mode,
      attempts: Math.max(1, entry.attempt),
      lastErrorCode: code,
      lastErrorMessage: message,
      firstFailedAt: entry.failedAt || nowIso,
      lastFailedAt: nowIso,
    };
    this.manualRetryQueue.push(item);
    this.ensureSyncDb().upsertManualRetry({ ...item });
  }

  private removeManualRetryEntry(bookKey: string): boolean {
    const index = this.manualRetryQueue.findIndex((item) =>
      item.bookKey === bookKey
    );
    if (index < 0) return false;
    this.manualRetryQueue.splice(index, 1);
    this.ensureSyncDb().deleteManualRetry(bookKey);
    return true;
  }

  private async drainAutoRetryQueueToManual(
    job: EngineJob,
    runtime: LaneRuntime,
  ): Promise<void> {
    if (runtime.autoRetryQueue.length === 0) return;
    const items = runtime.autoRetryQueue.splice(0);
    this.ensureSyncDb().deleteAutoRetryByLane(runtime.lane);
    for (const item of items) {
      this.upsertManualRetryItem(
        item,
        item.lastErrorCode,
        item.lastErrorMessage,
      );
    }
    await this.persistManualRetryQueue(job);
    this.emitRetryUpdated();
  }

  private clearAutoRetryOnSuccess(
    runtime: LaneRuntime,
    bookKey: string,
  ): void {
    const idx = runtime.autoRetryQueue.findIndex((item) =>
      item.bookKey === bookKey
    );
    if (idx < 0) return;
    runtime.autoRetryQueue.splice(idx, 1);
    this.ensureSyncDb().deleteAutoRetry(bookKey);
    this.emitRetryUpdated();
  }

  private async clearManualRetryOnSuccess(
    job: EngineJob,
    bookKey: string,
  ): Promise<void> {
    if (!this.removeManualRetryEntry(bookKey)) return;
    await this.persistManualRetryQueue(job);
    this.emitRetryUpdated();
  }

  // -------------------------------------------------------------------------
  // Job body
  // -------------------------------------------------------------------------

  private async runJobBody(job: EngineJob, signal: AbortSignal): Promise<void> {
    this.setPhase(job, "authenticating");
    await this.runDiscoveryWithRetry(
      job,
      signal,
      "auth.getAccessToken",
      () => this.auth.getAccessToken(),
    );

    const context: JobContext = {
      favoredIdToTitle: new Map(),
      favoredIds: new Set(),
      folderTitlesByBook: new Map(),
    };
    if (job.retryOnly) {
      this.setPhase(job, "retrying");
      const runtime = this.getLane(job.lane);
      await this.processAutoRetryQueue(job, runtime, context, signal);
      return;
    }
    const targets: SyncTarget[] = [];
    const seen = new Set<string>();

    const addTarget = (target: SyncTarget): void => {
      if (seen.has(target.bookKey)) return;
      seen.add(target.bookKey);
      targets.push(target);
    };

    if (job.scope === "full") {
      this.setPhase(job, "fetching_folders");
      const favored = await this.runDiscoveryWithRetry(
        job,
        signal,
        "listFavored",
        () => this.client.listFavored(signal),
      );
      const favoredWeb = Array.isArray(favored?.favoredWeb)
        ? favored.favoredWeb
        : [];
      const favoredWenku = Array.isArray(favored?.favoredWenku)
        ? favored.favoredWenku
        : [];
      for (const folder of [...favoredWeb, ...favoredWenku]) {
        if (folder && typeof folder.id === "string" && folder.id.length > 0) {
          context.favoredIds.add(folder.id);
          context.favoredIdToTitle.set(folder.id, String(folder.title ?? ""));
        }
      }

      const addFolderTitle = (bookKey: string, rawTitle: unknown): void => {
        const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (!title) return;
        let titles = context.folderTitlesByBook.get(bookKey);
        if (!titles) {
          titles = [];
          context.folderTitlesByBook.set(bookKey, titles);
        }
        if (!titles.includes(title)) titles.push(title);
      };

      if (job.lane === "web") {
        const settings = await this.store.readSettings();
        const disabledWeb = new Set(
          settings.sync.disabledRemoteWebFolders ?? [],
        );
        for (const folder of favoredWeb) {
          if (
            !folder || typeof folder.id !== "string" ||
            folder.id.length === 0
          ) {
            continue;
          }
          if (disabledWeb.has(folder.id)) {
            this.appendLog(
              job,
              "info",
              `Skipped disabled remote Web folder ${folder.id}${
                folder.title ? ` (${folder.title})` : ""
              }`,
              { code: "REMOTE_FOLDER_DISABLED" },
            );
            continue;
          }
          const list = await this.runDiscoveryWithRetry(
            job,
            signal,
            `listAllFavoredWeb(${folder.id})`,
            () => this.client.listAllFavoredWeb(folder.id, signal),
          );
          for (const outline of Array.isArray(list) ? list : []) {
            if (!outline || !outline.providerId || !outline.novelId) continue;
            const bookKey = makeWebBookKey(outline.providerId, outline.novelId);
            addFolderTitle(bookKey, folder.title);
            if (
              typeof outline.favored === "string" && outline.favored.length > 0
            ) {
              const mapped = context.favoredIdToTitle.get(outline.favored);
              if (mapped) addFolderTitle(bookKey, mapped);
              else if (!context.favoredIds.has(outline.favored)) {
                addFolderTitle(bookKey, outline.favored);
              }
            }
            addTarget({
              bookKey,
              kind: "web",
              providerId: outline.providerId,
              novelId: outline.novelId,
              outline,
              title: outline.titleZh || outline.titleJp || bookKey,
              folderTitles: [],
            });
          }
        }
      } else {
        const settings = await this.store.readSettings();
        const disabledWenku = new Set(
          settings.sync.disabledRemoteWenkuFolders ?? [],
        );
        for (const folder of favoredWenku) {
          if (
            !folder || typeof folder.id !== "string" ||
            folder.id.length === 0
          ) {
            continue;
          }
          if (disabledWenku.has(folder.id)) {
            this.appendLog(
              job,
              "info",
              `Skipped disabled remote Wenku folder ${folder.id}${
                folder.title ? ` (${folder.title})` : ""
              }`,
              { code: "REMOTE_FOLDER_DISABLED" },
            );
            continue;
          }
          const list = await this.runDiscoveryWithRetry(
            job,
            signal,
            `listAllFavoredWenku(${folder.id})`,
            () => this.client.listAllFavoredWenku(folder.id, signal),
          );
          for (const outline of Array.isArray(list) ? list : []) {
            if (!outline || !outline.id) continue;
            const bookKey = makeWenkuBookKey(outline.id);
            addFolderTitle(bookKey, folder.title);
            if (
              typeof outline.favored === "string" && outline.favored.length > 0
            ) {
              const mapped = context.favoredIdToTitle.get(outline.favored);
              if (mapped) addFolderTitle(bookKey, mapped);
              else if (!context.favoredIds.has(outline.favored)) {
                addFolderTitle(bookKey, outline.favored);
              }
            }
            addTarget({
              bookKey,
              kind: "wenku",
              wenkuId: outline.id,
              title: outline.titleZh || outline.title || bookKey,
              folderTitles: [],
            });
          }
        }
      }
    }

    this.setPhase(job, "diffing_library");

    if (job.scope === "folder") {
      const list = this.libraryDb.listBooks({
        folderId: job.targetId ?? undefined,
      });
      for (const item of list.items) {
        if (item.kind === "local") continue;
        const parsed = parseBookKey(item.bookKey);
        if (!parsed || parsed.kind !== job.lane) continue;
        if (parsed.kind === "web") {
          addTarget({
            bookKey: item.bookKey,
            kind: "web",
            providerId: parsed.providerId,
            novelId: parsed.novelId,
            folderTitles: [],
          });
        } else if (parsed.kind === "wenku") {
          addTarget({
            bookKey: item.bookKey,
            kind: "wenku",
            wenkuId: parsed.wenkuId,
            folderTitles: [],
          });
        }
      }
    } else if (job.scope === "book" && job.targetId) {
      const parsed = parseBookKey(job.targetId);
      if (parsed?.kind === job.lane && parsed.kind === "web") {
        addTarget({
          bookKey: job.targetId,
          kind: "web",
          providerId: parsed.providerId,
          novelId: parsed.novelId,
          folderTitles: [],
        });
      } else if (parsed?.kind === job.lane && parsed.kind === "wenku") {
        addTarget({
          bookKey: job.targetId,
          kind: "wenku",
          wenkuId: parsed.wenkuId,
          folderTitles: [],
        });
      }
    }

    if (job.scope === "full") {
      if (job.lane === "web") {
        for (const key of this.libraryDb.getAllBookKeysByKind("web")) {
          const parsed = parseBookKey(key);
          if (parsed?.kind !== "web") continue;
          addTarget({
            bookKey: key,
            kind: "web",
            providerId: parsed.providerId,
            novelId: parsed.novelId,
            folderTitles: [],
          });
        }
      } else {
        for (const key of this.libraryDb.getAllBookKeysByKind("wenku")) {
          const parsed = parseBookKey(key);
          if (parsed?.kind !== "wenku") continue;
          addTarget({
            bookKey: key,
            kind: "wenku",
            wenkuId: parsed.wenkuId,
            folderTitles: [],
          });
        }
      }
    }

    for (const target of targets) {
      target.folderTitles = context.folderTitlesByBook.get(target.bookKey) ?? [];
    }
    job.booksTotal = targets.length;
    this.setPhase(job, job.lane === "web" ? "syncing_web" : "syncing_wenku");

    const runtime = this.getLane(job.lane);
    const runBook = (
      target: SyncTarget,
      mode: SyncMode,
    ): Promise<BookOutcome> =>
      target.kind === "web"
        ? this.processWebBook(job, target, mode, context, signal)
        : this.processWenkuBook(job, target, mode, context, signal);

    let consecutiveBookFailures = 0;
    let circuitTripped = false;
    const workerWakeups: Array<() => void> = [];
    const wakeWorkers = (): void => {
      const waiters = workerWakeups.splice(0);
      for (const resolve of waiters) resolve();
    };

    const tripCircuitBreaker = async (): Promise<never> => {
      await this.drainAutoRetryQueueToManual(job, runtime);
      this.appendLog(job, "error", CIRCUIT_BREAKER_MESSAGE, {
        code: "CIRCUIT_BREAKER",
      });
      throw new Error(CIRCUIT_BREAKER_MESSAGE);
    };

    const handleTarget = async (target: SyncTarget): Promise<void> => {
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);
      try {
        const outcome = await runBook(target, job.mode);
        if (outcome.kind === "success") {
          consecutiveBookFailures = 0;
          wakeWorkers();
          this.clearAutoRetryOnSuccess(runtime, target.bookKey);
          await this.clearManualRetryOnSuccess(job, target.bookKey);
        } else if (outcome.kind === "partial_failure") {
          this.upsertAutoRetryItem(
            job,
            runtime,
            target,
            outcome.code,
            outcome.message,
          );
        }
      } catch (err) {
        if (isAbortError(err) || signal.aborted || job.cancelRequested) {
          throw err;
        }
        const code = getErrorCode(err);
        if (
          code === "NSFW_AGE_RESTRICTED" ||
          code === "NSFW_ACCOUNT_TOO_YOUNG"
        ) {
          const message = `NSFW age restriction for ${target.bookKey}`;
          this.emitItemWarning(
            job,
            target.bookKey,
            "NSFW_ACCOUNT_TOO_YOUNG",
            message,
          );
          this.appendLog(job, "warn", message, {
            bookKey: target.bookKey,
            code: "NSFW_ACCOUNT_TOO_YOUNG",
          });
          return;
        }
        if (code === "NOT_FOUND") {
          const message = `Remote book not found (${target.bookKey}); skipped`;
          this.emitItemWarning(job, target.bookKey, "BOOK_FETCH_ERROR", message);
          this.appendLog(job, "warn", message, {
            bookKey: target.bookKey,
            code: "BOOK_FETCH_ERROR",
          });
          this.upsertAutoRetryItem(
            job,
            runtime,
            target,
            "NOT_FOUND",
            errorMessage(err),
          );
          return;
        }
        consecutiveBookFailures += 1;
        const message = errorMessage(err);
        this.appendLog(
          job,
          "warn",
          `Book sync failed for ${target.bookKey}: ${message}`,
          {
            bookKey: target.bookKey,
            code: "BOOK_FETCH_ERROR",
          },
        );
        this.emitItemWarning(job, target.bookKey, "BOOK_FETCH_ERROR", message);
        this.upsertAutoRetryItem(
          job,
          runtime,
          target,
          code ?? "BOOK_FETCH_ERROR",
          message,
        );
        if (consecutiveBookFailures >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitTripped = true;
          wakeWorkers();
        }
      } finally {
        job.booksChecked += 1;
        this.clearActiveBook(job, target.bookKey);
      }
    };

    const webConcurrency = job.lane === "web"
      ? await this.resolveWebConcurrency()
      : 1;
    if (job.lane === "web" && targets.length > 1 && webConcurrency > 1) {
      let cursor = 0;
      let activeWorkers = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (circuitTripped || signal.aborted || job.cancelRequested) break;
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          for (;;) {
            if (circuitTripped || signal.aborted || job.cancelRequested) {
              return;
            }
            if (cursor >= targets.length) return;
            if (consecutiveBookFailures > 0 && activeWorkers > 0) {
              const gate = new Promise<void>((resolve) => {
                workerWakeups.push(resolve);
              });
              try {
                await this.awaitAbortable(gate, signal);
              } catch (err) {
                wakeWorkers();
                throw err;
              }
              if (circuitTripped || signal.aborted || job.cancelRequested) {
                return;
              }
              continue;
            }
            const target = targets[cursor++];
            activeWorkers += 1;
            try {
              await handleTarget(target);
            } finally {
              activeWorkers -= 1;
              wakeWorkers();
            }
            break;
          }
        }
      };
      const workerCount = Math.min(webConcurrency, targets.length);
      const settled = await Promise.allSettled(
        Array.from({ length: workerCount }, () => worker()),
      );
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
      }
      if (circuitTripped) {
        await tripCircuitBreaker();
      }
    } else {
      for (const target of targets) {
        await handleTarget(target);
        if (circuitTripped) {
          await tripCircuitBreaker();
        }
      }
    }

    if (
      !job.cancelRequested && !signal.aborted &&
      runtime.autoRetryQueue.length > 0
    ) {
      this.setPhase(job, "retrying");
      await this.processAutoRetryQueue(job, runtime, context, signal);
    }
  }

  private async processAutoRetryQueue(
    job: EngineJob,
    runtime: LaneRuntime,
    context: JobContext,
    signal: AbortSignal,
  ): Promise<void> {
    while (runtime.autoRetryQueue.length > 0) {
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);

      let bestIndex = 0;
      let bestMs = Number.POSITIVE_INFINITY;
      for (let i = 0; i < runtime.autoRetryQueue.length; i++) {
        const at = Date.parse(runtime.autoRetryQueue[i].nextRetryAt);
        const ms = Number.isFinite(at) ? at : 0;
        if (ms < bestMs) {
          bestMs = ms;
          bestIndex = i;
        }
      }
      const item = runtime.autoRetryQueue[bestIndex];
      const targetMs = Date.parse(item.nextRetryAt);
      const waitMs = Number.isFinite(targetMs)
        ? Math.max(0, targetMs - this.nowDate().getTime())
        : 0;
      if (waitMs > 0) {
        await this.sleepAbortable(job, signal, waitMs);
      }
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);

      const currentIndex = runtime.autoRetryQueue.indexOf(item);
      if (currentIndex < 0) continue;

      let outcome: BookOutcome | null = null;
      let failureCode: string | null = null;
      let failureMessage: string | null = null;
      try {
        try {
          outcome = item.target.kind === "web"
            ? await this.processWebBook(
              job,
              item.target,
              item.mode,
              context,
              signal,
            )
            : await this.processWenkuBook(
              job,
              item.target,
              item.mode,
              context,
              signal,
            );
          if (outcome.kind === "partial_failure") {
            failureCode = outcome.code;
            failureMessage = outcome.message;
          }
        } catch (err) {
          if (isAbortError(err) || signal.aborted || job.cancelRequested) {
            throw err;
          }
          const code = getErrorCode(err);
          if (
            code === "NSFW_AGE_RESTRICTED" ||
            code === "NSFW_ACCOUNT_TOO_YOUNG"
          ) {
            const idx = runtime.autoRetryQueue.indexOf(item);
            if (idx >= 0) runtime.autoRetryQueue.splice(idx, 1);
            this.ensureSyncDb().deleteAutoRetry(item.bookKey);
            const message = `NSFW age restriction for ${item.target.bookKey}`;
            this.emitItemWarning(
              job,
              item.target.bookKey,
              "NSFW_ACCOUNT_TOO_YOUNG",
              message,
            );
            this.appendLog(job, "warn", message, {
              bookKey: item.target.bookKey,
              code: "NSFW_ACCOUNT_TOO_YOUNG",
            });
            this.emitRetryUpdated();
            continue;
          }
          failureCode = code ?? "BOOK_FETCH_ERROR";
          failureMessage = errorMessage(err);
        }
      } finally {
        this.clearActiveBook(job, item.bookKey);
      }

      if (
        outcome &&
        (outcome.kind === "success" ||
          outcome.kind === "skipped_disabled" ||
          outcome.kind === "nsfw_skipped")
      ) {
        const idx = runtime.autoRetryQueue.indexOf(item);
        if (idx >= 0) runtime.autoRetryQueue.splice(idx, 1);
        this.ensureSyncDb().deleteAutoRetry(item.bookKey);
        const manualRemoved = this.removeManualRetryEntry(item.bookKey);
        this.appendLog(
          job,
          "info",
          `Auto-retry succeeded for ${item.bookKey} (attempt ${item.attempt}/${item.maxAttempts})`,
          { bookKey: item.bookKey, code: "AUTO_RETRY_SUCCEEDED" },
        );
        if (manualRemoved) {
          await this.persistManualRetryQueue(job);
        }
        this.emitRetryUpdated();
        continue;
      }

      const code = failureCode ?? "BOOK_FETCH_ERROR";
      const message = failureMessage ??
        `Book sync failed for ${item.bookKey}`;
      if (item.attempt < item.maxAttempts) {
        item.attempt += 1;
        const delayMs = this.retryBackoffBaseMs *
          Math.pow(2, item.attempt - 1);
        item.nextRetryAt = new Date(
          this.nowDate().getTime() + delayMs,
        ).toISOString();
        item.lastErrorCode = code;
        item.lastErrorMessage = message;
        this.ensureSyncDb().upsertAutoRetry(this.toPersistedAutoRetryRow(item));
        this.appendLog(
          job,
          "warn",
          `Auto-retry failed for ${item.bookKey} (attempt ${item.attempt}/${item.maxAttempts}): ${message}`,
          { bookKey: item.bookKey, code },
        );
        this.emitRetryUpdated();
      } else {
        const idx = runtime.autoRetryQueue.indexOf(item);
        if (idx >= 0) runtime.autoRetryQueue.splice(idx, 1);
        this.upsertManualRetryItem(item, code, message);
        this.ensureSyncDb().deleteAutoRetry(item.bookKey);
        await this.persistManualRetryQueue(job);
        this.emitRetryUpdated();
        this.appendLog(
          job,
          "warn",
          `Auto-retry exhausted (${item.maxAttempts}/${item.maxAttempts}) for ${item.bookKey}; moved to manual retry queue`,
          { bookKey: item.bookKey, code },
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Shared book helpers
  // -------------------------------------------------------------------------

  private async hydrateFolders(titles: string[]): Promise<string[]> {
    const seenTitles = new Set<string>();
    const folderIds: string[] = [];
    for (const raw of titles) {
      const title = typeof raw === "string" ? raw.trim() : "";
      if (!title || seenTitles.has(title)) continue;
      seenTitles.add(title);
      const folder = await this.store.ensureFolderByTitle(title);
      if (folder && !folderIds.includes(folder.id)) {
        folderIds.push(folder.id);
      }
    }
    const folders = await this.store.readFolders();
    this.libraryDb.syncFolders(folders.folders);
    await this.trackFile(null, foldersPath(this.store.dataRoot), "folders");
    return folderIds;
  }

  private collectFolderTitlesForFirstIngest(
    target: SyncTarget,
    remoteFavored: unknown,
    context: JobContext,
  ): string[] {
    const titles = [...target.folderTitles];
    if (typeof remoteFavored === "string" && remoteFavored.trim().length > 0) {
      const mapped = context.favoredIdToTitle.get(remoteFavored);
      if (mapped) {
        titles.push(mapped);
      } else if (!context.favoredIds.has(remoteFavored)) {
        titles.push(remoteFavored);
      }
    }
    return titles;
  }

  private async trackFile(
    bookKey: string | null,
    absPath: string,
    kind: string,
  ): Promise<void> {
    try {
      const stat = await Deno.stat(absPath);
      if (!stat.isFile) return;
      this.libraryDb.upsertTrackedFile({
        relPath: toRelPath(this.store.dataRoot, absPath),
        kind,
        bookKey,
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtime?.getTime() ?? 0),
      });
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }

  private async fileExists(path: string): Promise<boolean> {
    if (!path) return false;
    try {
      const stat = await Deno.stat(path);
      return stat.isFile;
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        return false;
      }
      throw err;
    }
  }

  private coverExtension(contentType: string, url: string): string {
    const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
    switch (mime) {
      case "image/jpeg":
      case "image/jpg":
        return ".jpg";
      case "image/png":
        return ".png";
      case "image/webp":
        return ".webp";
      case "image/gif":
        return ".gif";
      case "image/avif":
        return ".avif";
      case "image/svg+xml":
        return ".svg";
      default:
        break;
    }
    try {
      const pathname = new URL(url, "https://novelia.invalid").pathname;
      const match = pathname.match(/\.(jpe?g|png|webp|gif|avif|svg)$/i);
      if (match) {
        const ext = match[1].toLowerCase();
        return ext === "jpeg" ? ".jpg" : `.${ext}`;
      }
    } catch {
      // fall through
    }
    return ".jpg";
  }

  private deriveWebVolumes(
    toc: WebNovelTocItem[],
    existingVolumes: BookVolumeMeta[] | null | undefined,
  ): {
    volumes: BookVolumeMeta[];
    chapterVolumes: Map<string, {
      volumeKey: string;
      volumeTitle: string;
      volumeTitleZh: string | null;
      volumeCover: string | null;
    }>;
  } {
    const existingList = Array.isArray(existingVolumes) ? existingVolumes : [];
    const normalized = (value: string | null | undefined): string =>
      typeof value === "string" ? value.trim() : "";
    const volumes: BookVolumeMeta[] = [];
    const chapterVolumes = new Map<string, {
      volumeKey: string;
      volumeTitle: string;
      volumeTitleZh: string | null;
      volumeCover: string | null;
    }>();
    let current: BookVolumeMeta | null = null;

    for (const item of toc) {
      const cid = nonEmptyString(item.chapterId);
      if (!cid) {
        const generatedKey = `vol-${
          String(volumes.length + 1).padStart(2, "0")
        }`;
        let matched = existingList.find((vol) =>
          vol.volumeKey === generatedKey
        );
        if (!matched) {
          const headingTitles = [
            normalized(item.titleJp),
            normalized(item.titleZh),
          ].filter((value) => value.length > 0);
          matched = existingList.find((vol) => {
            const metaTitles = [normalized(vol.title), normalized(vol.titleZh)]
              .filter((value) => value.length > 0);
            return metaTitles.some((title) => headingTitles.includes(title));
          });
        }
        const volumeKey = matched?.volumeKey?.trim()
          ? matched.volumeKey
          : generatedKey;
        const title = item.titleJp || item.titleZh || volumeKey;
        const volume: BookVolumeMeta = {
          volumeKey,
          title,
          titleZh: item.titleZh ?? null,
          coverFile: matched?.coverFile ?? null,
          chapterCount: 0,
        };
        volumes.push(volume);
        current = volume;
      } else if (current) {
        current.chapterCount = (current.chapterCount ?? 0) + 1;
        chapterVolumes.set(cid, {
          volumeKey: current.volumeKey,
          volumeTitle: current.title,
          volumeTitleZh: current.titleZh ?? null,
          volumeCover: current.coverFile ?? null,
        });
      }
    }

    return { volumes, chapterVolumes };
  }

  // -------------------------------------------------------------------------
  // Web novel 3-tier delta sync
  // -------------------------------------------------------------------------

  private async processWebBook(
    job: EngineJob,
    target: SyncTarget,
    mode: SyncMode,
    context: JobContext,
    signal: AbortSignal,
  ): Promise<BookOutcome> {
    const bookKey = target.bookKey;
    const providerId = target.providerId!;
    const novelId = target.novelId!;
    const existingMeta = await this.store.readWebMeta(providerId, novelId);

    if (
      job.scope !== "book" &&
      existingMeta &&
      existingMeta.autoSyncEnabled === false
    ) {
      this.appendLog(job, "info", `Skipped auto-sync disabled book ${bookKey}`, {
        bookKey,
        code: "AUTO_SYNC_DISABLED",
      });
      return { kind: "skipped_disabled" };
    }

    if (job.phase !== "retrying") {
      this.setPhase(job, "syncing_web");
    }

    const initialTitle = existingMeta?.titleZh || existingMeta?.titleJp ||
      target.outline?.titleZh || target.outline?.titleJp || bookKey;
    this.updateBookProgress(job, {
      bookKey,
      title: initialTitle,
      stage: "metadata",
      completedUnits: 0,
      totalUnits: 0,
    });

    // Tier 0: outline fast-skip.
    if (
      mode === "delta" &&
      existingMeta &&
      existingMeta.syncComplete === true &&
      target.outline
    ) {
      const wm = existingMeta.syncWatermark ?? blankWatermark();
      const outline = target.outline;
      if (
        outline.total === wm.total &&
        outline.jp === wm.jp &&
        outline.gpt === wm.gpt &&
        outline.sakura === wm.sakura &&
        (outline.updateAt ?? null) === wm.remoteUpdateAt
      ) {
        this.appendLog(job, "info", `Web book unchanged by outline: ${bookKey}`, {
          bookKey,
          code: "WEB_OUTLINE_UNCHANGED",
        });
        return { kind: "success" };
      }
    }

    // Tier 1: metadata.
    const remote = await this.guarded(job, signal, () =>
      this.client.getWebNovel(providerId, novelId, signal)
    );
    const nowIso = this.nowIso();
    const bookTitle = remote.titleZh || remote.titleJp || initialTitle;

    const tocByChapterId = new Map<string, RemoteWebNovelDto["toc"][number]>();
    const remoteTocChapterIds: string[] = [];
    for (const item of Array.isArray(remote.toc) ? remote.toc : []) {
      const cid = nonEmptyString(item?.chapterId);
      if (!cid) continue;
      if (!tocByChapterId.has(cid)) {
        tocByChapterId.set(cid, item);
        remoteTocChapterIds.push(cid);
      }
    }

    const newWatermark: WebSyncWatermark = {
      total: remoteTocChapterIds.length,
      jp: Number(remote.jp ?? 0),
      gpt: Number(remote.gpt ?? 0),
      sakura: Number(remote.sakura ?? 0),
      remoteUpdateAt: target.outline?.updateAt ?? remote.syncAt ?? null,
    };

    const oldWatermark = existingMeta?.syncWatermark ?? blankWatermark();
    const localBlobs = this.libraryDb.getWebChapterBlobs(bookKey);

    let skipTier2 = false;
    if (mode === "delta" && existingMeta?.syncComplete === true) {
      const allPresent = remoteTocChapterIds.every((cid) => localBlobs.has(cid));
      if (
        remoteTocChapterIds.length === oldWatermark.total &&
        newWatermark.jp === oldWatermark.jp &&
        newWatermark.gpt === oldWatermark.gpt &&
        newWatermark.sakura === oldWatermark.sakura &&
        newWatermark.remoteUpdateAt === oldWatermark.remoteUpdateAt &&
        allPresent
      ) {
        skipTier2 = true;
      }
    }

    // Immutable chapter seq assignment (only unseen chapterIds get new seq).
    const chapterSeqMap: Record<string, number> = {
      ...(existingMeta?.chapterSeqMap ?? {}),
    };
    let nextChapterSeq = existingMeta?.nextChapterSeq ?? 0;
    const toc: WebNovelTocItem[] = [];
    for (const item of Array.isArray(remote.toc) ? remote.toc : []) {
      const cid = nonEmptyString(item?.chapterId);
      if (cid && !(cid in chapterSeqMap)) {
        chapterSeqMap[cid] = nextChapterSeq;
        nextChapterSeq += 1;
      }
      toc.push({
        titleJp: item?.titleJp ?? "",
        titleZh: item?.titleZh ?? null,
        chapterId: cid,
        createAt: typeof item?.createAt === "number" ? item.createAt : null,
      });
    }

    const { volumes, chapterVolumes } = this.deriveWebVolumes(
      toc,
      existingMeta?.volumes ?? null,
    );

    // First-time-only folder hydration; never overwrite local user folders.
    let localFolders: string[];
    let foldersHydratedAt: string | null;
    if (existingMeta !== null) {
      localFolders = Array.isArray(existingMeta.localFolders)
        ? [...existingMeta.localFolders]
        : [];
      foldersHydratedAt = existingMeta.foldersHydratedAt ?? null;
    } else {
      const titles = this.collectFolderTitlesForFirstIngest(
        target,
        remote.favored,
        context,
      );
      localFolders = await this.hydrateFolders(titles);
      foldersHydratedAt = nowIso;
    }

    const autoSyncEnabled = existingMeta ? existingMeta.autoSyncEnabled : true;
    const addedAt = existingMeta?.addedAt ?? nowIso;

    let chaptersDownloaded = 0;
    let allSucceeded = true;
    let partialFailureCode: string | null = null;
    let partialFailureMessage: string | null = null;
    let lastCompletedUnits = 0;
    let lastTotalUnits = 0;
    const bookRevision = this.nextRevision(bookKey);
    const buildMeta = (success: boolean): WebNovelDiskMeta => ({
      schemaVersion: 1,
      bookKey,
      providerId,
      novelId,
      wenkuId: remote.wenkuId ?? existingMeta?.wenkuId ?? null,
      titleJp: remote.titleJp ?? existingMeta?.titleJp ?? "",
      titleZh: remote.titleZh ?? null,
      authors: Array.isArray(remote.authors)
        ? remote.authors.map((author): WebNovelAuthor => ({
          name: author?.name ?? "",
          link: author?.link ?? null,
        }))
        : [],
      type: remote.type ?? existingMeta?.type ?? "",
      attentions: Array.isArray(remote.attentions) ? remote.attentions : [],
      keywords: Array.isArray(remote.keywords) ? remote.keywords : [],
      introductionJp: remote.introductionJp ?? existingMeta?.introductionJp ?? "",
      introductionZh: remote.introductionZh ?? null,
      glossary: remote.glossary ?? {},
      toc,
      volumes,
      chapterSeqMap,
      nextChapterSeq,
      localFolders,
      foldersHydratedAt,
      autoSyncEnabled,
      syncComplete: success ? true : (existingMeta?.syncComplete ?? false),
      syncWatermark: success
        ? newWatermark
        : (existingMeta?.syncWatermark ?? blankWatermark()),
      addedAt,
      syncedAt: success ? nowIso : (existingMeta?.syncedAt ?? null),
      updatedAt: nowIso,
    });
    // Persist initial disk meta + DB row before flushing chapter packs so disk
    // SSOT and SQLite cache remain consistent & crash-resumable even if aborted
    // mid-book; syncComplete/syncWatermark are still committed last below.
    if (existingMeta === null || !this.libraryDb.getBookRow(bookKey)) {
      const initialMeta = buildMeta(false);
      await this.store.writeWebMeta(initialMeta);
      await this.trackFile(
        bookKey,
        webMetaPath(this.store.dataRoot, providerId, novelId),
        "web_meta",
      );
      this.libraryDb.upsertWebBookMeta(initialMeta, bookRevision);
    }

    if (!skipTier2) {
      const gptOutline = await this.guarded(job, signal, () =>
        this.client.getWebTranslateOutline(providerId, novelId, "gpt", signal)
      );
      const sakuraOutline = await this.guarded(job, signal, () =>
        this.client.getWebTranslateOutline(providerId, novelId, "sakura", signal)
      );
      const gptMap = buildWebTranslateOutlineMap(gptOutline);
      const sakuraMap = buildWebTranslateOutlineMap(sakuraOutline);
      const gptOutlinePresent = gptOutline !== null;
      const sakuraOutlinePresent = sakuraOutline !== null;

      const dirtyByPack = new Map<number, ChapterJsonlRecord[]>();
      let dirtyCount = 0;
      let lastFlushAt = this.nowDate().getTime();
      let packWriteChain: Promise<void> = Promise.resolve();
      const enqueuePackWrite = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = packWriteChain.then(fn, fn);
        packWriteChain = run.then(() => {}, () => {});
        return run;
      };

      const flushDirtyPacks = async (): Promise<void> => {
        if (dirtyByPack.size === 0) return;
        const entries = Array.from(dirtyByPack.entries()).sort((a, b) => a[0] - b[0]);
        for (const [packNo, records] of entries) {
          const packFile = packFilename(packNo);
          const packPath = webPackPath(
            this.store.dataRoot,
            providerId,
            novelId,
            packNo,
          );
          const lineIndices = await upsertWebPackRecords(
            this.store.dataRoot,
            packPath,
            records,
          );
          this.libraryDb.upsertWebPackBlobs(
            bookKey,
            packFile,
            lineIndices,
            bookRevision,
          );
          await this.trackFile(bookKey, packPath, "web_pack");
          dirtyByPack.delete(packNo);
          dirtyCount = Math.max(0, dirtyCount - records.length);
        }
        lastFlushAt = this.nowDate().getTime();
      };

      const blobState = new Map<string, { hasGpt: boolean; hasSakura: boolean }>();
      for (const [cid, blob] of localBlobs.entries()) {
        blobState.set(cid, { hasGpt: blob.hasGpt, hasSakura: blob.hasSakura });
      }

      const fetchChapter = async (
        cid: string,
      ): Promise<{ hasGpt: boolean; hasSakura: boolean } | null> => {
        let chapter: RemoteWebChapterDto;
        try {
          chapter = await this.guarded(job, signal, () =>
            this.client.getWebChapter(providerId, novelId, cid, signal)
          );
        } catch (err) {
          if (isAbortError(err) || signal.aborted) throw err;
          const code = getErrorCode(err);
          if (
            code === "NSFW_AGE_RESTRICTED" ||
            code === "NSFW_ACCOUNT_TOO_YOUNG"
          ) {
            throw err;
          }
          allSucceeded = false;
          const transient = code === "UPSTREAM_5XX" || code === "NETWORK";
          const outcomeCode = transient
            ? "CHAPTER_UPSTREAM_5XX"
            : (code ?? "CHAPTER_FETCH_FAILED");
          const message = `Failed to download chapter ${cid} of ${bookKey}: ${
            errorMessage(err)
          }`;
          if (partialFailureCode === null) {
            partialFailureCode = outcomeCode;
            partialFailureMessage = message;
          }
          const warningCode: SyncWarningCode = transient
            ? "CHAPTER_UPSTREAM_5XX"
            : "BOOK_FETCH_ERROR";
          this.appendLog(job, "warn", message, {
            bookKey,
            code: warningCode,
          });
          this.emitItemWarning(job, bookKey, warningCode, message);
          return null;
        }

        const seq = chapterSeqMap[cid] ??
          (chapterSeqMap[cid] = nextChapterSeq++);
        const tocItem = tocByChapterId.get(cid);
        const paragraphs = Array.isArray(chapter.paragraphs)
          ? chapter.paragraphs
          : [];
        const gptParagraphs = Array.isArray(chapter.gptParagraphs)
          ? chapter.gptParagraphs
          : null;
        const sakuraParagraphs = Array.isArray(chapter.sakuraParagraphs)
          ? chapter.sakuraParagraphs
          : null;
        const hasGpt = gptParagraphs !== null && gptParagraphs.length > 0;
        const hasSakura = sakuraParagraphs !== null &&
          sakuraParagraphs.length > 0;
        const previousBlob = localBlobs.get(cid);
        const gptGlossaryUuid = hasGpt
          ? gptMap.get(cid) ?? previousBlob?.gptGlossaryUuid ?? null
          : null;
        const sakuraGlossaryUuid = hasSakura
          ? sakuraMap.get(cid) ?? previousBlob?.sakuraGlossaryUuid ?? null
          : null;
        const titleJp = chapter.titleJp ?? tocItem?.titleJp ?? "";
        const titleZh = chapter.titleZh ?? tocItem?.titleZh ?? null;
        const updatedAt = this.nowIso();
        const contentHash = await sha256Hex(
          encoder.encode(
            JSON.stringify({
              chapterId: cid,
              titleJp,
              titleZh,
              paragraphs,
              gptParagraphs,
              sakuraParagraphs,
            }),
          ),
        );
        const volumeInfo = chapterVolumes.get(cid);
        const record: ChapterJsonlRecord = {
          v: 1,
          seq,
          chapterId: cid,
          lang: "ja",
          volumeKey: volumeInfo?.volumeKey ?? null,
          volumeTitle: volumeInfo?.volumeTitle ?? null,
          volumeTitleZh: volumeInfo?.volumeTitleZh ?? null,
          volumeCover: volumeInfo?.volumeCover ?? null,
          titleJp,
          titleZh,
          paragraphs,
          gptParagraphs,
          sakuraParagraphs,
          gptGlossaryUuid,
          sakuraGlossaryUuid,
          primaryUtf8Bytes: computePrimaryUtf8Bytes({
            paragraphs,
            gptParagraphs,
            sakuraParagraphs,
          }),
          createAt: typeof tocItem?.createAt === "number" ? tocItem.createAt : null,
          updatedAt,
          contentHash,
        };

        const packNo = Math.floor(seq / WEB_PACK_MAX_CHAPTERS);
        return await enqueuePackWrite(async () => {
          if (dirtyByPack.size >= 4 && !dirtyByPack.has(packNo)) {
            await flushDirtyPacks();
          }
          let records = dirtyByPack.get(packNo);
          if (!records) {
            records = [];
            dirtyByPack.set(packNo, records);
          }
          records.push(record);
          dirtyCount += 1;
          chaptersDownloaded += 1;
          blobState.set(cid, { hasGpt, hasSakura });

          const elapsed = this.nowDate().getTime() - lastFlushAt;
          if (
            dirtyCount >= this.flushChapterBatchSize ||
            elapsed >= this.flushIntervalMs
          ) {
            await flushDirtyPacks();
          }
          return { hasGpt, hasSakura };
        });
      };

      const webConcurrency = await this.resolveWebConcurrency();
      const runChapterBatch = async (
        cids: readonly string[],
        concurrency: number,
        onResult?: (
          result: { hasGpt: boolean; hasSakura: boolean } | null,
          cid: string,
        ) => void,
      ): Promise<void> => {
        if (cids.length === 0) return;
        const workerCount = Math.min(
          Math.max(1, Math.trunc(concurrency)),
          cids.length,
        );
        let cursor = 0;
        let hasError = false;
        let firstError: unknown = null;
        const recordError = (err: unknown): void => {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        };
        const worker = async (): Promise<void> => {
          try {
            for (;;) {
              if (hasError) break;
              await this.waitIfPaused(job, signal);
              this.throwIfAborted(signal);
              if (hasError) break;
              if (cursor >= cids.length) break;
              const cid = cids[cursor++];
              const result = await fetchChapter(cid);
              if (onResult) onResult(result, cid);
            }
          } catch (err) {
            recordError(err);
          }
        };
        await Promise.allSettled(
          Array.from({ length: workerCount }, () => worker()),
        );
        if (hasError) throw firstError;
      };

      if (mode === "force_full") {
        lastTotalUnits = remoteTocChapterIds.length;
        let done = 0;
        await this.waitIfPaused(job, signal);
        this.throwIfAborted(signal);
        this.updateBookProgress(job, {
          bookKey,
          title: bookTitle,
          stage: "chapters",
          completedUnits: 0,
          totalUnits: lastTotalUnits,
        });
        await runChapterBatch(
          remoteTocChapterIds,
          webConcurrency,
          () => {
            done += 1;
            lastCompletedUnits = done;
            this.updateBookProgress(job, {
              bookKey,
              title: bookTitle,
              stage: "chapters",
              completedUnits: done,
              totalUnits: lastTotalUnits,
            });
          },
        );
        await enqueuePackWrite(flushDirtyPacks);
      } else if (gptOutlinePresent || sakuraOutlinePresent) {
        const toFetch: string[] = [];
        for (const cid of remoteTocChapterIds) {
          const local = localBlobs.get(cid) ?? null;
          if (!local) {
            toFetch.push(cid);
            continue;
          }
          const remoteGptUuid = gptMap.get(cid) ?? null;
          const remoteSakuraUuid = sakuraMap.get(cid) ?? null;
          const remoteHasGpt = remoteGptUuid !== null;
          const remoteHasSakura = remoteSakuraUuid !== null;
          let shouldFetch = false;
          if (gptOutlinePresent && remoteHasGpt && !local.hasGpt) {
            shouldFetch = true;
          } else if (sakuraOutlinePresent && remoteHasSakura && !local.hasSakura) {
            shouldFetch = true;
          } else if (
            remoteHasGpt &&
            local.gptGlossaryUuid &&
            remoteGptUuid !== local.gptGlossaryUuid
          ) {
            shouldFetch = true;
          } else if (
            remoteHasSakura &&
            local.sakuraGlossaryUuid &&
            remoteSakuraUuid !== local.sakuraGlossaryUuid
          ) {
            shouldFetch = true;
          } else if (
            mode === "check_retranslations" &&
            ((remoteHasGpt && remoteGptUuid !== local.gptGlossaryUuid) ||
              (remoteHasSakura && remoteSakuraUuid !== local.sakuraGlossaryUuid))
          ) {
            shouldFetch = true;
          }
          if (shouldFetch) toFetch.push(cid);
        }
        lastTotalUnits = toFetch.length;
        let done = 0;
        if (toFetch.length > 0) {
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: 0,
            totalUnits: lastTotalUnits,
          });
        }
        await runChapterBatch(toFetch, webConcurrency, () => {
          done += 1;
          lastCompletedUnits = done;
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
        });
        await enqueuePackWrite(flushDirtyPacks);
      } else if (mode === "check_retranslations") {
        const toFetch = [...remoteTocChapterIds];
        lastTotalUnits = toFetch.length;
        let done = 0;
        if (toFetch.length > 0) {
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: 0,
            totalUnits: lastTotalUnits,
          });
        }
        await runChapterBatch(toFetch, webConcurrency, () => {
          done += 1;
          lastCompletedUnits = done;
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
        });
        await enqueuePackWrite(flushDirtyPacks);
      } else {
        // Frontier fallback (both translate outlines unavailable).
        let localGptCount = 0;
        let localSakuraCount = 0;
        for (const blob of localBlobs.values()) {
          if (blob.hasGpt) localGptCount += 1;
          if (blob.hasSakura) localSakuraCount += 1;
        }
        let gptDeficit = Math.max(0, newWatermark.gpt - localGptCount);
        let sakuraDeficit = Math.max(0, newWatermark.sakura - localSakuraCount);
        const attempted = new Set<string>();
        const initialMissing = remoteTocChapterIds.filter((cid) => !localBlobs.has(cid));
        lastTotalUnits = remoteTocChapterIds.length;
        let done = 0;
        for (const cid of initialMissing) attempted.add(cid);
        if (initialMissing.length > 0) {
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: 0,
            totalUnits: lastTotalUnits,
          });
        }

        await runChapterBatch(
          initialMissing,
          webConcurrency,
          (result) => {
            done += 1;
            lastCompletedUnits = done;
            this.updateBookProgress(job, {
              bookKey,
              title: bookTitle,
              stage: "chapters",
              completedUnits: done,
              totalUnits: lastTotalUnits,
            });
            if (result) {
              if (result.hasGpt && gptDeficit > 0) gptDeficit -= 1;
              if (result.hasSakura && sakuraDeficit > 0) sakuraDeficit -= 1;
            }
          },
        );

        while (gptDeficit > 0 || sakuraDeficit > 0) {
          let nextCid: string | null = null;
          for (const cid of remoteTocChapterIds) {
            if (attempted.has(cid)) continue;
            const state = blobState.get(cid);
            if (!state) continue;
            if (
              (gptDeficit > 0 && !state.hasGpt) ||
              (sakuraDeficit > 0 && !state.hasSakura)
            ) {
              nextCid = cid;
              break;
            }
          }
          if (!nextCid) break;
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
          attempted.add(nextCid);
          const prevState = blobState.get(nextCid);
          const result = await fetchChapter(nextCid);
          done += 1;
          lastCompletedUnits = done;
          if (result) {
            if (result.hasGpt && !prevState?.hasGpt && gptDeficit > 0) {
              gptDeficit -= 1;
            }
            if (result.hasSakura && !prevState?.hasSakura && sakuraDeficit > 0) {
              sakuraDeficit -= 1;
            }
          }
        }
        await enqueuePackWrite(flushDirtyPacks);
      }
    }

    this.throwIfAborted(signal);
    const success = allSucceeded && !signal.aborted;
    const meta = buildMeta(success);

    await this.store.writeWebMeta(meta);
    await this.trackFile(
      bookKey,
      webMetaPath(this.store.dataRoot, providerId, novelId),
      "web_meta",
    );
    this.libraryDb.upsertWebBookMeta(meta, bookRevision);

    if (chaptersDownloaded > 0) {
      this.searchDb.invalidateBook(bookKey);
      this.events.publish({
        type: "sync.book_updated",
        ts: this.nowIso(),
        bookKey,
        chaptersAdded: chaptersDownloaded,
        volumesUpdated: 0,
      });
    }
    if (chaptersDownloaded > 0 || existingMeta === null) {
      job.booksUpdated += 1;
    }
    job.chaptersDownloaded += chaptersDownloaded;

    await this.hydrateWebProgressOnce(bookKey, remote, remoteTocChapterIds);

    this.updateBookProgress(job, {
      bookKey,
      title: bookTitle,
      stage: skipTier2 ? "metadata" : "chapters",
      completedUnits: skipTier2 ? 0 : lastCompletedUnits,
      totalUnits: skipTier2 ? 0 : lastTotalUnits,
    }, true);

    if (!success && partialFailureCode) {
      return {
        kind: "partial_failure",
        code: partialFailureCode,
        message: partialFailureMessage ??
          `Partial chapter failure for ${bookKey}`,
      };
    }
    return { kind: "success" };
  }

  private async hydrateWebProgressOnce(
    bookKey: string,
    remote: RemoteWebNovelDto,
    remoteTocChapterIds: string[],
  ): Promise<void> {
    const lastReadChapterId = nonEmptyString(remote.lastReadChapterId);
    if (!lastReadChapterId) return;
    const sectionIndex = remoteTocChapterIds.indexOf(lastReadChapterId);
    if (sectionIndex < 0) return;

    const tocItem = (remote.toc ?? []).find(
      (item) => item?.chapterId === lastReadChapterId,
    );
    const title = tocItem?.titleZh || tocItem?.titleJp || lastReadChapterId;
    const fraction = remoteTocChapterIds.length > 0
      ? sectionIndex / remoteTocChapterIds.length
      : 0;
    const nowIso = this.nowIso();
    const progress: ReadingProgress = {
      schemaVersion: 1,
      bookKey,
      source: "novelia-hydrated",
      volumeKey: null,
      volumeMergeRev: null,
      sectionIndex,
      chapterId: lastReadChapterId,
      pairIndex: null,
      cfi: null,
      fraction,
      displayLabel: title,
      lastReadAt: nowIso,
      updatedAt: nowIso,
      noveliaHydratedAt: nowIso,
      noveliaLastReadChapterId: lastReadChapterId,
    };
    const wrote = await this.store.hydrateProgressOnce(progress);
    if (!wrote) return;
    this.libraryDb.upsertProgress(progress);
    await this.trackFile(
      bookKey,
      progressPath(this.store.dataRoot, bookKey),
      "progress",
    );
  }

  // -------------------------------------------------------------------------
  // Wenku novel volume delta + Plan-A merge
  // -------------------------------------------------------------------------

  private wenkuOutlineGlossaryDiffersFromRecords(
    records: ChapterJsonlRecord[],
    outline: RemoteWenkuTranslateTaskDto,
    translator: "gpt" | "sakura",
  ): boolean {
    const toc = Array.isArray(outline.toc) ? outline.toc : [];
    if (toc.length === 0) return false;
    const top = nonEmptyString(outline.glossaryUuid);
    const resolveRemoteId = (entry: any): string | null => {
      const id = nonEmptyString(entry?.glossaryId) ??
        nonEmptyString(entry?.glossaryUuid);
      if (id !== null) return id;
      const explicit = entry?.glossaryId !== undefined ||
        entry?.glossaryUuid !== undefined;
      return explicit ? null : top;
    };
    const hasAnyRemoteId = toc.some((entry) => resolveRemoteId(entry) !== null);
    if (records.length === 0) return hasAnyRemoteId;
    const chapters: Record<string, any> = {};
    for (const record of records) {
      if (!record || typeof record.chapterId !== "string") continue;
      chapters[record.chapterId] = {
        chapterId: record.chapterId,
        gptGlossaryId: record.gptGlossaryUuid ?? null,
        sakuraGlossaryId: record.sakuraGlossaryUuid ?? null,
      };
    }
    return this.wenkuOutlineGlossaryDiffers(
      { chapters } as unknown as NoveliaEpubMergeManifest,
      outline,
      translator,
    );
  }

  private async loadExistingVolumeAssets(
    dataRoot: string,
    wenkuId: string,
    volumeKey: string,
  ): Promise<Map<string, Uint8Array>> {
    const assets = new Map<string, Uint8Array>();
    const dir = wenkuVolumeAssetsDir(dataRoot, wenkuId, volumeKey);
    const safeSeg = safePathSegment(volumeKey);
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const entry of Deno.readDir(dir)) {
        entries.push(entry);
      }
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        return assets;
      }
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isFile) continue;
      try {
        const bytes = await Deno.readFile(join(dir, entry.name));
        assets.set(`volumes/${safeSeg}.assets/${entry.name}`, bytes);
      } catch (err) {
        if (
          err instanceof Deno.errors.NotFound ||
          err instanceof Deno.errors.NotADirectory
        ) {
          continue;
        }
        throw err;
      }
    }
    return assets;
  }

  private wenkuOutlineGlossaryDiffers(
    embedded: NoveliaEpubMergeManifest | null,
    outline: RemoteWenkuTranslateTaskDto,
    translator: "gpt" | "sakura",
  ): boolean {
    const toc = Array.isArray(outline.toc) ? outline.toc : [];
    if (toc.length === 0) return false;
    const top = nonEmptyString(outline.glossaryUuid);
    const resolveRemoteId = (entry: any): string | null => {
      const id = nonEmptyString(entry?.glossaryId) ??
        nonEmptyString(entry?.glossaryUuid);
      if (id !== null) return id;
      const explicit = entry?.glossaryId !== undefined ||
        entry?.glossaryUuid !== undefined;
      return explicit ? null : top;
    };
    const hasAnyRemoteId = toc.some((entry) => resolveRemoteId(entry) !== null);
    if (!embedded || !embedded.chapters || typeof embedded.chapters !== "object") {
      return hasAnyRemoteId;
    }
    const chapters = embedded.chapters as Record<string, any>;
    const values = Object.values(chapters);
    for (const entry of toc) {
      const remoteId = resolveRemoteId(entry);
      if (remoteId === null) continue;
      const chapterId = nonEmptyString(entry.chapterId);
      if (!chapterId) continue;
      const info = findEmbeddedManifestChapter(chapters, values, chapterId);
      const embeddedId = info
        ? nonEmptyString(
          translator === "gpt" ? info.gptGlossaryId : info.sakuraGlossaryId,
        )
        : null;
      if (!info || embeddedId !== remoteId) return true;
    }
    return false;
  }

  private async fetchWenkuOutlineBestEffort(
    job: EngineJob,
    signal: AbortSignal,
    wenkuId: string,
    volumeId: string,
    translator: "gpt" | "sakura",
    bookKey: string,
  ): Promise<RemoteWenkuTranslateTaskDto | null> {
    try {
      return await this.guarded(job, signal, () =>
        this.client.getWenkuTranslateOutline(wenkuId, volumeId, translator, signal)
      );
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      this.appendLog(
        job,
        "warn",
        `Failed to fetch Wenku ${translator} outline for ${volumeId}: ${
          errorMessage(err)
        }`,
        { bookKey, code: "OUTLINE_FETCH_FAILED" },
      );
      return null;
    }
  }

  private async processWenkuBook(
    job: EngineJob,
    target: SyncTarget,
    mode: SyncMode,
    context: JobContext,
    signal: AbortSignal,
  ): Promise<BookOutcome> {
    const bookKey = target.bookKey;
    const wenkuId = target.wenkuId!;
    const existingMeta = await this.store.readWenkuMeta(wenkuId);

    if (
      job.scope !== "book" &&
      existingMeta &&
      existingMeta.autoSyncEnabled === false
    ) {
      this.appendLog(job, "info", `Skipped auto-sync disabled book ${bookKey}`, {
        bookKey,
        code: "AUTO_SYNC_DISABLED",
      });
      return { kind: "skipped_disabled" };
    }

    if (job.phase !== "retrying") {
      this.setPhase(job, "syncing_wenku");
    }
    const initialTitle = existingMeta?.titleZh || existingMeta?.title || bookKey;
    this.updateBookProgress(job, {
      bookKey,
      title: initialTitle,
      stage: "metadata",
      completedUnits: 0,
      totalUnits: 0,
    });

    const remote: RemoteWenkuNovelDto = await this.guarded(job, signal, () =>
      this.client.getWenkuNovel(wenkuId, signal)
    );
    const nowIso = this.nowIso();
    const bookTitle = remote.titleZh || remote.title || initialTitle;
    const dataRoot = this.store.dataRoot;
    const bookDir = wenkuBookDir(dataRoot, wenkuId);

    let localFolders: string[];
    let foldersHydratedAt: string | null;
    if (existingMeta !== null) {
      localFolders = Array.isArray(existingMeta.localFolders)
        ? [...existingMeta.localFolders]
        : [];
      foldersHydratedAt = existingMeta.foldersHydratedAt ?? null;
    } else {
      const titles = this.collectFolderTitlesForFirstIngest(
        target,
        remote.favored,
        context,
      );
      localFolders = await this.hydrateFolders(titles);
      foldersHydratedAt = nowIso;
    }
    const autoSyncEnabled = existingMeta ? existingMeta.autoSyncEnabled : true;
    const addedAt = existingMeta?.addedAt ?? nowIso;

    const volumeJp = Array.isArray(remote.volumeJp) ? remote.volumeJp : [];
    const usedVolumeKeys = new Set<string>();
    const volumePlans = volumeJp.map((vol) => {
      const isEpub = /\.epub$/i.test(vol.volumeId);
      const sourceFormat: "epub" | "txt" = isEpub ? "epub" : "txt";
      const legacyFormat: WenkuVolumeFormat = isEpub ? "epub" : "jsonl";
      const stripped = vol.volumeId.replace(/\.(epub|txt)$/i, "");
      let volumeKey = stripped.length > 0 ? safePathSegment(stripped) : "";
      if (!volumeKey) volumeKey = safePathSegment(vol.volumeId);
      if (usedVolumeKeys.has(volumeKey)) {
        let candidate = `${volumeKey}_${legacyFormat}`;
        let suffix = 2;
        while (usedVolumeKeys.has(candidate)) {
          candidate = `${volumeKey}_${legacyFormat}_${suffix++}`;
        }
        volumeKey = candidate;
      }
      usedVolumeKeys.add(volumeKey);
      return { vol, volumeKey, sourceFormat };
    });

    // Series cover (best-effort).
    let coverFile: string | null = existingMeta?.coverFile ?? null;
    let coverUrl: string | null = remote.cover ?? existingMeta?.coverUrl ?? null;
    const remoteCoverUrl = nonEmptyString(remote.cover);
    if (remoteCoverUrl) {
      coverUrl = remoteCoverUrl;
      const existingCoverAbs = coverFile ? join(bookDir, coverFile) : "";
      const needsCover = existingMeta?.coverUrl !== remoteCoverUrl ||
        !coverFile || !(await this.fileExists(existingCoverAbs));
      if (needsCover) {
        try {
          const download = await this.guarded(job, signal, () =>
            this.client.downloadCover(remoteCoverUrl, signal)
          );
          const ext = this.coverExtension(
            download.contentType,
            remoteCoverUrl,
          );
          coverFile = `cover${ext}`;
          const absPath = join(bookDir, coverFile);
          await atomicWriteBytes(dataRoot, absPath, download.bytes);
          await this.trackFile(bookKey, absPath, "cover");
        } catch (err) {
          if (isAbortError(err) || signal.aborted) throw err;
          this.appendLog(
            job,
            "warn",
            `Failed to download series cover for ${bookKey}: ${errorMessage(err)}`,
            { bookKey, code: "COVER_DOWNLOAD_FAILED" },
          );
        }
      }
    }

    // Bib volumes; per-volume covers are resolved in canonical JSONL volume
    // processing (embedded EPUB cover first, then best-effort bib URL fetch).
    const remoteBibs = Array.isArray(remote.volumes) ? remote.volumes : [];
    const bibVolumes: WenkuVolumeBibMeta[] = [];
    for (let i = 0; i < remoteBibs.length; i++) {
      const bib = remoteBibs[i];
      const previousBib = existingMeta?.bibVolumes?.[i] ?? null;
      bibVolumes.push({
        asin: bib?.asin,
        title: bib?.title ?? "",
        titleZh: bib?.titleZh ?? null,
        cover: bib?.cover ?? previousBib?.cover ?? null,
        coverFile: previousBib?.coverFile ?? null,
        publisher: bib?.publisher ?? null,
        imprint: bib?.imprint ?? null,
        publishAt: bib?.publishAt ?? null,
      });
    }

    const remoteVolumes: WenkuRemoteVolumeStatus[] = [];
    let volumesUpdated = 0;
    let partialFailureCode: string | null = null;
    let partialFailureMessage: string | null = null;
    const bookRevision = this.nextRevision(bookKey);
    const buildWenkuMeta = (): WenkuNovelDiskMeta => ({
      schemaVersion: 1,
      bookKey,
      wenkuId,
      title: remote.title ?? existingMeta?.title ?? "",
      titleZh: remote.titleZh ?? null,
      coverUrl,
      coverFile,
      authors: Array.isArray(remote.authors) ? remote.authors : [],
      artists: Array.isArray(remote.artists) ? remote.artists : [],
      keywords: Array.isArray(remote.keywords) ? remote.keywords : [],
      publisher: remote.publisher ?? null,
      imprint: remote.imprint ?? null,
      latestPublishAt: remote.latestPublishAt ?? null,
      level: remote.level ?? "",
      introduction: remote.introduction ?? "",
      webIds: Array.isArray(remote.webIds) ? remote.webIds : [],
      glossary: remote.glossary ?? {},
      bibVolumes,
      remoteVolumes: [...remoteVolumes],
      localFolders,
      foldersHydratedAt,
      autoSyncEnabled,
      addedAt,
      syncedAt: this.nowIso(),
      updatedAt: this.nowIso(),
    });
    if (existingMeta === null || !this.libraryDb.getBookRow(bookKey)) {
      const initialMeta = buildWenkuMeta();
      await this.store.writeWenkuMeta(initialMeta);
      await this.trackFile(
        bookKey,
        wenkuMetaPath(dataRoot, wenkuId),
        "wenku_meta",
      );
      this.libraryDb.upsertWenkuBookMeta(initialMeta, null, bookRevision);
    }

    for (let i = 0; i < volumePlans.length; i++) {
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);
      const plan = volumePlans[i];
      const vol = plan.vol;
      const volumeKey = plan.volumeKey;
      const sourceFormat = plan.sourceFormat;
      const safeSeg = safePathSegment(volumeKey);
      const bib = bibVolumes[i] ?? null;
      const volTitle = bib?.title && bib.title.trim().length > 0
        ? bib.title
        : volumeKey;
      const volTitleZh = bib?.titleZh ?? null;
      const format: WenkuVolumeFormat = "jsonl";

      try {
        if (vol.gpt === 0 && vol.sakura === 0) {
          remoteVolumes.push({
            volumeId: vol.volumeId,
            volumeKey,
            total: vol.total,
            gpt: 0,
            sakura: 0,
            format,
            status: "untranslated_remote_only",
          });
          this.appendLog(
            job,
            "info",
            `Wenku volume ${vol.volumeId} has 0 GPT / 0 Sakura translations; skipped`,
            { bookKey, code: "WENKU_UNTRANSLATED_0_0" },
          );
          continue;
        }

        const filePath = wenkuVolumeFilePath(
          dataRoot,
          wenkuId,
          volumeKey,
          "jsonl",
        );
        const legacyEpubPath = wenkuVolumeFilePath(
          dataRoot,
          wenkuId,
          volumeKey,
          "epub",
        );
        const sidecarPath = wenkuVolumeMetaPath(dataRoot, wenkuId, volumeKey);
        const existingSidecar = await this.store.readWenkuVolumeSidecar(
          wenkuId,
          volumeKey,
        );
        const volumeExists = await this.fileExists(filePath);
        const sidecarValid = !!existingSidecar &&
          existingSidecar.format === "jsonl" &&
          (existingSidecar.sourceFormat === undefined ||
            existingSidecar.sourceFormat === sourceFormat) &&
          existingSidecar.volumeKey === volumeKey &&
          !!existingSidecar.sourceCounts &&
          typeof existingSidecar.sourceCounts === "object";

        let needGpt = false;
        let needSakura = false;
        let gptOutline: RemoteWenkuTranslateTaskDto | null = null;
        let sakuraOutline: RemoteWenkuTranslateTaskDto | null = null;
        let gptOutlineAttempted = false;
        let sakuraOutlineAttempted = false;
        let existingRecords: ChapterJsonlRecord[] = [];
        let existingAssets = new Map<string, Uint8Array>();

        if (volumeExists) {
          try {
            const entries = await readJsonlWithOffsets(filePath);
            existingRecords = entries.map((entry) => entry.record);
          } catch {
            existingRecords = [];
          }
          if (sourceFormat === "epub") {
            existingAssets = await this.loadExistingVolumeAssets(
              dataRoot,
              wenkuId,
              volumeKey,
            );
          }
        }

        if (mode === "force_full" || !sidecarValid || !volumeExists) {
          needGpt = vol.gpt > 0;
          needSakura = vol.sakura > 0;
        } else {
          needGpt = vol.gpt > 0 &&
            vol.gpt !== existingSidecar!.sourceCounts.gpt;
          needSakura = vol.sakura > 0 &&
            vol.sakura !== existingSidecar!.sourceCounts.sakura;
          if (mode === "check_retranslations") {
            if (vol.gpt > 0) {
              gptOutlineAttempted = true;
              gptOutline = await this.fetchWenkuOutlineBestEffort(
                job,
                signal,
                wenkuId,
                vol.volumeId,
                "gpt",
                bookKey,
              );
              if (
                gptOutline &&
                this.wenkuOutlineGlossaryDiffersFromRecords(
                  existingRecords,
                  gptOutline,
                  "gpt",
                )
              ) {
                needGpt = true;
              }
            }
            if (vol.sakura > 0) {
              sakuraOutlineAttempted = true;
              sakuraOutline = await this.fetchWenkuOutlineBestEffort(
                job,
                signal,
                wenkuId,
                vol.volumeId,
                "sakura",
                bookKey,
              );
              if (
                sakuraOutline &&
                this.wenkuOutlineGlossaryDiffersFromRecords(
                  existingRecords,
                  sakuraOutline,
                  "sakura",
                )
              ) {
                needSakura = true;
              }
            }
          }
        }

        if (!needGpt && !needSakura) {
          remoteVolumes.push({
            volumeId: vol.volumeId,
            volumeKey,
            total: vol.total,
            gpt: vol.gpt,
            sakura: vol.sakura,
            format,
            status: "ready",
          });
          continue;
        }

        let gptBytes: Uint8Array | null = null;
        let sakuraBytes: Uint8Array | null = null;
        const totalVols = volumeJp.length;

        if (needGpt) {
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "downloading_gpt",
            completedUnits: i,
            totalUnits: totalVols,
          });
          gptBytes = await this.guarded(job, signal, () =>
            this.client.downloadWenkuVolumeStream(
              wenkuId,
              vol.volumeId,
              "gpt",
              signal,
            )
          );
        }
        if (needSakura) {
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "downloading_sakura",
            completedUnits: i,
            totalUnits: totalVols,
          });
          sakuraBytes = await this.guarded(job, signal, () =>
            this.client.downloadWenkuVolumeStream(
              wenkuId,
              vol.volumeId,
              "sakura",
              signal,
            )
          );
        }

        if (needGpt && !gptOutlineAttempted) {
          gptOutlineAttempted = true;
          gptOutline = await this.fetchWenkuOutlineBestEffort(
            job,
            signal,
            wenkuId,
            vol.volumeId,
            "gpt",
            bookKey,
          );
        }
        if (needSakura && !sakuraOutlineAttempted) {
          sakuraOutlineAttempted = true;
          sakuraOutline = await this.fetchWenkuOutlineBestEffort(
            job,
            signal,
            wenkuId,
            vol.volumeId,
            "sakura",
            bookKey,
          );
        }

        const gptMap = buildWenkuOutlineGlossaryMap(gptOutline);
        const sakuraMap = buildWenkuOutlineGlossaryMap(sakuraOutline);
        this.updateBookProgress(job, {
          bookKey,
          title: bookTitle,
          stage: "merging_volume",
          completedUnits: i,
          totalUnits: totalVols,
        });

        if (sourceFormat === "epub") {
          let volumeCoverRel: string | null = bib?.coverFile ??
            existingSidecar?.coverFile ?? null;
          if (volumeCoverRel) {
            const exists = volumeCoverRel.startsWith("volumes/") &&
              await this.fileExists(join(bookDir, volumeCoverRel));
            if (!exists) volumeCoverRel = null;
          }
          const result = convertWenkuEpubToJsonl({
            novelId: wenkuId,
            volumeId: vol.volumeId,
            volumeKey,
            volumeTitle: bib?.title ?? vol.volumeId,
            volumeTitleZh: bib?.titleZh ?? null,
            gptEpubBytes: gptBytes,
            sakuraEpubBytes: sakuraBytes,
            existingRecords,
            existingAssets,
            gptTranslatedChapters: gptMap,
            sakuraTranslatedChapters: sakuraMap,
            nowIso: this.nowIso(),
          });

          let coverRelPath: string | null = volumeCoverRel;
          if (result.cover) {
            const coverAbs = wenkuVolumeCoverPath(
              dataRoot,
              wenkuId,
              volumeKey,
              result.cover.ext,
            );
            await atomicWriteBytes(dataRoot, coverAbs, result.cover.bytes);
            await this.trackFile(bookKey, coverAbs, "wenku_volume_cover");
            coverRelPath = `volumes/${safeSeg}.cover.${result.cover.ext}`;
          }
          if (!coverRelPath) {
            const recordCover = result.records.find((rec) =>
              typeof rec.volumeCover === "string" && rec.volumeCover.length > 0
            )?.volumeCover ?? null;
            if (
              recordCover && recordCover.startsWith("volumes/") &&
              (await this.fileExists(join(bookDir, recordCover)))
            ) {
              coverRelPath = recordCover;
            }
          }
          if (!coverRelPath) {
            const remoteBib = remoteBibs[i] ?? null;
            const bibCoverUrl = nonEmptyString(remoteBib?.coverHires) ??
              nonEmptyString(remoteBib?.cover);
            if (bibCoverUrl) {
              try {
                const download = await this.guarded(job, signal, () =>
                  this.client.downloadCover(bibCoverUrl, signal)
                );
                const ext = this.coverExtension(
                  download.contentType,
                  bibCoverUrl,
                ).replace(/^\.+/, "") || "jpg";
                const coverAbs = wenkuVolumeCoverPath(
                  dataRoot,
                  wenkuId,
                  volumeKey,
                  ext,
                );
                await atomicWriteBytes(dataRoot, coverAbs, download.bytes);
                await this.trackFile(bookKey, coverAbs, "wenku_volume_cover");
                coverRelPath = `volumes/${safeSeg}.cover.${ext}`;
              } catch (err) {
                if (isAbortError(err) || signal.aborted) throw err;
                this.appendLog(
                  job,
                  "warn",
                  `Failed to download volume cover ${i} for ${bookKey}: ${
                    errorMessage(err)
                  }`,
                  { bookKey, code: "COVER_DOWNLOAD_FAILED" },
                );
              }
            }
          }
          if (coverRelPath) {
            if (bib) bib.coverFile = coverRelPath;
            // Ensure records point to the final local volume cover path.
            for (const record of result.records) {
              record.volumeCover = coverRelPath;
            }
          }

          const lineIndices = await writeJsonlAtomic(
            dataRoot,
            filePath,
            result.records,
          );
          const fileBytes = await Deno.readFile(filePath);
          const sha256 = await sha256Hex(fileBytes);
          const baseMergeRev = existingSidecar &&
              existingSidecar.format === "jsonl"
            ? existingSidecar.mergeRev
            : 0;
          const sidecar: WenkuVolumeSidecarMeta = {
            schemaVersion: 1,
            volumeId: vol.volumeId,
            volumeKey,
            file: `${safeSeg}.jsonl`,
            format: "jsonl",
            sourceFormat: "epub",
            title: volTitle,
            titleZh: volTitleZh,
            coverFile: coverRelPath,
            chapterCount: result.records.length,
            planAVersion: 1,
            mergeRev: baseMergeRev + 1,
            sourceCounts: {
              total: vol.total,
              gpt: vol.gpt,
              sakura: vol.sakura,
            },
            includedLangs: result.includedLangs,
            fileSize: fileBytes.byteLength,
            sha256,
            builtAt: this.nowIso(),
            toc: result.toc,
          };

          const assetsPrefix = `volumes/${safeSeg}.assets/`;
          for (const [assetRel, bytes] of result.assets) {
            const normalized = assetRel.replace(/\\/g, "/");
            const parts = normalized.split("/");
            if (
              !normalized.startsWith(assetsPrefix) ||
              normalized.includes("\0") ||
              parts.some((part) =>
                part.length === 0 || part === "." || part === ".."
              )
            ) {
              continue;
            }
            const assetAbs = join(bookDir, ...parts);
            await atomicWriteBytes(dataRoot, assetAbs, bytes);
          }

          await this.store.writeWenkuVolumeSidecar(wenkuId, sidecar);
          await this.trackFile(bookKey, sidecarPath, "wenku_volume_meta");
          this.libraryDb.upsertWenkuVolumeSidecar(
            bookKey,
            sidecar,
            toRelPath(dataRoot, filePath),
            volTitle,
            volTitleZh,
            coverRelPath,
            i,
            bookRevision,
          );
          this.libraryDb.upsertJsonlSections(
            bookKey,
            volumeKey,
            lineIndices,
            bookRevision,
          );
          await this.trackFile(bookKey, filePath, "wenku_volume_jsonl");
          if (coverRelPath) {
            await this.trackFile(
              bookKey,
              join(bookDir, coverRelPath),
              "wenku_volume_cover",
            );
          }
        } else {
          let coverRelPath: string | null = bib?.coverFile ??
            existingSidecar?.coverFile ?? null;
          if (coverRelPath) {
            const exists = coverRelPath.startsWith("volumes/") &&
              await this.fileExists(join(bookDir, coverRelPath));
            if (!exists) coverRelPath = null;
          }
          if (!coverRelPath) {
            const remoteBib = remoteBibs[i] ?? null;
            const bibCoverUrl = nonEmptyString(remoteBib?.coverHires) ??
              nonEmptyString(remoteBib?.cover);
            if (bibCoverUrl) {
              try {
                const download = await this.guarded(job, signal, () =>
                  this.client.downloadCover(bibCoverUrl, signal)
                );
                const ext = this.coverExtension(
                  download.contentType,
                  bibCoverUrl,
                ).replace(/^\.+/, "") || "jpg";
                const coverAbs = wenkuVolumeCoverPath(
                  dataRoot,
                  wenkuId,
                  volumeKey,
                  ext,
                );
                await atomicWriteBytes(dataRoot, coverAbs, download.bytes);
                await this.trackFile(bookKey, coverAbs, "wenku_volume_cover");
                coverRelPath = `volumes/${safeSeg}.cover.${ext}`;
              } catch (err) {
                if (isAbortError(err) || signal.aborted) throw err;
                this.appendLog(
                  job,
                  "warn",
                  `Failed to download volume cover ${i} for ${bookKey}: ${
                    errorMessage(err)
                  }`,
                  { bookKey, code: "COVER_DOWNLOAD_FAILED" },
                );
              }
            }
          }
          if (coverRelPath && bib) bib.coverFile = coverRelPath;

          const gptText = gptBytes ? decoder.decode(gptBytes) : null;
          const sakuraText = sakuraBytes ? decoder.decode(sakuraBytes) : null;
          const records = mergeWenkuPlanATxt({
            totalChunks: vol.total,
            gptText,
            sakuraText,
            existingRecords,
            gptTranslatedChunks: gptMap,
            sakuraTranslatedChunks: sakuraMap,
            volumeKey,
            volumeTitle: volTitle,
            volumeTitleZh: volTitleZh,
            volumeCover: coverRelPath,
            nowIso: this.nowIso(),
          });
          const lineIndices = await writeJsonlAtomic(
            dataRoot,
            filePath,
            records,
          );
          const fileBytes = await Deno.readFile(filePath);
          const sha256 = await sha256Hex(fileBytes);
          const baseMergeRev = existingSidecar &&
              existingSidecar.format === "jsonl"
            ? existingSidecar.mergeRev
            : 0;
          const includedLangs: LangKey[] = ["jp"];
          if (vol.gpt > 0) includedLangs.push("gpt");
          if (vol.sakura > 0) includedLangs.push("sakura");
          const sidecar: WenkuVolumeSidecarMeta = {
            schemaVersion: 1,
            volumeId: vol.volumeId,
            volumeKey,
            file: `${safeSeg}.jsonl`,
            format: "jsonl",
            sourceFormat: "txt",
            title: volTitle,
            titleZh: volTitleZh,
            coverFile: coverRelPath,
            chapterCount: records.length,
            planAVersion: 1,
            mergeRev: baseMergeRev + 1,
            sourceCounts: {
              total: vol.total,
              gpt: vol.gpt,
              sakura: vol.sakura,
            },
            includedLangs,
            fileSize: fileBytes.byteLength,
            sha256,
            builtAt: this.nowIso(),
            toc: records.map((record) => ({
              href: `ch:${record.chapterId}`,
              title: record.titleZh || record.titleJp || record.chapterId,
            })),
          };
          await this.store.writeWenkuVolumeSidecar(wenkuId, sidecar);
          await this.trackFile(bookKey, sidecarPath, "wenku_volume_meta");
          this.libraryDb.upsertWenkuVolumeSidecar(
            bookKey,
            sidecar,
            toRelPath(dataRoot, filePath),
            volTitle,
            volTitleZh,
            coverRelPath,
            i,
            bookRevision,
          );
          this.libraryDb.upsertJsonlSections(
            bookKey,
            volumeKey,
            lineIndices,
            bookRevision,
          );
          await this.trackFile(bookKey, filePath, "wenku_volume_jsonl");
          if (coverRelPath) {
            await this.trackFile(
              bookKey,
              join(bookDir, coverRelPath),
              "wenku_volume_cover",
            );
          }
        }

        // Remove any stale legacy `<volKey>.epub` file on disk.
        try {
          await Deno.remove(legacyEpubPath);
          this.libraryDb.deleteTrackedFile(
            toRelPath(dataRoot, legacyEpubPath),
          );
        } catch (err) {
          if (
            !(err instanceof Deno.errors.NotFound) &&
            !(err instanceof Deno.errors.NotADirectory)
          ) {
            this.appendLog(
              job,
              "warn",
              `Failed to remove legacy EPUB for ${bookKey} volume ${volumeKey}: ${
                errorMessage(err)
              }`,
              { bookKey, code: "LEGACY_EPUB_REMOVE_FAILED" },
            );
          }
        }

        remoteVolumes.push({
          volumeId: vol.volumeId,
          volumeKey,
          total: vol.total,
          gpt: vol.gpt,
          sakura: vol.sakura,
          format,
          status: "ready",
        });
        volumesUpdated += 1;
        this.updateBookProgress(job, {
          bookKey,
          title: bookTitle,
          stage: "merging_volume",
          completedUnits: i + 1,
          totalUnits: totalVols,
        });
      } catch (err) {
        if (isAbortError(err) || signal.aborted || job.cancelRequested) {
          throw err;
        }
        const isAlignment = err instanceof EpubMergeAlignmentError;
        const code = isAlignment
          ? "MERGE_ALIGNMENT"
          : (getErrorCode(err) ?? "WENKU_VOLUME_FAILED");
        const message =
          `Failed to sync Wenku volume ${vol.volumeId} of ${bookKey}: ${
            errorMessage(err)
          }`;
        if (partialFailureCode === null) {
          partialFailureCode = code;
          partialFailureMessage = message;
        }
        this.appendLog(job, "warn", message, {
          bookKey,
          code: isAlignment ? "MERGE_ALIGNMENT_RETRY" : code,
        });
        this.emitItemWarning(
          job,
          bookKey,
          isAlignment ? "MERGE_ALIGNMENT_RETRY" : "BOOK_FETCH_ERROR",
          message,
        );
        remoteVolumes.push({
          volumeId: vol.volumeId,
          volumeKey,
          total: vol.total,
          gpt: vol.gpt,
          sakura: vol.sakura,
          format,
          status: "pending",
        });
      }
    }

    this.throwIfAborted(signal);
    const meta = buildWenkuMeta();

    await this.store.writeWenkuMeta(meta);
    await this.trackFile(
      bookKey,
      wenkuMetaPath(dataRoot, wenkuId),
      "wenku_meta",
    );
    let coverInfo: { relPath: string; etag: string } | null = null;
    if (meta.coverFile) {
      try {
        const resolved = await this.store.resolveCoverFile(bookKey, meta.coverFile);
        if (resolved) {
          coverInfo = { relPath: meta.coverFile, etag: resolved.etag };
        }
      } catch {
        coverInfo = null;
      }
    }
    this.libraryDb.upsertWenkuBookMeta(meta, coverInfo, bookRevision);

    if (volumesUpdated > 0) {
      this.searchDb.invalidateBook(bookKey);
      this.events.publish({
        type: "sync.book_updated",
        ts: this.nowIso(),
        bookKey,
        chaptersAdded: 0,
        volumesUpdated,
      });
    }
    if (volumesUpdated > 0 || existingMeta === null) {
      job.booksUpdated += 1;
    }
    job.volumesMerged += volumesUpdated;

    this.updateBookProgress(job, {
      bookKey,
      title: bookTitle,
      stage: "merging_volume",
      completedUnits: volumeJp.length,
      totalUnits: volumeJp.length,
    }, true);

    if (partialFailureCode) {
      return {
        kind: "partial_failure",
        code: partialFailureCode,
        message: partialFailureMessage ??
          `Partial volume failure for ${bookKey}`,
      };
    }
    return { kind: "success" };
  }
}
