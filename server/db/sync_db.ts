// Persistent SQLite state for sync retry queues, pending lane queues,
// history, recent logs, and metadata (`<dataRoot>/state/sync.db`).
// Uses `node:sqlite` DatabaseSync with WAL + busy timeout pragmas matching
// LibraryDb conventions. All operations are synchronous and safe no-ops once
// the database has been closed.

import { DatabaseSync } from "node:sqlite";
import type {
  SyncAutoRetryItemDto,
  SyncLogEntryDto,
  SyncMode,
  SyncQueueItemDto,
} from "@shared/api.ts";
import type {
  ManualRetryItem,
  SyncLane,
  SyncRunRecord,
} from "@shared/models.ts";
import { stateDir, syncDbPath } from "../storage/paths.ts";

export interface PersistedSyncTarget {
  bookKey: string;
  kind: "web" | "wenku";
  providerId?: string;
  novelId?: string;
  wenkuId?: string;
  title?: string;
  folderTitles: string[];
}

export type PersistedAutoRetryRow = SyncAutoRetryItemDto & {
  target: PersistedSyncTarget;
};

type SqlRow = Record<string, unknown>;

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : value === null || value === undefined
    ? null
    : String(value);
}

function toLane(value: unknown): SyncLane | null {
  return value === "web" || value === "wenku" ? value : null;
}

function toMode(value: unknown): SyncMode {
  return value === "delta" || value === "check_retranslations" ||
      value === "force_full"
    ? value
    : "delta";
}

function toStatus(value: unknown): SyncRunRecord["status"] {
  return value === "completed" || value === "failed" || value === "cancelled"
    ? value
    : "completed";
}

function toTrigger(value: unknown): "manual" | "scheduled" {
  return value === "scheduled" ? "scheduled" : "manual";
}

function toScope(value: unknown): "full" | "folder" | "book" {
  return value === "full" || value === "folder" || value === "book"
    ? value
    : "book";
}

function toLevel(value: unknown): SyncLogEntryDto["level"] {
  return value === "info" || value === "change" || value === "warn" ||
      value === "error"
    ? value
    : "info";
}

export class SyncDb {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private closed = false;

  constructor(dataRoot: string) {
    Deno.mkdirSync(stateDir(dataRoot), { recursive: true });
    this.dbPath = syncDbPath(dataRoot);
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_manual_retry (
        book_key TEXT PRIMARY KEY,
        lane TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        first_failed_at TEXT NOT NULL,
        last_failed_at TEXT NOT NULL,
        last_error_code TEXT NOT NULL,
        last_error_message TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_auto_retry (
        book_key TEXT PRIMARY KEY,
        lane TEXT NOT NULL,
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        next_retry_at TEXT NOT NULL,
        failed_at TEXT NOT NULL,
        last_error_code TEXT NOT NULL,
        last_error_message TEXT NOT NULL,
        target_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_job_queue (
        job_id TEXT PRIMARY KEY,
        lane TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT,
        mode TEXT NOT NULL,
        "trigger" TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        seq INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sync_job_queue_lane_seq
        ON sync_job_queue(lane, seq);
      CREATE TABLE IF NOT EXISTS sync_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL UNIQUE,
        lane TEXT,
        scope TEXT NOT NULL,
        "trigger" TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        status TEXT NOT NULL,
        books_checked INTEGER NOT NULL,
        books_updated INTEGER NOT NULL,
        chapters_downloaded INTEGER NOT NULL,
        volumes_merged INTEGER NOT NULL,
        warnings_count INTEGER NOT NULL,
        error_message TEXT
      );
      CREATE TABLE IF NOT EXISTS sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        book_key TEXT,
        code TEXT,
        message TEXT NOT NULL
      );
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore close failures on an already-closed handle.
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  private transaction(fn: () => void): void {
    if (this.closed) return;
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Meta
  // -------------------------------------------------------------------------

  getMeta(key: string): string | null {
    if (this.closed) return null;
    try {
      const row = this.db
        .prepare("SELECT value FROM sync_meta WHERE key = ?")
        .get(key) as SqlRow | undefined;
      if (!row) return null;
      return textOrNull(row.value);
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: string): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO sync_meta(key, value) VALUES(?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  // -------------------------------------------------------------------------
  // Manual retry queue
  // -------------------------------------------------------------------------

  listManualRetry(): ManualRetryItem[] {
    if (this.closed) return [];
    const rows = this.db
      .prepare(
        `SELECT book_key, lane, title, mode, attempts, first_failed_at,
                last_failed_at, last_error_code, last_error_message
         FROM sync_manual_retry ORDER BY rowid ASC`,
      )
      .all() as SqlRow[];
    const out: ManualRetryItem[] = [];
    for (const row of rows) {
      const lane = toLane(row.lane);
      if (!lane) continue;
      out.push({
        bookKey: String(row.book_key ?? ""),
        lane,
        title: String(row.title ?? ""),
        mode: toMode(row.mode),
        attempts: Number(row.attempts) || 0,
        firstFailedAt: String(row.first_failed_at ?? ""),
        lastFailedAt: String(row.last_failed_at ?? ""),
        lastErrorCode: String(row.last_error_code ?? ""),
        lastErrorMessage: String(row.last_error_message ?? ""),
      });
    }
    return out;
  }

  upsertManualRetry(item: ManualRetryItem): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO sync_manual_retry(
           book_key, lane, title, mode, attempts, first_failed_at,
           last_failed_at, last_error_code, last_error_message
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(book_key) DO UPDATE SET
           lane = excluded.lane,
           title = excluded.title,
           mode = excluded.mode,
           attempts = excluded.attempts,
           first_failed_at = excluded.first_failed_at,
           last_failed_at = excluded.last_failed_at,
           last_error_code = excluded.last_error_code,
           last_error_message = excluded.last_error_message`,
      )
      .run(
        item.bookKey,
        item.lane,
        item.title,
        item.mode,
        Math.trunc(item.attempts),
        item.firstFailedAt,
        item.lastFailedAt,
        item.lastErrorCode,
        item.lastErrorMessage,
      );
  }

  deleteManualRetry(bookKey: string): boolean {
    if (this.closed) return false;
    const result = this.db
      .prepare("DELETE FROM sync_manual_retry WHERE book_key = ?")
      .run(bookKey);
    return Number(result.changes) > 0;
  }

  replaceAllManualRetry(items: readonly ManualRetryItem[]): void {
    if (this.closed) return;
    this.transaction(() => {
      this.db.exec("DELETE FROM sync_manual_retry");
      for (const item of items) {
        this.upsertManualRetry(item);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Auto retry queue
  // -------------------------------------------------------------------------

  private rowToAutoRetry(row: SqlRow): PersistedAutoRetryRow | null {
    const lane = toLane(row.lane);
    if (!lane) return null;
    let target: PersistedSyncTarget | null = null;
    try {
      const parsed = JSON.parse(String(row.target_json ?? ""));
      if (parsed && typeof parsed === "object") {
        const raw = parsed as Partial<PersistedSyncTarget>;
        target = {
          bookKey: typeof raw.bookKey === "string"
            ? raw.bookKey
            : String(row.book_key ?? ""),
          kind: raw.kind === "wenku" ? "wenku" : "web",
          providerId: typeof raw.providerId === "string"
            ? raw.providerId
            : undefined,
          novelId: typeof raw.novelId === "string" ? raw.novelId : undefined,
          wenkuId: typeof raw.wenkuId === "string" ? raw.wenkuId : undefined,
          title: typeof raw.title === "string" ? raw.title : undefined,
          folderTitles: Array.isArray(raw.folderTitles)
            ? raw.folderTitles.filter((value): value is string =>
              typeof value === "string"
            )
            : [],
        };
      }
    } catch {
      target = null;
    }
    if (!target) return null;
    return {
      bookKey: String(row.book_key ?? ""),
      lane,
      title: String(row.title ?? ""),
      mode: toMode(row.mode),
      attempt: Number(row.attempt) || 0,
      maxAttempts: Number(row.max_attempts) || 0,
      nextRetryAt: String(row.next_retry_at ?? ""),
      lastErrorCode: String(row.last_error_code ?? ""),
      lastErrorMessage: String(row.last_error_message ?? ""),
      failedAt: String(row.failed_at ?? ""),
      target,
    };
  }

  listAutoRetry(lane?: SyncLane): PersistedAutoRetryRow[] {
    if (this.closed) return [];
    const rows = (lane
      ? this.db
        .prepare(
          `SELECT book_key, lane, title, mode, attempt, max_attempts,
                  next_retry_at, failed_at, last_error_code, last_error_message,
                  target_json
           FROM sync_auto_retry WHERE lane = ? ORDER BY rowid ASC`,
        )
        .all(lane)
      : this.db
        .prepare(
          `SELECT book_key, lane, title, mode, attempt, max_attempts,
                  next_retry_at, failed_at, last_error_code, last_error_message,
                  target_json
           FROM sync_auto_retry ORDER BY rowid ASC`,
        )
        .all()) as SqlRow[];
    const out: PersistedAutoRetryRow[] = [];
    for (const row of rows) {
      const parsed = this.rowToAutoRetry(row);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  upsertAutoRetry(row: PersistedAutoRetryRow): void {
    if (this.closed) return;
    this.db
      .prepare(
        `INSERT INTO sync_auto_retry(
           book_key, lane, title, mode, attempt, max_attempts, next_retry_at,
           failed_at, last_error_code, last_error_message, target_json
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(book_key) DO UPDATE SET
           lane = excluded.lane,
           title = excluded.title,
           mode = excluded.mode,
           attempt = excluded.attempt,
           max_attempts = excluded.max_attempts,
           next_retry_at = excluded.next_retry_at,
           failed_at = excluded.failed_at,
           last_error_code = excluded.last_error_code,
           last_error_message = excluded.last_error_message,
           target_json = excluded.target_json`,
      )
      .run(
        row.bookKey,
        row.lane,
        row.title,
        row.mode,
        Math.trunc(row.attempt),
        Math.trunc(row.maxAttempts),
        row.nextRetryAt,
        row.failedAt,
        row.lastErrorCode,
        row.lastErrorMessage,
        JSON.stringify(row.target),
      );
  }

  deleteAutoRetry(bookKey: string): boolean {
    if (this.closed) return false;
    const result = this.db
      .prepare("DELETE FROM sync_auto_retry WHERE book_key = ?")
      .run(bookKey);
    return Number(result.changes) > 0;
  }

  deleteAutoRetryByLane(lane: SyncLane): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM sync_auto_retry WHERE lane = ?").run(lane);
  }

  // -------------------------------------------------------------------------
  // Pending lane job queues
  // -------------------------------------------------------------------------

  private rowToQueueItem(row: SqlRow): SyncQueueItemDto {
    return {
      jobId: String(row.job_id ?? ""),
      lane: toLane(row.lane) ?? "web",
      scope: toScope(row.scope),
      targetId: textOrNull(row.target_id),
      mode: toMode(row.mode),
      trigger: toTrigger(row.trigger),
      queuedAt: String(row.queued_at ?? ""),
    };
  }

  listQueuedJobs(lane?: SyncLane): SyncQueueItemDto[] {
    if (this.closed) return [];
    const rows = (lane
      ? this.db
        .prepare(
          `SELECT job_id, lane, scope, target_id, mode, "trigger", queued_at
           FROM sync_job_queue WHERE lane = ? ORDER BY seq ASC`,
        )
        .all(lane)
      : this.db
        .prepare(
          `SELECT job_id, lane, scope, target_id, mode, "trigger", queued_at
           FROM sync_job_queue ORDER BY seq ASC`,
        )
        .all()) as SqlRow[];
    return rows.map((row) => this.rowToQueueItem(row));
  }

  upsertQueuedJob(job: SyncQueueItemDto): void {
    if (this.closed) return;
    const existing = this.db
      .prepare("SELECT seq FROM sync_job_queue WHERE job_id = ?")
      .get(job.jobId) as SqlRow | undefined;
    let seq: number;
    if (existing) {
      seq = Number(existing.seq) || 1;
    } else {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_job_queue")
        .get() as SqlRow | undefined;
      seq = (Number(maxRow?.max_seq) || 0) + 1;
    }
    this.db
      .prepare(
        `INSERT INTO sync_job_queue(
           job_id, lane, scope, target_id, mode, "trigger", queued_at, seq
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           lane = excluded.lane,
           scope = excluded.scope,
           target_id = excluded.target_id,
           mode = excluded.mode,
           "trigger" = excluded."trigger",
           queued_at = excluded.queued_at`,
      )
      .run(
        job.jobId,
        job.lane,
        job.scope,
        job.targetId,
        job.mode,
        job.trigger,
        job.queuedAt,
        seq,
      );
  }

  deleteQueuedJob(jobId: string): void {
    if (this.closed) return;
    this.db.prepare("DELETE FROM sync_job_queue WHERE job_id = ?").run(jobId);
  }

  replaceLaneQueue(lane: SyncLane, jobs: readonly SyncQueueItemDto[]): void {
    if (this.closed) return;
    this.transaction(() => {
      this.db.prepare("DELETE FROM sync_job_queue WHERE lane = ?").run(lane);
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO sync_job_queue(
           job_id, lane, scope, target_id, mode, "trigger", queued_at, seq
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let seq = 0;
      for (const job of jobs) {
        seq += 1;
        stmt.run(
          job.jobId,
          lane,
          job.scope,
          job.targetId,
          job.mode,
          job.trigger,
          job.queuedAt,
          seq,
        );
      }
    });
  }

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  private rowToHistory(row: SqlRow): SyncRunRecord {
    const record: SyncRunRecord = {
      jobId: String(row.job_id ?? ""),
      scope: toScope(row.scope),
      trigger: toTrigger(row.trigger),
      startedAt: String(row.started_at ?? ""),
      finishedAt: String(row.finished_at ?? ""),
      status: toStatus(row.status),
      booksChecked: Number(row.books_checked) || 0,
      booksUpdated: Number(row.books_updated) || 0,
      chaptersDownloaded: Number(row.chapters_downloaded) || 0,
      volumesMerged: Number(row.volumes_merged) || 0,
      warningsCount: Number(row.warnings_count) || 0,
      errorMessage: textOrNull(row.error_message),
    };
    const lane = toLane(row.lane);
    if (lane) record.lane = lane;
    return record;
  }

  listHistory(limit = 30): SyncRunRecord[] {
    if (this.closed) return [];
    const lim = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 30;
    const rows = this.db
      .prepare(
        `SELECT job_id, lane, scope, "trigger", started_at, finished_at,
                status, books_checked, books_updated, chapters_downloaded,
                volumes_merged, warnings_count, error_message
         FROM sync_history ORDER BY seq DESC LIMIT ?`,
      )
      .all(lim) as SqlRow[];
    return rows.map((row) => this.rowToHistory(row));
  }

  private insertHistoryRow(record: SyncRunRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sync_history(
           job_id, lane, scope, "trigger", started_at, finished_at, status,
           books_checked, books_updated, chapters_downloaded, volumes_merged,
           warnings_count, error_message
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.jobId,
        record.lane ?? null,
        record.scope,
        record.trigger,
        record.startedAt,
        record.finishedAt,
        record.status,
        Math.trunc(record.booksChecked),
        Math.trunc(record.booksUpdated),
        Math.trunc(record.chaptersDownloaded),
        Math.trunc(record.volumesMerged),
        Math.trunc(record.warningsCount),
        record.errorMessage ?? null,
      );
  }

  private pruneHistory(maxRows: number): void {
    const keep = Number.isFinite(maxRows)
      ? Math.max(0, Math.trunc(maxRows))
      : 30;
    this.db
      .prepare(
        `DELETE FROM sync_history WHERE seq NOT IN (
           SELECT seq FROM sync_history ORDER BY seq DESC LIMIT ?
         )`,
      )
      .run(keep);
  }

  insertHistory(record: SyncRunRecord, maxRows = 30): void {
    if (this.closed) return;
    this.insertHistoryRow(record);
    this.pruneHistory(maxRows);
  }

  seedHistoryIfEmpty(
    records: readonly SyncRunRecord[],
    maxRows = 30,
  ): void {
    if (this.closed) return;
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM sync_history")
      .get() as SqlRow | undefined;
    if ((Number(countRow?.count) || 0) > 0) return;
    const keep = Number.isFinite(maxRows)
      ? Math.max(0, Math.trunc(maxRows))
      : 30;
    const slice = records.slice(0, keep);
    this.transaction(() => {
      // Input records are newest-first; insert oldest-first so the newest
      // record receives the highest autoincrement seq.
      for (let i = slice.length - 1; i >= 0; i--) {
        this.insertHistoryRow(slice[i]);
      }
      this.pruneHistory(keep);
    });
  }

  // -------------------------------------------------------------------------
  // Recent logs
  // -------------------------------------------------------------------------

  private rowToLog(row: SqlRow): SyncLogEntryDto {
    return {
      id: Number(row.id) || 0,
      ts: String(row.ts ?? ""),
      level: toLevel(row.level),
      bookKey: textOrNull(row.book_key),
      code: textOrNull(row.code),
      message: String(row.message ?? ""),
    };
  }

  listRecentLogs(limit = 200): SyncLogEntryDto[] {
    if (this.closed) return [];
    const lim = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 200;
    const rows = this.db
      .prepare(
        `SELECT id, ts, level, book_key, code, message
         FROM sync_logs ORDER BY id DESC LIMIT ?`,
      )
      .all(lim) as SqlRow[];
    return rows.reverse().map((row) => this.rowToLog(row));
  }

  appendLog(
    entry: Omit<SyncLogEntryDto, "id">,
    maxRows = 200,
  ): SyncLogEntryDto {
    if (this.closed) {
      return { id: 0, ...entry };
    }
    const result = this.db
      .prepare(
        `INSERT INTO sync_logs(ts, level, book_key, code, message)
         VALUES(?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ts,
        entry.level,
        entry.bookKey ?? null,
        entry.code ?? null,
        entry.message,
      );
    const id = Number(result.lastInsertRowid);
    const keep = Number.isFinite(maxRows)
      ? Math.max(0, Math.trunc(maxRows))
      : 200;
    this.db
      .prepare(
        `DELETE FROM sync_logs WHERE id NOT IN (
           SELECT id FROM sync_logs ORDER BY id DESC LIMIT ?
         )`,
      )
      .run(keep);
    return { id, ...entry };
  }
}
