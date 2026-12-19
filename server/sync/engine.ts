// Novelia Delta Sync Engine (Wave 2B)
//
// Single-flight FIFO sync worker with deduplicating queue, pause/resume/cancel,
// web 3-tier delta downloads, Wenku volume Plan-A merges, and SSE progress.

import { join } from "@std/path";
import { unzipSync } from "fflate";
import type {
  SyncJobSummaryDto,
  SyncLogEntryDto,
  SyncMode,
  SyncQueueItemDto,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
} from "@shared/api.ts";
import type { ServerSseEvent, SyncWarningCode } from "@shared/sse.ts";
import {
  makeWebBookKey,
  makeWenkuBookKey,
  parseBookKey,
  safePathSegment,
  type LangKey,
  type NoveliaEpubMergeManifest,
  type ReadingProgress,
  type SyncRunRecord,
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
  toRelPath,
  webMetaPath,
  webPackPath,
  wenkuBookDir,
  wenkuMetaPath,
  wenkuVolumeFilePath,
  wenkuVolumeMetaPath,
} from "../storage/paths.ts";
import type { NovelStore } from "../storage/store.ts";
import type { LibraryDb } from "../db/library_db.ts";
import type { SearchDb } from "../db/search_db.ts";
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
  mergeWenkuPlanAEpub,
  PLAN_A_MANIFEST_PATH,
  type MergeWenkuEpubResult,
} from "../merger/epub_merger.ts";
import { mergeWenkuPlanATxt } from "../merger/txt_merger.ts";
import { validateAndParseEpub } from "../import/epub_parser.ts";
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
type ProgressStage = "metadata" | "chapters" | "downloading_gpt" | "downloading_sakura" | "merging_volume";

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

export interface SyncTriggerResult {
  status: "started" | "queued" | "coalesced";
  jobId: string;
}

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
}

interface EngineJob {
  jobId: string;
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
  lastProgressEmitMs: number;
  lastProgressSignature: string | null;
}

interface SyncTarget {
  bookKey: string;
  kind: "web" | "wenku";
  providerId?: string;
  novelId?: string;
  wenkuId?: string;
  outline?: RemoteWebNovelOutline;
  folderTitles: string[];
}

interface JobContext {
  favoredIdToTitle: Map<string, string>;
  favoredIds: Set<string>;
  folderTitlesByBook: Map<string, string[]>;
}

type BookOutcome =
  | { kind: "success" }
  | { kind: "skipped_disabled" }
  | { kind: "nsfw_skipped" };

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

  private queue: EngineJob[] = [];
  private activeJob: EngineJob | null = null;
  private workerPromise: Promise<void> | null = null;
  private idleWaiters: Array<() => void> = [];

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
    this.scheduleProvider = options.getScheduleSnapshot ?? null;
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

  async initHistory(): Promise<void> {
    const status = await this.store.readSyncStatus();
    this.history = Array.isArray(status.history) ? status.history.slice(0, MAX_HISTORY) : [];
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
    const entry: SyncLogEntryDto = {
      id: this.nextLogId++,
      ts: this.nowIso(),
      level,
      bookKey: opts?.bookKey ?? null,
      code: opts?.code ?? null,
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
      jobId: job.jobId,
      phase,
    });
  }

  private toJobSummary(job: EngineJob): SyncJobSummaryDto {
    return {
      jobId: job.jobId,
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
      errorMessage: job.errorMessage,
    };
  }

  private toQueueItem(job: EngineJob): SyncQueueItemDto {
    return {
      jobId: job.jobId,
      scope: job.scope,
      targetId: job.targetId,
      mode: job.mode,
      trigger: job.trigger,
      queuedAt: job.queuedAt,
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
    const event = {
      type,
      ts: this.nowIso(),
      job: this.toJobSummary(job),
      queue: this.queue.map((item) => this.toQueueItem(item)),
    } as ServerSseEvent;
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
    job.currentBookKey = info.bookKey;
    job.currentBookTitle = info.title;
    job.currentBookStage = info.stage;
    job.currentUnitDone = info.completedUnits;
    job.currentUnitTotal = info.totalUnits;

    const now = this.nowDate();
    const signature = `${info.bookKey}\u0000${info.stage}\u0000${info.title}`;
    const signatureChanged = job.lastProgressSignature !== signature;
    const elapsed = now.getTime() - job.lastProgressEmitMs;
    if (!force && !signatureChanged && elapsed < this.progressEmitIntervalMs) {
      return;
    }
    job.lastProgressEmitMs = now.getTime();
    job.lastProgressSignature = signature;
    const event: ServerSseEvent = {
      type: "sync.book_progress",
      ts: now.toISOString(),
      jobId: job.jobId,
      bookKey: info.bookKey,
      title: info.title,
      booksChecked: job.booksChecked,
      booksTotal: job.booksTotal,
      stage: info.stage,
      completedUnits: info.completedUnits,
      totalUnits: info.totalUnits,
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

  // -------------------------------------------------------------------------
  // Queue / trigger / lifecycle API
  // -------------------------------------------------------------------------

  trigger(
    req: SyncTriggerRequest,
    trigger: "manual" | "scheduled" = "manual",
  ): SyncTriggerResult {
    const scope = req?.scope;
    if (scope !== "full" && scope !== "folder" && scope !== "book") {
      throw new SyncEngineError("INVALID_SCOPE", 400);
    }

    let targetId: string | null = null;
    if (scope === "folder") {
      if (typeof req.folderId !== "string" || req.folderId.trim().length === 0) {
        throw new SyncEngineError("INVALID_FOLDER_ID", 400);
      }
      targetId = req.folderId;
    } else if (scope === "book") {
      const bookKey = typeof req.bookKey === "string" ? req.bookKey : "";
      const parsed = parseBookKey(bookKey);
      if (!parsed || parsed.kind === "local") {
        throw new SyncEngineError("LOCAL_BOOK_NOT_SYNCABLE", 400);
      }
      targetId = bookKey;
    }

    const mode = normalizeMode(req.mode);
    const requestedRank = MODE_RANK[mode];
    const sameTarget = (job: EngineJob): boolean =>
      job.scope === scope && (job.targetId ?? null) === (targetId ?? null);

    if (trigger === "scheduled" && scope === "full") {
      if (this.activeJob && this.activeJob.scope === "full") {
        return { status: "coalesced", jobId: this.activeJob.jobId };
      }
      const queuedFull = this.queue.find((job) => job.scope === "full");
      if (queuedFull) {
        return { status: "coalesced", jobId: queuedFull.jobId };
      }
    }

    const queuedSame = this.queue.find(sameTarget);
    if (queuedSame) {
      if (requestedRank > MODE_RANK[queuedSame.mode]) {
        queuedSame.mode = mode;
      }
      return { status: "coalesced", jobId: queuedSame.jobId };
    }

    if (
      this.activeJob &&
      sameTarget(this.activeJob) &&
      requestedRank <= MODE_RANK[this.activeJob.mode]
    ) {
      return { status: "coalesced", jobId: this.activeJob.jobId };
    }

    const createdAt = this.nowIso();
    const job: EngineJob = {
      jobId: `sync_${crypto.randomUUID()}`,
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
      lastProgressEmitMs: 0,
      lastProgressSignature: null,
    };

    if (!this.activeJob && this.queue.length === 0) {
      this.activateJob(job);
      this.startWorker();
      return { status: "started", jobId: job.jobId };
    }

    this.queue.push(job);
    this.emitJobEvent("sync.job_queued", job);
    return { status: "queued", jobId: job.jobId };
  }

  private activateJob(job: EngineJob): void {
    job.status = "running";
    job.startedAt = this.nowIso();
    this.activeJob = job;
    this.appendLog(job, "info", `Sync job started (${job.scope}, ${job.mode})`, {
      code: "SYNC_JOB_STARTED",
    });
    this.emitJobEvent("sync.job_started", job);
  }

  private startWorker(): void {
    if (this.workerPromise) return;
    this.workerPromise = (async () => {
      try {
        while (this.activeJob || this.queue.length > 0) {
          if (!this.activeJob) {
            const next = this.queue.shift();
            if (!next) break;
            this.activateJob(next);
          }
          const job = this.activeJob!;
          await this.executeJob(job);
          await this.finalizeJob(job);
          if (this.activeJob === job) this.activeJob = null;
        }
      } finally {
        this.workerPromise = null;
        if (this.activeJob || this.queue.length > 0) {
          this.startWorker();
        } else {
          this.resolveIdleWaiters();
        }
      }
    })();
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  waitForIdle(): Promise<void> {
    if (!this.activeJob && this.queue.length === 0 && !this.workerPromise) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  pause(): boolean {
    const job = this.activeJob;
    if (!job || job.status !== "running") return false;
    job.paused = true;
    job.status = "paused";
    this.emitJobEvent("sync.job_paused", job);
    return true;
  }

  resume(): boolean {
    const job = this.activeJob;
    if (!job || job.status !== "paused" || !job.paused) return false;
    job.paused = false;
    job.status = "running";
    const waiters = job.resumeWaiters.splice(0);
    for (const resolve of waiters) resolve();
    this.emitJobEvent("sync.job_resumed", job);
    return true;
  }

  cancel(): boolean {
    const job = this.activeJob;
    if (!job) return false;
    if (
      job.status === "completed" ||
      job.status === "failed" ||
      job.status === "cancelled"
    ) {
      return false;
    }
    job.cancelRequested = true;
    job.controller.abort();
    job.paused = false;
    const waiters = job.resumeWaiters.splice(0);
    for (const resolve of waiters) resolve();
    return true;
  }

  getSnapshot(): SyncStateSnapshotDto {
    return {
      activeJob: this.activeJob ? this.toJobSummary(this.activeJob) : null,
      queue: this.queue.map((job) => this.toQueueItem(job)),
      schedule: this.getScheduleSnapshot(),
      recentLogs: [...this.recentLogs],
      history: [...this.history],
    };
  }

  private async executeJob(job: EngineJob): Promise<void> {
    const signal = job.controller.signal;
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
  }

  private async finalizeJob(job: EngineJob): Promise<void> {
    if (job.phase !== "idle") {
      this.setPhase(job, "idle");
    }
    job.finishedAt = this.nowIso();
    const status = job.status as SyncRunRecord["status"];
    const record: SyncRunRecord = {
      jobId: job.jobId,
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
      const disk = await this.store.readSyncStatus();
      const nextHistory = [record, ...(Array.isArray(disk.history) ? disk.history : [])]
        .slice(0, MAX_HISTORY);
      await this.store.writeSyncStatus({
        ...disk,
        history: nextHistory,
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
    if (this.activeJob === job) this.activeJob = null;
    this.emitJobEvent(eventType, job);
  }

  // -------------------------------------------------------------------------
  // Job body
  // -------------------------------------------------------------------------

  private async runJobBody(job: EngineJob, signal: AbortSignal): Promise<void> {
    this.setPhase(job, "authenticating");
    await this.guarded(job, signal, () => this.auth.getAccessToken());

    const context: JobContext = {
      favoredIdToTitle: new Map(),
      favoredIds: new Set(),
      folderTitlesByBook: new Map(),
    };
    const targets: SyncTarget[] = [];
    const seen = new Set<string>();

    const addTarget = (target: SyncTarget): void => {
      if (seen.has(target.bookKey)) return;
      seen.add(target.bookKey);
      targets.push(target);
    };

    if (job.scope === "full") {
      this.setPhase(job, "fetching_folders");
      const favored = await this.guarded(job, signal, () =>
        this.client.listFavored(signal)
      );
      const favoredWeb = Array.isArray(favored?.favoredWeb) ? favored.favoredWeb : [];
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

      for (const folder of favoredWeb) {
        if (!folder || typeof folder.id !== "string" || folder.id.length === 0) {
          continue;
        }
        const list = await this.guarded(job, signal, () =>
          this.client.listAllFavoredWeb(folder.id, signal)
        );
        for (const outline of Array.isArray(list) ? list : []) {
          if (!outline || !outline.providerId || !outline.novelId) continue;
          const bookKey = makeWebBookKey(outline.providerId, outline.novelId);
          addFolderTitle(bookKey, folder.title);
          if (typeof outline.favored === "string" && outline.favored.length > 0) {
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
            folderTitles: [],
          });
        }
      }

      for (const folder of favoredWenku) {
        if (!folder || typeof folder.id !== "string" || folder.id.length === 0) {
          continue;
        }
        const list = await this.guarded(job, signal, () =>
          this.client.listAllFavoredWenku(folder.id, signal)
        );
        for (const outline of Array.isArray(list) ? list : []) {
          if (!outline || !outline.id) continue;
          const bookKey = makeWenkuBookKey(outline.id);
          addFolderTitle(bookKey, folder.title);
          if (typeof outline.favored === "string" && outline.favored.length > 0) {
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
            folderTitles: [],
          });
        }
      }
    }

    this.setPhase(job, "diffing_library");

    if (job.scope === "folder") {
      const list = this.libraryDb.listBooks({ folderId: job.targetId ?? undefined });
      for (const item of list.items) {
        if (item.kind === "local") continue;
        const parsed = parseBookKey(item.bookKey);
        if (!parsed) continue;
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
      if (parsed?.kind === "web") {
        addTarget({
          bookKey: job.targetId,
          kind: "web",
          providerId: parsed.providerId,
          novelId: parsed.novelId,
          folderTitles: [],
        });
      } else if (parsed?.kind === "wenku") {
        addTarget({
          bookKey: job.targetId,
          kind: "wenku",
          wenkuId: parsed.wenkuId,
          folderTitles: [],
        });
      }
    }

    if (job.scope === "full") {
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

    for (const target of targets) {
      target.folderTitles = context.folderTitlesByBook.get(target.bookKey) ?? [];
    }
    job.booksTotal = targets.length;

    let consecutiveBookFailures = 0;
    for (let i = 0; i < targets.length; i++) {
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);
      const target = targets[i];
      try {
        const outcome = target.kind === "web"
          ? await this.processWebBook(job, target, job.mode, context, signal)
          : await this.processWenkuBook(job, target, job.mode, context, signal);
        if (outcome.kind === "success") {
          consecutiveBookFailures = 0;
        }
      } catch (err) {
        if (isAbortError(err) || signal.aborted) throw err;
        const code = getErrorCode(err);
        if (code === "NSFW_AGE_RESTRICTED") {
          const message = `NSFW age restriction for ${target.bookKey}`;
          this.emitItemWarning(job, target.bookKey, "NSFW_ACCOUNT_TOO_YOUNG", message);
          this.appendLog(job, "warn", message, {
            bookKey: target.bookKey,
            code: "NSFW_ACCOUNT_TOO_YOUNG",
          });
          continue;
        }
        if (code === "NOT_FOUND") {
          const message = `Remote book not found (${target.bookKey}); skipped`;
          this.emitItemWarning(job, target.bookKey, "BOOK_FETCH_ERROR", message);
          this.appendLog(job, "warn", message, {
            bookKey: target.bookKey,
            code: "BOOK_FETCH_ERROR",
          });
          continue;
        }
        consecutiveBookFailures += 1;
        const message = errorMessage(err);
        this.appendLog(job, "warn", `Book sync failed for ${target.bookKey}: ${message}`, {
          bookKey: target.bookKey,
          code: "BOOK_FETCH_ERROR",
        });
        this.emitItemWarning(job, target.bookKey, "BOOK_FETCH_ERROR", message);
        if (consecutiveBookFailures >= CIRCUIT_BREAKER_THRESHOLD) {
          this.appendLog(job, "error", CIRCUIT_BREAKER_MESSAGE, {
            code: "CIRCUIT_BREAKER",
          });
          throw new Error(CIRCUIT_BREAKER_MESSAGE);
        }
      } finally {
        job.booksChecked = i + 1;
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

  private async readFileIfExists(path: string): Promise<Uint8Array | null> {
    try {
      return await Deno.readFile(path);
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        return null;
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

    this.setPhase(job, "syncing_web");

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
          if (code === "UPSTREAM_5XX" || code === "NETWORK") {
            allSucceeded = false;
            const message = `Failed to download chapter ${cid} of ${bookKey}: ${
              errorMessage(err)
            }`;
            this.appendLog(job, "warn", message, {
              bookKey,
              code: "CHAPTER_UPSTREAM_5XX",
            });
            this.emitItemWarning(job, bookKey, "CHAPTER_UPSTREAM_5XX", message);
            return null;
          }
          throw err;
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
        const record: ChapterJsonlRecord = {
          v: 1,
          seq,
          chapterId: cid,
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
        if (dirtyByPack.size > 0 && !dirtyByPack.has(packNo)) {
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
        if (dirtyCount >= this.flushChapterBatchSize || elapsed >= this.flushIntervalMs) {
          await flushDirtyPacks();
        }
        return { hasGpt, hasSakura };
      };

      if (mode === "force_full") {
        lastTotalUnits = remoteTocChapterIds.length;
        let done = 0;
        for (const cid of remoteTocChapterIds) {
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
          await fetchChapter(cid);
          done += 1;
          lastCompletedUnits = done;
        }
        await flushDirtyPacks();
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
        for (const cid of toFetch) {
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
          await fetchChapter(cid);
          done += 1;
          lastCompletedUnits = done;
        }
        await flushDirtyPacks();
      } else if (mode === "check_retranslations") {
        const toFetch = [...remoteTocChapterIds];
        lastTotalUnits = toFetch.length;
        let done = 0;
        for (const cid of toFetch) {
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
          await fetchChapter(cid);
          done += 1;
          lastCompletedUnits = done;
        }
        await flushDirtyPacks();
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

        for (const cid of initialMissing) {
          await this.waitIfPaused(job, signal);
          this.throwIfAborted(signal);
          this.updateBookProgress(job, {
            bookKey,
            title: bookTitle,
            stage: "chapters",
            completedUnits: done,
            totalUnits: lastTotalUnits,
          });
          attempted.add(cid);
          const result = await fetchChapter(cid);
          done += 1;
          lastCompletedUnits = done;
          if (result) {
            if (result.hasGpt && gptDeficit > 0) gptDeficit -= 1;
            if (result.hasSakura && sakuraDeficit > 0) sakuraDeficit -= 1;
          }
        }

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
        await flushDirtyPacks();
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

  private async readEmbeddedWenkuManifest(
    filePath: string,
  ): Promise<NoveliaEpubMergeManifest | null> {
    try {
      const bytes = await Deno.readFile(filePath);
      const zip = unzipSync(bytes);
      const raw = zip[PLAN_A_MANIFEST_PATH];
      if (!raw) return null;
      const parsed = JSON.parse(decoder.decode(raw)) as NoveliaEpubMergeManifest;
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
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

    this.setPhase(job, "syncing_wenku");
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

    // Bib volumes + per-volume covers (best-effort).
    const remoteBibs = Array.isArray(remote.volumes) ? remote.volumes : [];
    const bibVolumes: WenkuVolumeBibMeta[] = [];
    for (let i = 0; i < remoteBibs.length; i++) {
      const bib = remoteBibs[i];
      const chosenCoverUrl = nonEmptyString(bib?.coverHires) ??
        nonEmptyString(bib?.cover);
      const previousBib = existingMeta?.bibVolumes?.[i] ?? null;
      let bibCoverFile: string | null = previousBib?.coverFile ?? null;
      let bibCoverUrl: string | null = bib?.cover ?? null;
      if (chosenCoverUrl) {
        const existingAbs = bibCoverFile ? join(bookDir, bibCoverFile) : "";
        const needsDownload = previousBib?.cover !== chosenCoverUrl ||
          !bibCoverFile || !(await this.fileExists(existingAbs));
        if (needsDownload) {
          try {
            const download = await this.guarded(job, signal, () =>
              this.client.downloadCover(chosenCoverUrl, signal)
            );
            const ext = this.coverExtension(download.contentType, chosenCoverUrl);
            bibCoverFile = `covers/vol-${i}${ext}`;
            const absPath = join(bookDir, bibCoverFile);
            await atomicWriteBytes(dataRoot, absPath, download.bytes);
            await this.trackFile(bookKey, absPath, "cover");
            bibCoverUrl = chosenCoverUrl;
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
        } else {
          bibCoverUrl = chosenCoverUrl;
        }
      }
      bibVolumes.push({
        asin: bib?.asin,
        title: bib?.title ?? "",
        titleZh: bib?.titleZh ?? null,
        cover: bibCoverUrl,
        coverFile: bibCoverFile,
        publisher: bib?.publisher ?? null,
        imprint: bib?.imprint ?? null,
        publishAt: bib?.publishAt ?? null,
      });
    }

    const volumeJp = Array.isArray(remote.volumeJp) ? remote.volumeJp : [];
    const remoteVolumes: WenkuRemoteVolumeStatus[] = [];
    let volumesUpdated = 0;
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

    const usedVolumeKeys = new Set<string>();
    for (let i = 0; i < volumeJp.length; i++) {
      await this.waitIfPaused(job, signal);
      this.throwIfAborted(signal);
      const vol = volumeJp[i];
      const format: WenkuVolumeFormat = /\.epub$/i.test(vol.volumeId)
        ? "epub"
        : "jsonl";
      const stripped = vol.volumeId.replace(/\.(epub|txt)$/i, "");
      let volumeKey = stripped.length > 0 ? safePathSegment(stripped) : "";
      if (!volumeKey) volumeKey = safePathSegment(vol.volumeId);
      if (usedVolumeKeys.has(volumeKey)) {
        let candidate = `${volumeKey}_${format}`;
        let suffix = 2;
        while (usedVolumeKeys.has(candidate)) {
          candidate = `${volumeKey}_${format}_${suffix++}`;
        }
        volumeKey = candidate;
      }
      usedVolumeKeys.add(volumeKey);
      const bib = bibVolumes[i] ?? null;
      const volTitle = bib?.title && bib.title.trim().length > 0
        ? bib.title
        : volumeKey;
      const volTitleZh = bib?.titleZh ?? null;
      const coverRel = bib?.coverFile ?? null;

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

      const filePath = wenkuVolumeFilePath(dataRoot, wenkuId, volumeKey, format);
      const sidecarPath = wenkuVolumeMetaPath(dataRoot, wenkuId, volumeKey);
      const existingSidecar = await this.store.readWenkuVolumeSidecar(
        wenkuId,
        volumeKey,
      );
      const volumeExists = await this.fileExists(filePath);
      const sidecarValid = !!existingSidecar &&
        existingSidecar.format === format &&
        existingSidecar.volumeKey === volumeKey &&
        !!existingSidecar.sourceCounts &&
        typeof existingSidecar.sourceCounts === "object";

      let needGpt = false;
      let needSakura = false;
      let gptOutline: RemoteWenkuTranslateTaskDto | null = null;
      let sakuraOutline: RemoteWenkuTranslateTaskDto | null = null;
      let gptOutlineAttempted = false;
      let sakuraOutlineAttempted = false;

      if (mode === "force_full" || !sidecarValid || !volumeExists) {
        needGpt = vol.gpt > 0;
        needSakura = vol.sakura > 0;
      } else {
        needGpt = vol.gpt > 0 && vol.gpt !== existingSidecar!.sourceCounts.gpt;
        needSakura = vol.sakura > 0 &&
          vol.sakura !== existingSidecar!.sourceCounts.sakura;
        if (mode === "check_retranslations") {
          if (format === "jsonl") {
            if (vol.gpt > 0) needGpt = true;
            if (vol.sakura > 0) needSakura = true;
          } else {
            const embedded = await this.readEmbeddedWenkuManifest(filePath);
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
                this.wenkuOutlineGlossaryDiffers(embedded, gptOutline, "gpt")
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
                this.wenkuOutlineGlossaryDiffers(embedded, sakuraOutline, "sakura")
              ) {
                needSakura = true;
              }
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

      if (format === "epub") {
        const existingMergedEpub = mode !== "force_full" && volumeExists
          ? await this.readFileIfExists(filePath)
          : null;
        const baseInput = {
          novelId: wenkuId,
          volumeId: vol.volumeId,
          existingPlanAEpubBytes: existingMergedEpub,
          gptEpubBytes: gptBytes,
          sakuraEpubBytes: sakuraBytes,
          counts: { total: vol.total, gpt: vol.gpt, sakura: vol.sakura },
          gptTranslatedChapters: gptMap,
          sakuraTranslatedChapters: sakuraMap,
        };
        let merged: MergeWenkuEpubResult;
        try {
          merged = mergeWenkuPlanAEpub(baseInput);
        } catch (err) {
          if (!(err instanceof EpubMergeAlignmentError)) throw err;
          const message =
            `Merge alignment error for ${bookKey} volume ${vol.volumeId}; retrying`;
          this.appendLog(job, "warn", message, {
            bookKey,
            code: "MERGE_ALIGNMENT_RETRY",
          });
          this.emitItemWarning(job, bookKey, "MERGE_ALIGNMENT_RETRY", message);
          if (vol.gpt > 0 && !gptBytes) {
            gptBytes = await this.guarded(job, signal, () =>
              this.client.downloadWenkuVolumeStream(
                wenkuId,
                vol.volumeId,
                "gpt",
                signal,
              )
            );
            if (!gptOutlineAttempted) {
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
          }
          if (vol.sakura > 0 && !sakuraBytes) {
            sakuraBytes = await this.guarded(job, signal, () =>
              this.client.downloadWenkuVolumeStream(
                wenkuId,
                vol.volumeId,
                "sakura",
                signal,
              )
            );
            if (!sakuraOutlineAttempted) {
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
          }
          merged = mergeWenkuPlanAEpub({
            ...baseInput,
            existingPlanAEpubBytes: null,
            gptEpubBytes: gptBytes,
            sakuraEpubBytes: sakuraBytes,
            gptTranslatedChapters: buildWenkuOutlineGlossaryMap(gptOutline),
            sakuraTranslatedChapters: buildWenkuOutlineGlossaryMap(sakuraOutline),
          });
        }

        await atomicWriteBytes(dataRoot, filePath, merged.epubBytes);
        const sha256 = await sha256Hex(merged.epubBytes);
        const parsedEpub = validateAndParseEpub(merged.epubBytes);
        const sidecar: WenkuVolumeSidecarMeta = {
          schemaVersion: 1,
          volumeId: vol.volumeId,
          volumeKey,
          file: `${volumeKey}.epub`,
          format: "epub",
          planAVersion: 1,
          mergeRev: merged.manifest.mergeRev,
          sourceCounts: {
            total: vol.total,
            gpt: vol.gpt,
            sakura: vol.sakura,
          },
          includedLangs: merged.includedLangs,
          fileSize: merged.epubBytes.byteLength,
          sha256,
          builtAt: this.nowIso(),
          toc: parsedEpub.toc,
        };
        await this.store.writeWenkuVolumeSidecar(wenkuId, sidecar);
        await this.trackFile(bookKey, sidecarPath, "wenku_volume_meta");
        this.libraryDb.upsertWenkuVolumeSidecar(
          bookKey,
          sidecar,
          toRelPath(dataRoot, filePath),
          volTitle,
          volTitleZh,
          coverRel,
          i,
          bookRevision,
        );
        await this.trackFile(bookKey, filePath, "wenku_volume_epub");
      } else {
        let existingRecords: ChapterJsonlRecord[] = [];
        if (mode !== "force_full" && volumeExists) {
          try {
            const entries = await readJsonlWithOffsets(filePath);
            existingRecords = entries.map((entry) => entry.record);
          } catch {
            existingRecords = [];
          }
        }
        const gptText = gptBytes ? decoder.decode(gptBytes) : null;
        const sakuraText = sakuraBytes ? decoder.decode(sakuraBytes) : null;
        const records = mergeWenkuPlanATxt({
          totalChunks: vol.total,
          gptText,
          sakuraText,
          existingRecords,
          gptTranslatedChunks: gptMap,
          sakuraTranslatedChunks: sakuraMap,
          nowIso: this.nowIso(),
        });
        const lineIndices = await writeJsonlAtomic(dataRoot, filePath, records);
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
          file: `${volumeKey}.jsonl`,
          format: "jsonl",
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
            href: record.chapterId,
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
          coverRel,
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

    return { kind: "success" };
  }
}
