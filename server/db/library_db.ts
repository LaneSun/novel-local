// Rebuildable SQLite metadata cache (`<cacheDir>/library.db`) using node:sqlite.
// The cache is 100% derivable from the on-disk NovelStore and can be dropped
// and rebuilt at any time.

import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import type {
  BookKind,
  BookVolumeMeta,
  FolderDefinition,
  LocalBookDiskMeta,
  ReadingProgress,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
  WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import type {
  BookSummaryDto,
  BookVolumeGroupDto,
  LibraryListResponse,
  WebTocEntryDto,
  WenkuVolumeDto,
} from "@shared/api.ts";
import type { JsonlLineIndex } from "../storage/jsonl.ts";
import type { NovelStore } from "../storage/store.ts";
import { LIBRARY_SCHEMA_SQL, LIBRARY_SCHEMA_VERSION } from "./schema.ts";

export interface WebChapterBlobInfo {
  packFile: string;
  byteOffset: number;
  byteLength: number;
  seq: number;
  primaryUtf8Bytes: number;
  hasJp: boolean;
  hasGpt: boolean;
  hasSakura: boolean;
  gptGlossaryUuid: string | null;
  sakuraGlossaryUuid: string | null;
}

export interface JsonlSectionRecord {
  bookKey: string;
  volumeKey: string;
  sectionIndex: number;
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
}

export interface TrackedFileEntry {
  relPath: string;
  kind: string;
  bookKey: string | null;
  size: number;
  mtimeMs: number;
}

export interface ListBooksOptions {
  query?: string;
  kind?: BookKind;
  folderId?: string;
  translation?: "all" | "sakura" | "gpt" | "any_zh" | "untranslated";
  sort?: "last_read" | "updated" | "added" | "title";
  limit?: number;
  offset?: number;
}

type SqlValue = string | number | null;

function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function safeParseJsonArray(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function safeParseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || value.length === 0) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toIsoOrNull(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export class LibraryDb {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private txDepth = 0;
  private savepointCounter = 0;

  constructor(cacheDir: string) {
    Deno.mkdirSync(cacheDir, { recursive: true });
    this.dbPath = join(cacheDir, "library.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -32000;
    `);
    // Ensure the schema exists on a brand new database file. Compatibility is
    // still determined by cache_meta values written by resetSchema().
    try {
      this.db.prepare("SELECT 1 FROM cache_meta LIMIT 1").get();
    } catch {
      this.db.exec(LIBRARY_SCHEMA_SQL);
    }
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    try {
      const row = this.db
        .prepare("SELECT value FROM cache_meta WHERE key = ?")
        .get(key) as { value?: unknown } | undefined;
      if (!row) return null;
      return typeof row.value === "string" ? row.value : String(row.value);
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO cache_meta(key, value) VALUES(?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  verifyQuickCheck(): boolean {
    try {
      const row = this.db.prepare("PRAGMA quick_check").get() as
        | Record<string, unknown>
        | undefined;
      if (!row) return false;
      const value = Object.values(row)[0];
      return typeof value === "string" && value.toLowerCase() === "ok";
    } catch {
      return false;
    }
  }

  isCompatible(storeId: string): boolean {
    try {
      return (
        this.getMeta("schema_version") === String(LIBRARY_SCHEMA_VERSION) &&
        this.getMeta("store_id") === storeId &&
        this.getMeta("rebuild_state") === "ready"
      );
    } catch {
      return false;
    }
  }

  resetSchema(storeId: string): void {
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      const rows = this.db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
        )
        .all() as Array<{ name?: unknown }>;
      const names = rows
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter((name) => name.length > 0);
      // Drop the FTS virtual table first so its shadow tables disappear too.
      if (names.includes("books_fts")) {
        this.db.exec("DROP TABLE IF EXISTS books_fts");
      }
      for (const name of names) {
        if (name === "books_fts" || name.startsWith("books_fts_")) continue;
        const quoted = `"${name.replaceAll('"', '""')}"`;
        this.db.exec(`DROP TABLE IF EXISTS ${quoted}`);
      }
      this.db.exec(LIBRARY_SCHEMA_SQL);
      this.txDepth = 0;
      this.db
        .prepare("INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)")
        .run("schema_version", String(LIBRARY_SCHEMA_VERSION));
      this.db
        .prepare("INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)")
        .run("store_id", storeId);
      this.db
        .prepare("INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)")
        .run("rebuild_state", "phase1");
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const savepoint = `sp_${++this.savepointCounter}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.txDepth++;
      try {
        const result = fn();
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          // Preserve the original error.
        }
        throw err;
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  // -------------------------------------------------------------------------
  // Internal relation / FTS helpers
  // -------------------------------------------------------------------------

  private replaceBookFolders(bookKey: string, folderIds: string[]): void {
    this.db.prepare("DELETE FROM book_folders WHERE book_key = ?").run(bookKey);
    const unique = new Set(folderIds.filter((id) => typeof id === "string" && id.length > 0));
    if (unique.size === 0) return;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO book_folders(folder_id, book_key)
       SELECT folder_id, ? FROM folders WHERE folder_id = ?`,
    );
    for (const folderId of unique) {
      insert.run(bookKey, folderId);
    }
  }

  private replaceBookTags(bookKey: string, tags: string[]): void {
    this.db.prepare("DELETE FROM book_tags WHERE book_key = ?").run(bookKey);
    const unique = new Set(
      tags.filter((tag) => typeof tag === "string" && tag.length > 0),
    );
    if (unique.size === 0) return;
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO book_tags(book_key, tag_kind, tag) VALUES(?, ?, ?)",
    );
    for (const tag of unique) {
      insert.run(bookKey, "local", tag);
    }
  }

  private replaceBooksFts(
    bookKey: string,
    title: string,
    titleJp: string | null,
    authorsText: string,
    keywordsText: string | null,
    introduction: string | null,
  ): void {
    this.db.prepare("DELETE FROM books_fts WHERE book_key = ?").run(bookKey);
    this.db
      .prepare(
        `INSERT INTO books_fts(book_key, title, title_jp, authors_text, keywords_text, introduction)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(
        bookKey,
        title,
        titleJp ?? "",
        authorsText,
        keywordsText ?? "",
        introduction ?? "",
      );
  }

  private getBookCountRow(bookKey: string): {
    remote_total_count: number;
    local_unit_count: number;
  } | null {
    const row = this.db
      .prepare(
        "SELECT remote_total_count, local_unit_count FROM books WHERE book_key = ?",
      )
      .get(bookKey) as
      | { remote_total_count?: unknown; local_unit_count?: unknown }
      | undefined;
    if (!row) return null;
    return {
      remote_total_count: Number(row.remote_total_count ?? 0),
      local_unit_count: Number(row.local_unit_count ?? 0),
    };
  }

  private recomputeWebCounts(bookKey: string): void {
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(has_gpt), 0) AS gpt,
                COALESCE(SUM(has_sakura), 0) AS sakura
         FROM web_chapter_blobs WHERE book_key = ?`,
      )
      .get(bookKey) as
      | { total?: unknown; gpt?: unknown; sakura?: unknown }
      | undefined;
    const total = Number(counts?.total ?? 0);
    const gpt = Number(counts?.gpt ?? 0);
    const sakura = Number(counts?.sakura ?? 0);
    const bookRow = this.getBookCountRow(bookKey);
    const remoteTotal = bookRow?.remote_total_count ?? 0;
    const denom = remoteTotal > 0 ? remoteTotal : total;
    const gptRatio = denom > 0 ? clampRatio(gpt / denom) : 0;
    const sakuraRatio = denom > 0 ? clampRatio(sakura / denom) : 0;
    const downloadedRatio = remoteTotal > 0
      ? clampRatio(total / remoteTotal)
      : (total > 0 ? 1 : 0);
    this.db
      .prepare(
        `UPDATE books
         SET local_unit_count = ?, local_gpt_count = ?, local_sakura_count = ?,
             gpt_ratio = ?, sakura_ratio = ?, downloaded_ratio = ?
         WHERE book_key = ?`,
      )
      .run(total, gpt, sakura, gptRatio, sakuraRatio, downloadedRatio, bookKey);
  }

  private recomputeWenkuCounts(bookKey: string): void {
    const counts = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'ready' THEN 1 ELSE 0 END), 0) AS total,
           COALESCE(SUM(CASE WHEN status = 'ready' AND gpt_count > 0 THEN 1 ELSE 0 END), 0) AS gpt,
           COALESCE(SUM(CASE WHEN status = 'ready' AND sakura_count > 0 THEN 1 ELSE 0 END), 0) AS sakura
         FROM wenku_volumes WHERE book_key = ?`,
      )
      .get(bookKey) as
      | { total?: unknown; gpt?: unknown; sakura?: unknown }
      | undefined;
    const total = Number(counts?.total ?? 0);
    const gpt = Number(counts?.gpt ?? 0);
    const sakura = Number(counts?.sakura ?? 0);
    const bookRow = this.getBookCountRow(bookKey);
    const remoteTotal = bookRow?.remote_total_count ?? 0;
    const denom = remoteTotal > 0 ? remoteTotal : total;
    const gptRatio = denom > 0 ? clampRatio(gpt / denom) : 0;
    const sakuraRatio = denom > 0 ? clampRatio(sakura / denom) : 0;
    const downloadedRatio = remoteTotal > 0
      ? clampRatio(total / remoteTotal)
      : (total > 0 ? 1 : 0);
    this.db
      .prepare(
        `UPDATE books
         SET local_unit_count = ?, local_gpt_count = ?, local_sakura_count = ?,
             gpt_ratio = ?, sakura_ratio = ?, downloaded_ratio = ?
         WHERE book_key = ?`,
      )
      .run(total, gpt, sakura, gptRatio, sakuraRatio, downloadedRatio, bookKey);
  }

  private recomputeLocalTxtCounts(bookKey: string, fallbackCount = 0): void {
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(has_gpt), 0) AS gpt,
                COALESCE(SUM(has_sakura), 0) AS sakura
         FROM jsonl_sections WHERE book_key = ?`,
      )
      .get(bookKey) as
      | { total?: unknown; gpt?: unknown; sakura?: unknown }
      | undefined;
    let total = Number(counts?.total ?? 0);
    const gpt = Number(counts?.gpt ?? 0);
    const sakura = Number(counts?.sakura ?? 0);
    if (total === 0 && fallbackCount > 0) total = fallbackCount;
    const denom = total > 0 ? total : 0;
    this.db
      .prepare(
        `UPDATE books
         SET local_unit_count = ?, local_gpt_count = ?, local_sakura_count = ?,
             gpt_ratio = ?, sakura_ratio = ?, downloaded_ratio = ?
         WHERE book_key = ?`,
      )
      .run(
        total,
        gpt,
        sakura,
        denom > 0 ? clampRatio(gpt / denom) : 0,
        denom > 0 ? clampRatio(sakura / denom) : 0,
        total > 0 ? 1 : 0,
        bookKey,
      );
  }

  private updateContentRevision(bookKey: string, revision: string): void {
    this.db
      .prepare("UPDATE books SET content_revision = ? WHERE book_key = ?")
      .run(revision, bookKey);
  }

  // -------------------------------------------------------------------------
  // Upserts
  // -------------------------------------------------------------------------

  syncFolders(folders: FolderDefinition[]): void {
    this.transaction(() => {
      const existingRows = this.db
        .prepare("SELECT folder_id FROM folders")
        .all() as Array<{ folder_id?: unknown }>;
      const incomingIds = new Set(folders.map((folder) => folder.id));
      const del = this.db.prepare("DELETE FROM folders WHERE folder_id = ?");
      for (const row of existingRows) {
        const id = typeof row.folder_id === "string" ? row.folder_id : "";
        if (id && !incomingIds.has(id)) {
          del.run(id);
        }
      }
      const upsert = this.db.prepare(
        `INSERT INTO folders(folder_id, title, sort_order, created_at)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(folder_id) DO UPDATE SET
           title = excluded.title,
           sort_order = excluded.sort_order,
           created_at = excluded.created_at`,
      );
      for (const folder of folders) {
        upsert.run(
          folder.id,
          folder.title,
          Number.isFinite(folder.sortOrder) ? Math.trunc(folder.sortOrder) : 0,
          folder.createdAt,
        );
      }
    });
  }

  upsertWebBookMeta(meta: WebNovelDiskMeta, contentRevision: string): void {
    const bookKey = meta.bookKey;
    const authorNames = (meta.authors ?? [])
      .map((author) => (typeof author?.name === "string" ? author.name.trim() : ""))
      .filter((name) => name.length > 0);
    const authorsJson = JSON.stringify(authorNames);
    const authorsText = authorNames.join("\n");
    const titleJp = meta.titleJp ?? "";
    const titleZh = meta.titleZh && meta.titleZh.trim().length > 0
      ? meta.titleZh
      : null;
    const title = titleZh ?? titleJp;
    const titleSort = title.trim().toLowerCase();
    const introduction = meta.introductionZh && meta.introductionZh.trim().length > 0
      ? meta.introductionZh
      : (meta.introductionJp ?? "");
    const keywordsText = (meta.keywords ?? []).join("\n");
    const watermark = meta.syncWatermark;
    const toc = Array.isArray(meta.toc) ? meta.toc : [];
    const readableTocCount = toc.filter((item) => !!item.chapterId).length;
    const remoteTotal = Number.isFinite(watermark?.total) && watermark.total > 0
      ? watermark.total
      : readableTocCount;
    const remoteGpt = Number.isFinite(watermark?.gpt) ? watermark.gpt : 0;
    const remoteSakura = Number.isFinite(watermark?.sakura) ? watermark.sakura : 0;
    const remoteUpdatedAt = toIsoOrNull(watermark?.remoteUpdateAt);

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO books(
             book_key, kind, provider_id, remote_id, local_format,
             title, title_jp, title_zh, title_sort, authors_json, authors_text,
             status_type, level, introduction, keywords_text,
             cover_rel_path, has_cover, cover_etag,
             remote_total_count, remote_gpt_count, remote_sakura_count,
             auto_sync_enabled, remote_updated_at, synced_at, added_at,
             content_revision
           ) VALUES(?, 'web', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 0, NULL,
                    ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_key) DO UPDATE SET
             kind = 'web',
             provider_id = excluded.provider_id,
             remote_id = excluded.remote_id,
             local_format = NULL,
             title = excluded.title,
             title_jp = excluded.title_jp,
             title_zh = excluded.title_zh,
             title_sort = excluded.title_sort,
             authors_json = excluded.authors_json,
             authors_text = excluded.authors_text,
             status_type = excluded.status_type,
             introduction = excluded.introduction,
             keywords_text = excluded.keywords_text,
             remote_total_count = excluded.remote_total_count,
             remote_gpt_count = excluded.remote_gpt_count,
             remote_sakura_count = excluded.remote_sakura_count,
             auto_sync_enabled = excluded.auto_sync_enabled,
             remote_updated_at = excluded.remote_updated_at,
             synced_at = excluded.synced_at,
             added_at = excluded.added_at,
             content_revision = excluded.content_revision`,
        )
        .run(
          bookKey,
          meta.providerId,
          meta.novelId,
          title,
          titleJp,
          titleZh,
          titleSort,
          authorsJson,
          authorsText,
          meta.type ?? null,
          introduction,
          keywordsText,
          remoteTotal,
          remoteGpt,
          remoteSakura,
          meta.autoSyncEnabled ? 1 : 0,
          remoteUpdatedAt,
          meta.syncedAt ?? null,
          meta.addedAt,
          contentRevision,
        );

      // Replace TOC items.
      this.db.prepare("DELETE FROM web_toc_items WHERE book_key = ?").run(bookKey);
      const insertToc = this.db.prepare(
        `INSERT INTO web_toc_items(
           book_key, toc_index, chapter_id, is_heading, title_jp, title_zh, create_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < toc.length; i++) {
        const item = toc[i];
        const chapterId = item.chapterId ?? null;
        insertToc.run(
          bookKey,
          i,
          chapterId,
          chapterId ? 0 : 1,
          item.titleJp ?? "",
          item.titleZh ?? null,
          typeof item.createAt === "number" ? item.createAt : null,
        );
      }

      this.replaceBookFolders(bookKey, meta.localFolders ?? []);
      this.replaceBookTags(bookKey, []);
      this.replaceBooksFts(
        bookKey,
        title,
        titleJp || null,
        authorsText,
        keywordsText || null,
        introduction,
      );
      // Keep web_chapter_blobs derived counts intact if blobs already exist.
      this.recomputeWebCounts(bookKey);
    });
  }

  upsertWebPackBlobs(
    bookKey: string,
    packFile: string,
    lines: JsonlLineIndex[],
    bumpRevision?: string,
  ): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM web_chapter_blobs WHERE book_key = ? AND pack_file = ?")
        .run(bookKey, packFile);
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO web_chapter_blobs(
           book_key, chapter_id, seq, pack_file, byte_offset, byte_length,
           primary_utf8_bytes, paragraph_count, has_jp, has_gpt, has_sakura,
           gpt_glossary_uuid, sakura_glossary_uuid, updated_at, content_hash
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const line of lines) {
        insert.run(
          bookKey,
          line.chapterId,
          line.seq,
          packFile,
          line.byteOffset,
          line.byteLength,
          line.primaryUtf8Bytes,
          line.paragraphCount,
          line.hasJp ? 1 : 0,
          line.hasGpt ? 1 : 0,
          line.hasSakura ? 1 : 0,
          line.gptGlossaryUuid,
          line.sakuraGlossaryUuid,
          line.updatedAt,
          line.contentHash,
        );
      }
      this.recomputeWebCounts(bookKey);
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  deleteWebPackBlobs(bookKey: string, packFile: string, bumpRevision?: string): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM web_chapter_blobs WHERE book_key = ? AND pack_file = ?")
        .run(bookKey, packFile);
      this.recomputeWebCounts(bookKey);
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  upsertWenkuBookMeta(
    meta: WenkuNovelDiskMeta,
    coverInfo: { relPath: string; etag: string } | null,
    contentRevision: string,
  ): void {
    const bookKey = meta.bookKey;
    const authors = meta.authors ?? [];
    const authorsJson = JSON.stringify(authors);
    const authorsText = authors.join("\n");
    const titleJp = meta.title;
    const titleZh = meta.titleZh && meta.titleZh.trim().length > 0
      ? meta.titleZh
      : null;
    const title = titleZh ?? titleJp;
    const titleSort = (title || titleJp || "").trim().toLowerCase();
    const keywordsText = (meta.keywords ?? []).join("\n");
    const introduction = meta.introduction ?? "";
    const remoteVolumes = meta.remoteVolumes ?? [];
    const remoteTotal = remoteVolumes.length;
    const remoteGpt = remoteVolumes.filter((v) => Number(v.gpt) > 0).length;
    const remoteSakura = remoteVolumes.filter((v) => Number(v.sakura) > 0).length;
    const remoteUpdatedAt = toIsoOrNull(meta.latestPublishAt);

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO books(
             book_key, kind, provider_id, remote_id, local_format,
             title, title_jp, title_zh, title_sort, authors_json, authors_text,
             status_type, level, introduction, keywords_text,
             cover_rel_path, has_cover, cover_etag,
             remote_total_count, remote_gpt_count, remote_sakura_count,
             auto_sync_enabled, remote_updated_at, synced_at, added_at,
             content_revision
           ) VALUES(?, 'wenku', NULL, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?,
                    ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_key) DO UPDATE SET
             kind = 'wenku',
             remote_id = excluded.remote_id,
             local_format = NULL,
             title = excluded.title,
             title_jp = excluded.title_jp,
             title_zh = excluded.title_zh,
             title_sort = excluded.title_sort,
             authors_json = excluded.authors_json,
             authors_text = excluded.authors_text,
             level = excluded.level,
             introduction = excluded.introduction,
             keywords_text = excluded.keywords_text,
             cover_rel_path = excluded.cover_rel_path,
             has_cover = excluded.has_cover,
             cover_etag = excluded.cover_etag,
             remote_total_count = excluded.remote_total_count,
             remote_gpt_count = excluded.remote_gpt_count,
             remote_sakura_count = excluded.remote_sakura_count,
             auto_sync_enabled = excluded.auto_sync_enabled,
             remote_updated_at = excluded.remote_updated_at,
             synced_at = excluded.synced_at,
             added_at = excluded.added_at,
             content_revision = excluded.content_revision`,
        )
        .run(
          bookKey,
          meta.wenkuId,
          title,
          titleJp,
          titleZh,
          titleSort,
          authorsJson,
          authorsText,
          meta.level ?? null,
          introduction,
          keywordsText,
          coverInfo?.relPath ?? null,
          coverInfo ? 1 : 0,
          coverInfo?.etag ?? null,
          remoteTotal,
          remoteGpt,
          remoteSakura,
          meta.autoSyncEnabled ? 1 : 0,
          remoteUpdatedAt,
          meta.syncedAt ?? null,
          meta.addedAt,
          contentRevision,
        );

      // Ensure pending / untranslated remote volumes exist without touching
      // already-built ready volume rows.
      const upsertVolume = this.db.prepare(
        `INSERT INTO wenku_volumes(
           book_key, volume_key, volume_id, title, title_zh, format, status,
           rel_path, cover_rel_path, sort_order, total_count, gpt_count,
           sakura_count, included_langs_json, file_size, sha256, merge_rev,
           built_at, toc_json
         ) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, '[]', 0, '', 1, NULL, '[]')
         ON CONFLICT(book_key, volume_key) DO UPDATE SET
           volume_id = excluded.volume_id,
           title = excluded.title,
           title_zh = excluded.title_zh,
           format = excluded.format,
           status = excluded.status,
           sort_order = excluded.sort_order,
           total_count = excluded.total_count,
           gpt_count = excluded.gpt_count,
           sakura_count = excluded.sakura_count
         WHERE wenku_volumes.status <> 'ready'`,
      );
      const bibVolumes = meta.bibVolumes ?? [];
      for (let i = 0; i < remoteVolumes.length; i++) {
        const rv = remoteVolumes[i];
        if (rv.status === "ready") continue;
        const bib = bibVolumes[i];
        upsertVolume.run(
          bookKey,
          rv.volumeKey,
          rv.volumeId,
          bib?.title ?? rv.volumeKey,
          bib?.titleZh ?? null,
          rv.format,
          rv.status,
          i,
          Number(rv.total) || 0,
          Number(rv.gpt) || 0,
          Number(rv.sakura) || 0,
        );
      }

      this.replaceBookFolders(bookKey, meta.localFolders ?? []);
      this.replaceBookTags(bookKey, []);
      this.replaceBooksFts(
        bookKey,
        title,
        titleJp,
        authorsText,
        keywordsText || null,
        introduction,
      );
      this.recomputeWenkuCounts(bookKey);
    });
  }

  upsertWenkuVolumeSidecar(
    bookKey: string,
    sidecar: WenkuVolumeSidecarMeta,
    relPath: string,
    title: string,
    titleZh: string | null,
    coverRelPath: string | null,
    sortOrder: number,
    bumpRevision?: string,
  ): void {
    const counts = sidecar.sourceCounts ?? { total: 0, gpt: 0, sakura: 0 };
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO wenku_volumes(
             book_key, volume_key, volume_id, title, title_zh, format, status,
             rel_path, cover_rel_path, sort_order, total_count, gpt_count,
             sakura_count, included_langs_json, file_size, sha256, merge_rev,
             built_at, toc_json
           ) VALUES(?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_key, volume_key) DO UPDATE SET
             volume_id = excluded.volume_id,
             title = excluded.title,
             title_zh = excluded.title_zh,
             format = excluded.format,
             status = 'ready',
             rel_path = excluded.rel_path,
             cover_rel_path = COALESCE(
               excluded.cover_rel_path,
               wenku_volumes.cover_rel_path
             ),
             sort_order = excluded.sort_order,
             total_count = excluded.total_count,
             gpt_count = excluded.gpt_count,
             sakura_count = excluded.sakura_count,
             included_langs_json = excluded.included_langs_json,
             file_size = excluded.file_size,
             sha256 = excluded.sha256,
             merge_rev = excluded.merge_rev,
             built_at = excluded.built_at,
             toc_json = excluded.toc_json`,
        )
        .run(
          bookKey,
          sidecar.volumeKey,
          sidecar.volumeId,
          title,
          titleZh,
          sidecar.format,
          relPath,
          coverRelPath,
          Number.isFinite(sortOrder) ? Math.trunc(sortOrder) : 0,
          Number(counts.total) || 0,
          Number(counts.gpt) || 0,
          Number(counts.sakura) || 0,
          JSON.stringify(sidecar.includedLangs ?? []),
          Number(sidecar.fileSize) || 0,
          sidecar.sha256 ?? "",
          Number(sidecar.mergeRev) || 1,
          sidecar.builtAt ?? null,
          JSON.stringify(sidecar.toc ?? []),
        );
      this.recomputeWenkuCounts(bookKey);
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  deleteWenkuVolumeByRelPath(
    bookKey: string,
    relPath: string,
    bumpRevision?: string,
  ): void {
    this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT volume_key FROM wenku_volumes WHERE book_key = ? AND rel_path = ?",
        )
        .get(bookKey, relPath) as { volume_key?: unknown } | undefined;
      if (!row || typeof row.volume_key !== "string") return;
      const volumeKey = row.volume_key;
      this.db
        .prepare("DELETE FROM wenku_volumes WHERE book_key = ? AND volume_key = ?")
        .run(bookKey, volumeKey);
      this.db
        .prepare("DELETE FROM jsonl_sections WHERE book_key = ? AND volume_key = ?")
        .run(bookKey, volumeKey);
      this.recomputeWenkuCounts(bookKey);
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  updateWenkuVolumeCover(
    bookKey: string,
    volumeKey: string,
    coverRelPath: string,
    bumpRevision?: string,
  ): void {
    this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE wenku_volumes SET cover_rel_path = ?
           WHERE book_key = ? AND volume_key = ?`,
        )
        .run(coverRelPath, bookKey, volumeKey) as { changes?: number | bigint };
      const changed = Number(result?.changes ?? 0) > 0;
      if (changed && bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  clearWenkuVolumeCoverByRelPath(
    bookKey: string,
    coverRelPath: string,
    bumpRevision?: string,
  ): void {
    this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT volume_key FROM wenku_volumes
           WHERE book_key = ? AND cover_rel_path = ?
           LIMIT 1`,
        )
        .get(bookKey, coverRelPath) as { volume_key?: unknown } | undefined;
      if (!row || typeof row.volume_key !== "string") return;
      this.db
        .prepare(
          `UPDATE wenku_volumes SET cover_rel_path = NULL
           WHERE book_key = ? AND cover_rel_path = ?`,
        )
        .run(bookKey, coverRelPath);
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  upsertLocalBookMeta(
    meta: LocalBookDiskMeta,
    coverInfo: { relPath: string; etag: string } | null,
    contentRevision: string,
  ): void {
    const bookKey = meta.bookKey;
    const authors = meta.authors ?? [];
    const authorsJson = JSON.stringify(authors);
    const authorsText = authors.join("\n");
    const title = meta.title;
    const titleJp = meta.language === "ja" ? meta.title : null;
    const titleZh = meta.language === "zh" ? meta.title : null;
    const titleSort = title.trim().toLowerCase();
    const tags = meta.tags ?? [];
    const keywordsText = tags.join("\n");
    const introduction = meta.introduction ?? "";

    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO books(
             book_key, kind, provider_id, remote_id, local_format,
             title, title_jp, title_zh, title_sort, authors_json, authors_text,
             status_type, level, introduction, keywords_text,
             cover_rel_path, has_cover, cover_etag,
             remote_total_count, remote_gpt_count, remote_sakura_count,
             auto_sync_enabled, remote_updated_at, synced_at, added_at,
             content_revision, original_sha256
           ) VALUES(?, 'local', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?,
                    ?, ?, ?, 0, 0, 0, 0, NULL, NULL, ?, ?, ?)
           ON CONFLICT(book_key) DO UPDATE SET
             kind = 'local',
             local_format = excluded.local_format,
             title = excluded.title,
             title_jp = excluded.title_jp,
             title_zh = excluded.title_zh,
             title_sort = excluded.title_sort,
             authors_json = excluded.authors_json,
             authors_text = excluded.authors_text,
             introduction = excluded.introduction,
             keywords_text = excluded.keywords_text,
             cover_rel_path = excluded.cover_rel_path,
             has_cover = excluded.has_cover,
             cover_etag = excluded.cover_etag,
             auto_sync_enabled = 0,
             added_at = excluded.added_at,
             content_revision = excluded.content_revision,
             original_sha256 = excluded.original_sha256`,
        )
        .run(
          bookKey,
          meta.format,
          title,
          titleJp,
          titleZh,
          titleSort,
          authorsJson,
          authorsText,
          introduction,
          keywordsText,
          coverInfo?.relPath ?? null,
          coverInfo ? 1 : 0,
          coverInfo?.etag ?? null,
          meta.addedAt,
          contentRevision,
          meta.originalSha256,
        );

      this.replaceBookFolders(bookKey, meta.localFolders ?? []);
      this.replaceBookTags(bookKey, tags);
      this.replaceBooksFts(
        bookKey,
        title,
        titleJp,
        authorsText,
        keywordsText || null,
        introduction,
      );

      if (meta.format === "epub") {
        this.db
          .prepare(
            `UPDATE books
             SET local_unit_count = 1, local_gpt_count = 0, local_sakura_count = 0,
                 gpt_ratio = 0, sakura_ratio = 0, downloaded_ratio = 1
             WHERE book_key = ?`,
          )
          .run(bookKey);
      } else {
        this.recomputeLocalTxtCounts(bookKey, Number(meta.chapterCount) || 0);
      }
    });
  }

  upsertJsonlSections(
    bookKey: string,
    volumeKey: string,
    lines: JsonlLineIndex[],
    bumpRevision?: string,
  ): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM jsonl_sections WHERE book_key = ? AND volume_key = ?")
        .run(bookKey, volumeKey);
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO jsonl_sections(
           book_key, volume_key, section_index, chapter_id, volume_title,
           title_jp, title_zh, byte_offset, byte_length, primary_utf8_bytes,
           paragraph_count, has_jp, has_gpt, has_sakura
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const line of lines) {
        insert.run(
          bookKey,
          volumeKey,
          line.seq,
          line.chapterId,
          line.volumeTitle,
          line.titleJp,
          line.titleZh,
          line.byteOffset,
          line.byteLength,
          line.primaryUtf8Bytes,
          line.paragraphCount,
          line.hasJp ? 1 : 0,
          line.hasGpt ? 1 : 0,
          line.hasSakura ? 1 : 0,
        );
      }
      const bookRow = this.db
        .prepare("SELECT kind FROM books WHERE book_key = ?")
        .get(bookKey) as { kind?: unknown } | undefined;
      if (bookRow && bookRow.kind === "local") {
        this.recomputeLocalTxtCounts(bookKey);
      }
      if (bumpRevision !== undefined) {
        this.updateContentRevision(bookKey, bumpRevision);
      }
    });
  }

  upsertProgress(progress: ReadingProgress): void {
    const positionJson = JSON.stringify(progress);
    const fraction = Number.isFinite(progress.fraction) ? progress.fraction : 0;
    const label = progress.displayLabel ?? "";
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO reading_progress(
             book_key, source, position_json, fraction, display_label, last_read_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(book_key) DO UPDATE SET
             source = excluded.source,
             position_json = excluded.position_json,
             fraction = excluded.fraction,
             display_label = excluded.display_label,
             last_read_at = excluded.last_read_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          progress.bookKey,
          progress.source ?? "local",
          positionJson,
          fraction,
          label,
          progress.lastReadAt,
          progress.updatedAt,
        );
      this.db
        .prepare(
          `UPDATE books
           SET progress_fraction = ?, progress_label = ?, last_read_at = ?
           WHERE book_key = ?`,
        )
        .run(fraction, label, progress.lastReadAt, progress.bookKey);
    });
  }

  deleteProgress(bookKey: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM reading_progress WHERE book_key = ?").run(bookKey);
      this.db
        .prepare(
          `UPDATE books
           SET progress_fraction = 0, progress_label = NULL, last_read_at = NULL
           WHERE book_key = ?`,
        )
        .run(bookKey);
    });
  }

  deleteBook(bookKey: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM books_fts WHERE book_key = ?").run(bookKey);
      this.db.prepare("DELETE FROM books WHERE book_key = ?").run(bookKey);
      this.db
        .prepare("DELETE FROM tracked_files WHERE book_key = ?")
        .run(bookKey);
    });
  }

  upsertTrackedFile(entry: {
    relPath: string;
    kind: string;
    bookKey: string | null;
    size: number;
    mtimeMs: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO tracked_files(rel_path, kind, book_key, size, mtime_ms)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(rel_path) DO UPDATE SET
           kind = excluded.kind,
           book_key = excluded.book_key,
           size = excluded.size,
           mtime_ms = excluded.mtime_ms`,
      )
      .run(
        entry.relPath,
        entry.kind,
        entry.bookKey,
        Math.trunc(entry.size),
        Math.trunc(entry.mtimeMs),
      );
  }

  getAllTrackedFiles(): Map<string, TrackedFileEntry> {
    const map = new Map<string, TrackedFileEntry>();
    const rows = this.db
      .prepare("SELECT rel_path, kind, book_key, size, mtime_ms FROM tracked_files")
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const relPath = String(row.rel_path ?? "");
      if (!relPath) continue;
      map.set(relPath, {
        relPath,
        kind: String(row.kind ?? ""),
        bookKey: typeof row.book_key === "string" ? row.book_key : null,
        size: Number(row.size ?? 0),
        mtimeMs: Number(row.mtime_ms ?? 0),
      });
    }
    return map;
  }

  deleteTrackedFile(relPath: string): void {
    this.db.prepare("DELETE FROM tracked_files WHERE rel_path = ?").run(relPath);
  }

  setBookContentRevision(bookKey: string, revision: string): void {
    this.db
      .prepare("UPDATE books SET content_revision = ? WHERE book_key = ?")
      .run(revision, bookKey);
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  private parseBookSummaryRow(
    row: Record<string, unknown>,
    folders: string[],
    folderTitles: string[],
  ): BookSummaryDto {
    return {
      bookKey: String(row.book_key ?? ""),
      kind: String(row.kind ?? "web") as BookKind,
      providerId: typeof row.provider_id === "string" ? row.provider_id : null,
      remoteId: typeof row.remote_id === "string" ? row.remote_id : null,
      localFormat: typeof row.local_format === "string"
        ? (row.local_format as BookSummaryDto["localFormat"])
        : null,
      title: String(row.title ?? ""),
      titleJp: typeof row.title_jp === "string" ? row.title_jp : null,
      titleZh: typeof row.title_zh === "string" ? row.title_zh : null,
      authors: safeParseJsonArray(row.authors_json),
      statusType: typeof row.status_type === "string" ? row.status_type : null,
      level: typeof row.level === "string" ? row.level : null,
      hasCover: Number(row.has_cover ?? 0) !== 0,
      coverEtag: typeof row.cover_etag === "string" ? row.cover_etag : null,
      folders,
      folderTitles,
      remoteTotalCount: Number(row.remote_total_count ?? 0),
      remoteGptCount: Number(row.remote_gpt_count ?? 0),
      remoteSakuraCount: Number(row.remote_sakura_count ?? 0),
      localUnitCount: Number(row.local_unit_count ?? 0),
      localGptCount: Number(row.local_gpt_count ?? 0),
      localSakuraCount: Number(row.local_sakura_count ?? 0),
      gptRatio: Number(row.gpt_ratio ?? 0),
      sakuraRatio: Number(row.sakura_ratio ?? 0),
      downloadedRatio: Number(row.downloaded_ratio ?? 0),
      autoSyncEnabled: Number(row.auto_sync_enabled ?? 0) !== 0,
      progressFraction: Number(row.progress_fraction ?? 0),
      progressLabel: typeof row.progress_label === "string"
        ? row.progress_label
        : null,
      lastReadAt: typeof row.last_read_at === "string" ? row.last_read_at : null,
      remoteUpdatedAt: typeof row.remote_updated_at === "string"
        ? row.remote_updated_at
        : null,
      syncedAt: typeof row.synced_at === "string" ? row.synced_at : null,
      addedAt: String(row.added_at ?? ""),
    };
  }

  private getFolderAssignments(): Map<string, { ids: string[]; titles: string[] }> {
    const map = new Map<string, { ids: string[]; titles: string[] }>();
    const rows = this.db
      .prepare(
        `SELECT bf.book_key AS book_key, bf.folder_id AS folder_id, f.title AS title
         FROM book_folders bf
         JOIN folders f ON f.folder_id = bf.folder_id
         ORDER BY f.sort_order ASC, f.title ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const bookKey = String(row.book_key ?? "");
      if (!bookKey) continue;
      let entry = map.get(bookKey);
      if (!entry) {
        entry = { ids: [], titles: [] };
        map.set(bookKey, entry);
      }
      entry.ids.push(String(row.folder_id ?? ""));
      entry.titles.push(String(row.title ?? ""));
    }
    return map;
  }

  private getFolderAssignmentsForBooks(
    bookKeys: string[],
  ): Map<string, { ids: string[]; titles: string[] }> {
    const map = new Map<string, { ids: string[]; titles: string[] }>();
    if (bookKeys.length === 0) return map;
    const placeholders = bookKeys.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT bf.book_key AS book_key, bf.folder_id AS folder_id, f.title AS title
         FROM book_folders bf
         JOIN folders f ON f.folder_id = bf.folder_id
         WHERE bf.book_key IN (${placeholders})
         ORDER BY f.sort_order ASC, f.title ASC`,
      )
      .all(...bookKeys) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const bookKey = String(row.book_key ?? "");
      if (!bookKey) continue;
      let entry = map.get(bookKey);
      if (!entry) {
        entry = { ids: [], titles: [] };
        map.set(bookKey, entry);
      }
      entry.ids.push(String(row.folder_id ?? ""));
      entry.titles.push(String(row.title ?? ""));
    }
    return map;
  }

  private getFolderAssignmentsForBook(
    bookKey: string,
  ): { ids: string[]; titles: string[] } {
    const rows = this.db
      .prepare(
        `SELECT bf.folder_id AS folder_id, f.title AS title
         FROM book_folders bf
         JOIN folders f ON f.folder_id = bf.folder_id
         WHERE bf.book_key = ?
         ORDER BY f.sort_order ASC, f.title ASC`,
      )
      .all(bookKey) as Array<Record<string, unknown>>;
    const ids: string[] = [];
    const titles: string[] = [];
    for (const row of rows) {
      ids.push(String(row.folder_id ?? ""));
      titles.push(String(row.title ?? ""));
    }
    return { ids, titles };
  }

  private listFoldersWithCounts(): Array<FolderDefinition & { count: number }> {
    const rows = this.db
      .prepare(
        `SELECT f.folder_id, f.title, f.sort_order, f.created_at,
                COUNT(bf.book_key) AS count
         FROM folders f
         LEFT JOIN book_folders bf ON bf.folder_id = f.folder_id
         GROUP BY f.folder_id, f.title, f.sort_order, f.created_at
         ORDER BY f.sort_order ASC, f.title ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.folder_id ?? ""),
      title: String(row.title ?? ""),
      sortOrder: Number(row.sort_order ?? 0),
      createdAt: String(row.created_at ?? ""),
      count: Number(row.count ?? 0),
    }));
  }

  listBooks(opts: ListBooksOptions = {}): LibraryListResponse {
    const query = (opts.query ?? "").trim();
    const translation = opts.translation ?? "all";

    const buildWhere = (useFts: boolean): { where: string[]; params: SqlValue[] } => {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (query.length > 0) {
        if (query.length >= 3 && useFts) {
          const ftsQuery = `"${query.replaceAll('"', '""')}"`;
          where.push(
            `books.book_key IN (SELECT book_key FROM books_fts WHERE books_fts MATCH ?)`,
          );
          params.push(ftsQuery);
        } else {
          const pattern = `%${escapeLike(query)}%`;
          where.push(
            `(books.title LIKE ? ESCAPE '\\' OR books.title_jp LIKE ? ESCAPE '\\' OR books.authors_text LIKE ? ESCAPE '\\' OR books.keywords_text LIKE ? ESCAPE '\\')`,
          );
          params.push(pattern, pattern, pattern, pattern);
        }
      }
      if (opts.kind) {
        where.push("books.kind = ?");
        params.push(opts.kind);
      }
      if (opts.folderId) {
        where.push(
          `EXISTS (SELECT 1 FROM book_folders bf WHERE bf.book_key = books.book_key AND bf.folder_id = ?)`,
        );
        params.push(opts.folderId);
      }
      if (translation === "sakura") {
        where.push("books.local_sakura_count > 0");
      } else if (translation === "gpt") {
        where.push("books.local_gpt_count > 0");
      } else if (translation === "any_zh") {
        where.push("(books.local_gpt_count > 0 OR books.local_sakura_count > 0)");
      } else if (translation === "untranslated") {
        where.push("(books.local_gpt_count = 0 AND books.local_sakura_count = 0)");
      }
      return { where, params };
    };

    let orderBy: string;
    switch (opts.sort ?? "last_read") {
      case "updated":
        orderBy =
          "CASE WHEN books.remote_updated_at IS NULL THEN 1 ELSE 0 END ASC, books.remote_updated_at DESC, books.added_at DESC";
        break;
      case "added":
        orderBy = "books.added_at DESC, books.book_key ASC";
        break;
      case "title":
        orderBy = "books.title_sort COLLATE NOCASE ASC, books.book_key ASC";
        break;
      case "last_read":
      default:
        orderBy =
          "CASE WHEN books.last_read_at IS NULL THEN 1 ELSE 0 END ASC, books.last_read_at DESC, books.added_at DESC, books.book_key ASC";
        break;
    }

    const paginate = typeof opts.limit === "number" &&
      Number.isFinite(opts.limit) && opts.limit > 0;
    if (paginate) {
      const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit!)));
      const offset = opts.offset !== undefined && Number.isFinite(opts.offset)
        ? Math.max(0, Math.trunc(opts.offset))
        : 0;
      const runPaginated = (
        useFts: boolean,
      ): {
        rows: Array<Record<string, unknown>>;
        total: number;
      } => {
        const { where, params } = buildWhere(useFts);
        const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
        const countRow = this.db
          .prepare(`SELECT COUNT(*) AS count FROM books ${whereSql}`)
          .get(...params) as Record<string, unknown> | undefined;
        const total = Number(countRow?.count ?? 0);
        const rows = this.db
          .prepare(
            `SELECT books.* FROM books ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
          )
          .all(...params, limit, offset) as Array<Record<string, unknown>>;
        return { rows, total };
      };

      let pageRows: Array<Record<string, unknown>>;
      let total: number;
      if (query.length >= 3) {
        try {
          const page = runPaginated(true);
          pageRows = page.rows;
          total = page.total;
        } catch {
          // Never allow FTS syntax edge cases to break the library listing.
          const page = runPaginated(false);
          pageRows = page.rows;
          total = page.total;
        }
      } else {
        const page = runPaginated(false);
        pageRows = page.rows;
        total = page.total;
      }

      const keys = pageRows.map((row) => String(row.book_key ?? ""));
      const assignments = this.getFolderAssignmentsForBooks(keys);
      const items = pageRows.map((row) => {
        const key = String(row.book_key ?? "");
        const assignment = assignments.get(key);
        return this.parseBookSummaryRow(
          row,
          assignment?.ids ?? [],
          assignment?.titles ?? [],
        );
      });
      return {
        items,
        total,
        folders: this.listFoldersWithCounts(),
        offset,
        limit,
        hasMore: offset + items.length < total,
      };
    }

    const runQuery = (useFts: boolean): Array<Record<string, unknown>> => {
      const { where, params } = buildWhere(useFts);
      const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const sql = `SELECT books.* FROM books ${whereSql} ORDER BY ${orderBy}`;
      return this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    };

    let rows: Array<Record<string, unknown>>;
    if (query.length >= 3) {
      try {
        rows = runQuery(true);
      } catch {
        // Never allow FTS syntax edge cases to break the library listing.
        rows = runQuery(false);
      }
    } else {
      rows = runQuery(false);
    }

    const assignments = this.getFolderAssignments();
    const items = rows.map((row) => {
      const key = String(row.book_key ?? "");
      const assignment = assignments.get(key);
      return this.parseBookSummaryRow(
        row,
        assignment?.ids ?? [],
        assignment?.titles ?? [],
      );
    });

    return {
      items,
      total: items.length,
      folders: this.listFoldersWithCounts(),
    };
  }

  getBookSummary(bookKey: string): BookSummaryDto | null {
    const row = this.db
      .prepare("SELECT * FROM books WHERE book_key = ?")
      .get(bookKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    const assignment = this.getFolderAssignmentsForBook(bookKey);
    return this.parseBookSummaryRow(row, assignment.ids, assignment.titles);
  }

  getBookRow(bookKey: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT * FROM books WHERE book_key = ?")
      .get(bookKey) as Record<string, unknown> | undefined;
    return row ? { ...row } : null;
  }

  getWebToc(bookKey: string): WebTocEntryDto[] {
    const rows = this.db
      .prepare(
        `SELECT t.toc_index, t.chapter_id, t.is_heading, t.title_jp, t.title_zh,
                t.create_at, b.chapter_id AS blob_chapter_id,
                b.has_jp AS blob_has_jp, b.has_gpt AS blob_has_gpt,
                b.has_sakura AS blob_has_sakura
         FROM web_toc_items t
         LEFT JOIN web_chapter_blobs b
           ON b.book_key = t.book_key AND b.chapter_id = t.chapter_id
         WHERE t.book_key = ?
         ORDER BY t.toc_index ASC`,
      )
      .all(bookKey) as Array<Record<string, unknown>>;

    const out: WebTocEntryDto[] = [];
    let sectionCounter = 0;
    for (const row of rows) {
      const chapterId = typeof row.chapter_id === "string"
        ? row.chapter_id
        : null;
      const isHeading = Number(row.is_heading ?? 0) !== 0 || !chapterId;
      const sectionIndex = isHeading ? null : sectionCounter++;
      const downloaded = row.blob_chapter_id !== null &&
        row.blob_chapter_id !== undefined;
      out.push({
        tocIndex: Number(row.toc_index ?? 0),
        sectionIndex,
        chapterId,
        isHeading,
        titleJp: typeof row.title_jp === "string" ? row.title_jp : "",
        titleZh: typeof row.title_zh === "string" ? row.title_zh : null,
        createAt: typeof row.create_at === "number" ? row.create_at : null,
        downloaded,
        hasJp: downloaded && Number(row.blob_has_jp ?? 0) !== 0,
        hasGpt: downloaded && Number(row.blob_has_gpt ?? 0) !== 0,
        hasSakura: downloaded && Number(row.blob_has_sakura ?? 0) !== 0,
      });
    }
    return out;
  }

  /**
   * Derive structured volume / arc groups for a Web novel from TOC headings.
   * Returns an empty array when the TOC contains no heading rows.
   */
  getWebVolumes(
    bookKey: string,
    metaVolumes?: BookVolumeMeta[] | null,
  ): BookVolumeGroupDto[] {
    const rows = this.db
      .prepare(
        `SELECT t.toc_index, t.chapter_id, t.is_heading, t.title_jp, t.title_zh,
                b.chapter_id AS blob_chapter_id,
                b.has_gpt AS blob_has_gpt, b.has_sakura AS blob_has_sakura
         FROM web_toc_items t
         LEFT JOIN web_chapter_blobs b
           ON b.book_key = t.book_key AND b.chapter_id = t.chapter_id
         WHERE t.book_key = ?
         ORDER BY t.toc_index ASC`,
      )
      .all(bookKey) as Array<Record<string, unknown>>;

    const rowIsHeading = (row: Record<string, unknown>): boolean => {
      const chapterId = typeof row.chapter_id === "string"
        ? row.chapter_id
        : null;
      return Number(row.is_heading ?? 0) !== 0 || !chapterId;
    };
    if (!rows.some(rowIsHeading)) return [];

    const metaList = Array.isArray(metaVolumes) ? metaVolumes : [];
    const normalized = (value: string | null | undefined): string =>
      typeof value === "string" ? value.trim() : "";
    const groups: BookVolumeGroupDto[] = [];
    let current: BookVolumeGroupDto | null = null;

    for (const row of rows) {
      const tocIndex = Number(row.toc_index ?? 0);
      const chapterId = typeof row.chapter_id === "string" ? row.chapter_id : null;
      const isHeading = rowIsHeading(row);
      if (isHeading) {
        if (current) groups.push(current);
        const titleJp = typeof row.title_jp === "string" ? row.title_jp : "";
        const titleZh = typeof row.title_zh === "string" ? row.title_zh : null;
        const generatedKey = `vol-${String(groups.length + 1).padStart(2, "0")}`;
        let matched = metaList.find((mv) => mv.volumeKey === generatedKey);
        if (!matched) {
          const headingTitles = [normalized(titleJp), normalized(titleZh)]
            .filter((value) => value.length > 0);
          matched = metaList.find((mv) => {
            const metaTitles = [normalized(mv.title), normalized(mv.titleZh)]
              .filter((value) => value.length > 0);
            return metaTitles.some((title) => headingTitles.includes(title));
          });
        }
        const matchedKey = matched && typeof matched.volumeKey === "string" &&
            matched.volumeKey.length > 0
          ? matched.volumeKey
          : null;
        const volumeKey = matchedKey ?? generatedKey;
        const title = titleJp || titleZh || volumeKey;
        const resolvedTitleZh = titleZh;
        const coverFile = matched?.coverFile;
        const hasCover = typeof coverFile === "string" &&
          coverFile.trim().length > 0;
        current = {
          volumeKey,
          title,
          titleZh: resolvedTitleZh,
          hasCover,
          coverUrl: hasCover
            ? `/api/books/${encodeURIComponent(bookKey)}/cover?volumeKey=${
              encodeURIComponent(volumeKey)
            }`
            : null,
          chapterCount: 0,
          downloadedCount: 0,
          gptCount: 0,
          sakuraCount: 0,
          startTocIndex: tocIndex,
          endTocIndex: tocIndex,
        };
      } else if (current) {
        current.chapterCount += 1;
        current.endTocIndex = tocIndex;
        const downloaded = row.blob_chapter_id !== null &&
          row.blob_chapter_id !== undefined &&
          typeof row.blob_chapter_id === "string";
        if (downloaded) {
          current.downloadedCount += 1;
          if (Number(row.blob_has_gpt ?? 0) !== 0) current.gptCount += 1;
          if (Number(row.blob_has_sakura ?? 0) !== 0) current.sakuraCount += 1;
        }
      }
    }
    if (current) groups.push(current);
    return groups;
  }

  private mapWebBlobRow(row: Record<string, unknown>): WebChapterBlobInfo {
    return {
      packFile: String(row.pack_file ?? ""),
      byteOffset: Number(row.byte_offset ?? 0),
      byteLength: Number(row.byte_length ?? 0),
      seq: Number(row.seq ?? 0),
      primaryUtf8Bytes: Number(row.primary_utf8_bytes ?? 0),
      hasJp: Number(row.has_jp ?? 0) !== 0,
      hasGpt: Number(row.has_gpt ?? 0) !== 0,
      hasSakura: Number(row.has_sakura ?? 0) !== 0,
      gptGlossaryUuid: typeof row.gpt_glossary_uuid === "string"
        ? row.gpt_glossary_uuid
        : null,
      sakuraGlossaryUuid: typeof row.sakura_glossary_uuid === "string"
        ? row.sakura_glossary_uuid
        : null,
    };
  }

  getWebChapterBlob(
    bookKey: string,
    chapterId: string,
  ): WebChapterBlobInfo | null {
    const row = this.db
      .prepare(
        "SELECT * FROM web_chapter_blobs WHERE book_key = ? AND chapter_id = ?",
      )
      .get(bookKey, chapterId) as Record<string, unknown> | undefined;
    return row ? this.mapWebBlobRow(row) : null;
  }

  getWebChapterBlobs(bookKey: string): Map<string, WebChapterBlobInfo> {
    const rows = this.db
      .prepare(
        "SELECT * FROM web_chapter_blobs WHERE book_key = ? ORDER BY seq ASC, chapter_id ASC",
      )
      .all(bookKey) as Array<Record<string, unknown>>;
    const map = new Map<string, WebChapterBlobInfo>();
    for (const row of rows) {
      map.set(String(row.chapter_id ?? ""), this.mapWebBlobRow(row));
    }
    return map;
  }

  private mapWenkuVolumeRow(
    row: Record<string, unknown>,
  ): WenkuVolumeDto & {
    relPath: string | null;
    coverRelPath: string | null;
  } {
    const coverRel = typeof row.cover_rel_path === "string"
      ? row.cover_rel_path
      : null;
    const includedLangs = safeParseJsonArray(row.included_langs_json);
    const toc = safeParseJson<WenkuVolumeDto["toc"]>(row.toc_json, []);
    return {
      volumeKey: String(row.volume_key ?? ""),
      volumeId: String(row.volume_id ?? ""),
      title: String(row.title ?? ""),
      titleZh: typeof row.title_zh === "string" ? row.title_zh : null,
      format: String(row.format ?? "epub") as WenkuVolumeDto["format"],
      status: String(row.status ?? "pending") as WenkuVolumeDto["status"],
      hasCover: Boolean(coverRel && coverRel.length > 0),
      coverUrl: null,
      totalCount: Number(row.total_count ?? 0),
      gptCount: Number(row.gpt_count ?? 0),
      sakuraCount: Number(row.sakura_count ?? 0),
      includedLangs: includedLangs as WenkuVolumeDto["includedLangs"],
      fileSize: Number(row.file_size ?? 0),
      mergeRev: Number(row.merge_rev ?? 1),
      builtAt: typeof row.built_at === "string" ? row.built_at : null,
      toc: Array.isArray(toc) ? toc : [],
      relPath: typeof row.rel_path === "string" ? row.rel_path : null,
      coverRelPath: coverRel,
    };
  }

  getWenkuVolumes(
    bookKey: string,
  ): (WenkuVolumeDto & { coverRelPath: string | null })[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM wenku_volumes WHERE book_key = ? ORDER BY sort_order ASC, volume_key ASC",
      )
      .all(bookKey) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const mapped = this.mapWenkuVolumeRow(row);
      const { relPath: _relPath, ...dto } = mapped;
      return dto;
    });
  }

  getWenkuVolume(
    bookKey: string,
    volumeKey: string,
  ): (WenkuVolumeDto & {
    relPath: string | null;
    coverRelPath: string | null;
  }) | null {
    const row = this.db
      .prepare(
        "SELECT * FROM wenku_volumes WHERE book_key = ? AND volume_key = ?",
      )
      .get(bookKey, volumeKey) as Record<string, unknown> | undefined;
    return row ? this.mapWenkuVolumeRow(row) : null;
  }

  private mapJsonlSectionRow(row: Record<string, unknown>): JsonlSectionRecord {
    return {
      bookKey: String(row.book_key ?? ""),
      volumeKey: String(row.volume_key ?? ""),
      sectionIndex: Number(row.section_index ?? 0),
      chapterId: String(row.chapter_id ?? ""),
      volumeTitle: typeof row.volume_title === "string" ? row.volume_title : null,
      titleJp: typeof row.title_jp === "string" ? row.title_jp : null,
      titleZh: typeof row.title_zh === "string" ? row.title_zh : null,
      byteOffset: Number(row.byte_offset ?? 0),
      byteLength: Number(row.byte_length ?? 0),
      primaryUtf8Bytes: Number(row.primary_utf8_bytes ?? 0),
      paragraphCount: Number(row.paragraph_count ?? 0),
      hasJp: Number(row.has_jp ?? 0) !== 0,
      hasGpt: Number(row.has_gpt ?? 0) !== 0,
      hasSakura: Number(row.has_sakura ?? 0) !== 0,
    };
  }

  getJsonlSections(bookKey: string, volumeKey?: string): JsonlSectionRecord[] {
    const rows = volumeKey === undefined
      ? this.db
        .prepare(
          `SELECT * FROM jsonl_sections WHERE book_key = ?
           ORDER BY volume_key ASC, section_index ASC`,
        )
        .all(bookKey)
      : this.db
        .prepare(
          `SELECT * FROM jsonl_sections WHERE book_key = ? AND volume_key = ?
           ORDER BY section_index ASC`,
        )
        .all(bookKey, volumeKey);
    return (rows as Array<Record<string, unknown>>).map((row) =>
      this.mapJsonlSectionRow(row)
    );
  }

  getJsonlSection(
    bookKey: string,
    volumeKey: string,
    sectionIndex: number,
  ): JsonlSectionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jsonl_sections
         WHERE book_key = ? AND volume_key = ? AND section_index = ?`,
      )
      .get(bookKey, volumeKey, sectionIndex) as
        | Record<string, unknown>
        | undefined;
    return row ? this.mapJsonlSectionRow(row) : null;
  }

  getProgress(bookKey: string): ReadingProgress | null {
    const row = this.db
      .prepare("SELECT position_json FROM reading_progress WHERE book_key = ?")
      .get(bookKey) as { position_json?: unknown } | undefined;
    if (!row || typeof row.position_json !== "string") return null;
    try {
      return JSON.parse(row.position_json) as ReadingProgress;
    } catch {
      return null;
    }
  }

  getContentRevision(bookKey: string): string | null {
    const row = this.db
      .prepare("SELECT content_revision FROM books WHERE book_key = ?")
      .get(bookKey) as { content_revision?: unknown } | undefined;
    return row && typeof row.content_revision === "string"
      ? row.content_revision
      : null;
  }

  getAllBookKeysByKind(kind: BookKind): string[] {
    const rows = this.db
      .prepare("SELECT book_key FROM books WHERE kind = ? ORDER BY book_key ASC")
      .all(kind) as Array<{ book_key?: unknown }>;
    return rows
      .map((row) => (typeof row.book_key === "string" ? row.book_key : ""))
      .filter((key) => key.length > 0);
  }

  async findLocalBookBySha256(
    sha256: string,
    _store: NovelStore,
  ): Promise<string | null> {
    const row = this.db
      .prepare(
        "SELECT book_key FROM books WHERE original_sha256 = ? AND kind = 'local' LIMIT 1",
      )
      .get(sha256) as { book_key?: unknown } | undefined;
    return row && typeof row.book_key === "string" ? row.book_key : null;
  }

  getBooksCount(): { total: number; web: number; wenku: number; local: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN kind = 'web' THEN 1 ELSE 0 END), 0) AS web,
                COALESCE(SUM(CASE WHEN kind = 'wenku' THEN 1 ELSE 0 END), 0) AS wenku,
                COALESCE(SUM(CASE WHEN kind = 'local' THEN 1 ELSE 0 END), 0) AS local
         FROM books`,
      )
      .get() as Record<string, unknown> | undefined;
    return {
      total: Number(row?.total ?? 0),
      web: Number(row?.web ?? 0),
      wenku: Number(row?.wenku ?? 0),
      local: Number(row?.local ?? 0),
    };
  }
}
