// Two-Phase Cold Rebuilder + Incremental Startup Reconciler.
//
// Phase 1 reconstructs all library metadata from the canonical NovelStore
// files into library.db. Phase 2 lazily-ish builds the per-book in-book search
// cache in the background (with on-demand preemption via
// ensureBookPackIndexed). Subsequent startups reconcile changed files using
// tracked_files (rel_path, size, mtime_ms).

import { basename, join } from "@std/path";
import { unzipSync } from "fflate";
import type {
  BookKind,
  FolderDefinition,
  FoldersDiskState,
  LangKey,
  LocalBookDiskMeta,
  NoveliaEpubMergeManifest,
  ReadingProgress,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
  WenkuVolumeBibMeta,
  WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import {
  makeLocalBookKey,
  makeWebBookKey,
  makeWenkuBookKey,
  parseBookKey,
} from "@shared/models.ts";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import type { RebuildStateSnapshotDto } from "@shared/api.ts";
import type { JsonlLineIndex } from "../storage/jsonl.ts";
import { readJsonlWithOffsets, writeJsonlAtomic } from "../storage/jsonl.ts";
import {
  atomicWriteJson,
  readJsonIfExists,
  sha256Hex,
} from "../storage/fs_atomic.ts";
import {
  foldersPath,
  localBookDir,
  localChaptersJsonlPath,
  localMetaPath,
  progressDir,
  toRelPath,
  webChaptersDir,
  webMetaPath,
  wenkuBookDir,
  wenkuMetaPath,
  wenkuVolumeCoverPath,
  wenkuVolumesDir,
} from "../storage/paths.ts";
import type { NovelStore } from "../storage/store.ts";
import {
  computeTxtFingerprint,
  decodeTxtWithEncoding,
  detectTxtEncoding,
  splitTxtChapters,
  txtChaptersToJsonlRecords,
} from "../import/txt_parser.ts";
import {
  extractEpubSectionTexts,
  validateAndParseEpub,
} from "../import/epub_parser.ts";
import type { LibraryDb, TrackedFileEntry } from "./library_db.ts";
import type { SearchDb, SearchUnitInput } from "./search_db.ts";
import type { SseEventHub } from "../sync/event_hub.ts";
import type { ServerSseEvent } from "@shared/sse.ts";

const PLAN_A_MANIFEST_ENTRY = "META-INF/novelia-merge.json";

const KIND_PRIORITY: Record<string, number> = {
  folders: 0,
  web_meta: 1,
  wenku_meta: 2,
  local_meta: 3,
  cover: 4,
  local_original: 5,
  local_chapters: 6,
  web_pack: 7,
  wenku_volume_meta: 8,
  wenku_volume_jsonl: 9,
  wenku_volume_epub: 10,
  wenku_volume_cover: 11,
  progress: 20,
};

const WENKU_VOLUME_COVER_EXTENSIONS = [
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "avif",
  "svg",
] as const;

function wenkuVolumeCoverBaseName(fileName: string): string | null {
  const match = /^(.+)\.cover\.[A-Za-z0-9]+$/.exec(fileName);
  return match && match[1].length > 0 ? match[1] : null;
}

function kindPriority(kind: string): number {
  return KIND_PRIORITY[kind] ?? 50;
}

function isContentFileKind(kind: string): boolean {
  return kind !== "folders" && kind !== "progress";
}

function isSafeRelPath(value: string | null | undefined): value is string {
  if (!value || typeof value !== "string") return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || value.includes("..")) return false;
  const segments = value.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function recordToLineIndex(
  record: ChapterJsonlRecord,
  byteOffset: number,
  byteLength: number,
): JsonlLineIndex {
  return {
    seq: typeof record.seq === "number" ? record.seq : 0,
    chapterId: record.chapterId,
    volumeTitle: record.volumeTitle ?? null,
    titleJp: record.titleJp ?? null,
    titleZh: record.titleZh ?? null,
    byteOffset,
    byteLength,
    primaryUtf8Bytes:
      typeof record.primaryUtf8Bytes === "number"
        ? record.primaryUtf8Bytes
        : 256,
    paragraphCount: Array.isArray(record.paragraphs)
      ? record.paragraphs.length
      : 0,
    hasJp: Array.isArray(record.paragraphs) && record.paragraphs.length > 0,
    hasGpt: Array.isArray(record.gptParagraphs) &&
      record.gptParagraphs.length > 0,
    hasSakura: Array.isArray(record.sakuraParagraphs) &&
      record.sakuraParagraphs.length > 0,
    gptGlossaryUuid: record.gptGlossaryUuid ?? null,
    sakuraGlossaryUuid: record.sakuraGlossaryUuid ?? null,
    updatedAt: record.updatedAt ?? "",
    contentHash: record.contentHash ?? null,
  };
}

interface ScannedFile {
  relPath: string;
  absPath: string;
  kind: string;
  bookKey: string | null;
  size: number;
  mtimeMs: number;
}

interface DiskStat {
  size: number;
  mtimeMs: number;
}

async function statDisk(absPath: string): Promise<DiskStat | null> {
  try {
    const stat = await Deno.stat(absPath);
    if (!stat.isFile) return null;
    return {
      size: stat.size,
      mtimeMs: Math.trunc(stat.mtime?.getTime() ?? 0),
    };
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

async function readDirSafe(dirPath: string): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];
  try {
    for await (const entry of Deno.readDir(dirPath)) {
      entries.push(entry);
    }
  } catch (err) {
    if (
      err instanceof Deno.errors.NotFound ||
      err instanceof Deno.errors.NotADirectory
    ) {
      return [];
    }
    throw err;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return entries;
}

export interface LibraryRebuilderOptions {
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  eventHub?: SseEventHub;
}

export class LibraryRebuilder {
  private readonly store: NovelStore;
  private readonly libraryDb: LibraryDb;
  private readonly searchDb: SearchDb;
  private readonly eventHub?: SseEventHub;

  private state: RebuildStateSnapshotDto;
  private phase2Promise: Promise<void> | null = null;
  private readonly bookIndexing = new Map<string, Promise<void>>();
  private currentRevisions = new Map<string, string>();
  private fallbackCounter = 0;

  constructor(options: LibraryRebuilderOptions) {
    this.store = options.store;
    this.libraryDb = options.libraryDb;
    this.searchDb = options.searchDb;
    this.eventHub = options.eventHub;
    this.state = {
      state: "ready",
      processed: 0,
      total: 0,
      message: null,
      lastRebuiltAt: this.libraryDb.getMeta("last_rebuilt_at"),
    };
  }

  getState(): RebuildStateSnapshotDto {
    return { ...this.state };
  }

  private emit(event: ServerSseEvent): void {
    this.eventHub?.publish(event);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private fallbackRevision(bookKey: string): string {
    this.fallbackCounter++;
    return `rev-dyn-${bookKey}-${Date.now()}-${this.fallbackCounter}`;
  }

  // -------------------------------------------------------------------------
  // Startup / full rebuild entry points
  // -------------------------------------------------------------------------

  async startupBoot(): Promise<void> {
    const manifest = await this.store.ensureInitialized();
    const storeId = manifest.storeId;
    const quickOk = this.libraryDb.verifyQuickCheck();
    const compatible = quickOk && this.libraryDb.isCompatible(storeId);

    if (!compatible) {
      await this.runColdRebuild(storeId);
      return;
    }

    if (!this.searchDb.isCompatible(storeId)) {
      this.searchDb.resetSchema(storeId);
    }

    await this.reconcile();
    this.state.lastRebuiltAt = this.libraryDb.getMeta("last_rebuilt_at");
    this.state.state = "ready";
  }

  async forceFullRebuild(): Promise<void> {
    await this.waitForPhase2();
    const manifest = await this.store.ensureInitialized();
    await this.runColdRebuild(manifest.storeId);
  }

  private async runColdRebuild(storeId: string): Promise<void> {
    await this.runPhase1(storeId);
    this.libraryDb.setMeta("rebuild_state", "phase2");

    const promise = this.runPhase2().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.state = {
        ...this.state,
        state: "ready",
        message,
      };
      try {
        this.libraryDb.setMeta("rebuild_state", "ready");
      } catch {
        // Ignore.
      }
    });
    this.phase2Promise = promise;
    promise.then(() => {
      if (this.phase2Promise === promise) {
        this.phase2Promise = null;
      }
    });
  }

  async waitForPhase2(): Promise<void> {
    while (this.phase2Promise) {
      const pending = this.phase2Promise;
      try {
        await pending;
      } finally {
        if (this.phase2Promise === pending) {
          this.phase2Promise = null;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1: metadata reconstruction
  // -------------------------------------------------------------------------

  private async runPhase1(storeId: string): Promise<void> {
    this.libraryDb.resetSchema(storeId);
    this.searchDb.resetSchema(storeId);

    const files = await this.scanDiskFiles();
    const revisions = this.computeRevisions(files);
    this.currentRevisions = revisions;
    const sorted = [...files].sort((a, b) =>
      kindPriority(a.kind) - kindPriority(b.kind) ||
      a.relPath.localeCompare(b.relPath)
    );

    this.state = {
      state: "phase1",
      processed: 0,
      total: sorted.length,
      message: null,
      lastRebuiltAt: null,
    };
    this.emit({
      type: "rebuild.started",
      ts: this.nowIso(),
      phase: "phase1",
      total: sorted.length,
    });

    const processedVolumes = new Set<string>();
    for (let i = 0; i < sorted.length; i++) {
      const file = sorted[i];
      const revision = file.bookKey
        ? revisions.get(file.bookKey) ?? null
        : null;
      if (!this.markVolumeProcessed(file, processedVolumes)) {
        try {
          await this.ingestFile(file, revision);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.state.message = message;
        }
      }
      const fresh = await statDisk(file.absPath);
      this.libraryDb.upsertTrackedFile({
        relPath: file.relPath,
        kind: file.kind,
        bookKey: file.bookKey,
        size: fresh?.size ?? file.size,
        mtimeMs: fresh?.mtimeMs ?? file.mtimeMs,
      });
      this.state.processed = i + 1;
      if (sorted.length > 0) {
        this.emit({
          type: "rebuild.progress",
          ts: this.nowIso(),
          phase: "phase1",
          processed: i + 1,
          total: sorted.length,
          message: this.state.message,
        });
      }
    }
  }

  private markVolumeProcessed(
    file: ScannedFile,
    processedVolumes: Set<string>,
  ): boolean {
    if (
      file.kind !== "wenku_volume_meta" &&
      file.kind !== "wenku_volume_epub" &&
      file.kind !== "wenku_volume_jsonl"
    ) {
      return false;
    }
    const id = this.wenkuVolumeIdentity(file);
    if (!id) return false;
    if (processedVolumes.has(id)) return true;
    processedVolumes.add(id);
    return false;
  }

  private wenkuVolumeIdentity(file: {
    kind: string;
    bookKey: string | null;
    relPath: string;
  }): string | null {
    if (!file.bookKey) return null;
    const name = basename(file.relPath);
    let base = name;
    if (file.kind === "wenku_volume_meta") {
      if (!name.endsWith(".meta.json")) return null;
      base = name.slice(0, -".meta.json".length);
    } else if (name.endsWith(".epub")) {
      base = name.slice(0, -".epub".length);
    } else if (name.endsWith(".jsonl")) {
      base = name.slice(0, -".jsonl".length);
    }
    return `${file.bookKey}|${base}`;
  }

  // -------------------------------------------------------------------------
  // Phase 2: background search indexing
  // -------------------------------------------------------------------------

  private async runPhase2(): Promise<void> {
    const keys: string[] = [
      ...this.libraryDb.getAllBookKeysByKind("web"),
      ...this.libraryDb.getAllBookKeysByKind("wenku"),
      ...this.libraryDb.getAllBookKeysByKind("local"),
    ];
    const total = keys.length;
    this.state = {
      state: "phase2",
      processed: 0,
      total,
      message: null,
      lastRebuiltAt: this.state.lastRebuiltAt,
    };
    this.emit({
      type: "rebuild.started",
      ts: this.nowIso(),
      phase: "phase2",
      total,
    });

    const errors: string[] = [];
    let processed = 0;
    for (const key of keys) {
      try {
        await this.ensureBookPackIndexed(key);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      processed++;
      this.state.processed = processed;
      this.emit({
        type: "rebuild.progress",
        ts: this.nowIso(),
        phase: "phase2",
        processed,
        total,
        message: errors.length > 0 ? errors[errors.length - 1] : null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const completedAt = this.nowIso();
    this.libraryDb.setMeta("last_rebuilt_at", completedAt);
    this.libraryDb.setMeta("rebuild_state", "ready");
    this.state = {
      state: "ready",
      processed,
      total,
      message: errors.length > 0 ? errors[errors.length - 1] : null,
      lastRebuiltAt: completedAt,
    };
    this.emit({
      type: "rebuild.completed",
      ts: this.nowIso(),
      lastRebuiltAt: completedAt,
    });
  }

  async ensureBookPackIndexed(bookKey: string): Promise<void> {
    const existing = this.bookIndexing.get(bookKey);
    if (existing) {
      await existing;
      return;
    }
    const revision = this.libraryDb.getContentRevision(bookKey);
    if (!revision) return;
    if (this.searchDb.isBookIndexed(bookKey, revision)) return;

    let promise!: Promise<void>;
    promise = (async () => {
      const units = await this.buildSearchUnitsForBook(bookKey);
      await this.searchDb.ensureBookIndexed(bookKey, revision, () =>
        Promise.resolve(units));
    })();
    this.bookIndexing.set(bookKey, promise);
    try {
      await promise;
    } finally {
      if (this.bookIndexing.get(bookKey) === promise) {
        this.bookIndexing.delete(bookKey);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Incremental reconciliation
  // -------------------------------------------------------------------------

  async reconcile(): Promise<{ added: number; updated: number; removed: number }> {
    const files = await this.scanDiskFiles();
    const revisions = this.computeRevisions(files);
    this.currentRevisions = revisions;
    const currentMap = new Map<string, ScannedFile>();
    for (const file of files) currentMap.set(file.relPath, file);
    const tracked = this.libraryDb.getAllTrackedFiles();

    const changed: Array<{ file: ScannedFile; isNew: boolean }> = [];
    for (const file of files) {
      const prev = tracked.get(file.relPath);
      if (!prev) {
        changed.push({ file, isNew: true });
      } else if (prev.size !== file.size || prev.mtimeMs !== file.mtimeMs) {
        changed.push({ file, isNew: false });
      }
    }
    const deleted: TrackedFileEntry[] = [];
    for (const entry of tracked.values()) {
      if (!currentMap.has(entry.relPath)) deleted.push(entry);
    }

    changed.sort((a, b) =>
      kindPriority(a.file.kind) - kindPriority(b.file.kind) ||
      a.file.relPath.localeCompare(b.file.relPath)
    );
    deleted.sort((a, b) =>
      kindPriority(a.kind) - kindPriority(b.kind) ||
      a.relPath.localeCompare(b.relPath)
    );

    const total = changed.length + deleted.length;
    const previousLastRebuilt = this.libraryDb.getMeta("last_rebuilt_at");
    this.state = {
      state: "reconciling",
      processed: 0,
      total,
      message: null,
      lastRebuiltAt: previousLastRebuilt,
    };
    if (total > 0) {
      this.emit({
        type: "rebuild.started",
        ts: this.nowIso(),
        phase: "reconciling",
        total,
      });
    }

    let added = 0;
    let updated = 0;
    let removed = 0;
    let processed = 0;
    const processedVolumes = new Set<string>();

    for (const { file, isNew } of changed) {
      const revision = file.bookKey
        ? revisions.get(file.bookKey) ?? null
        : null;
      if (!this.markVolumeProcessed(file, processedVolumes)) {
        try {
          await this.ingestFile(file, revision);
          if (
            file.bookKey && file.kind !== "progress" &&
            file.kind !== "folders"
          ) {
            this.searchDb.invalidateBook(file.bookKey);
          }
        } catch (err) {
          this.state.message = err instanceof Error ? err.message : String(err);
        }
      }
      const freshStat = await statDisk(file.absPath);
      this.libraryDb.upsertTrackedFile({
        relPath: file.relPath,
        kind: file.kind,
        bookKey: file.bookKey,
        size: freshStat?.size ?? file.size,
        mtimeMs: freshStat?.mtimeMs ?? file.mtimeMs,
      });
      processed++;
      if (isNew) added++;
      else updated++;
      this.state.processed = processed;
      this.emit({
        type: "rebuild.progress",
        ts: this.nowIso(),
        phase: "reconciling",
        processed,
        total,
        message: this.state.message,
      });
    }

    for (const entry of deleted) {
      this.libraryDb.deleteTrackedFile(entry.relPath);
      try {
        await this.handleDeletedTracked(entry, revisions);
        if (
          entry.bookKey && entry.kind !== "progress" && entry.kind !== "folders"
        ) {
          this.searchDb.invalidateBook(entry.bookKey);
        }
      } catch (err) {
        this.state.message = err instanceof Error ? err.message : String(err);
      }
      processed++;
      removed++;
      this.state.processed = processed;
      this.emit({
        type: "rebuild.progress",
        ts: this.nowIso(),
        phase: "reconciling",
        processed,
        total,
        message: this.state.message,
      });
    }

    this.state = {
      state: "ready",
      processed,
      total,
      message: this.state.message,
      lastRebuiltAt: this.libraryDb.getMeta("last_rebuilt_at") ??
        previousLastRebuilt,
    };
    return { added, updated, removed };
  }

  // -------------------------------------------------------------------------
  // Disk scanning / revisions / tracking
  // -------------------------------------------------------------------------

  private async scanDiskFiles(): Promise<ScannedFile[]> {
    const dataRoot = this.store.dataRoot;
    const out: ScannedFile[] = [];

    const addFile = async (
      absPath: string,
      kind: string,
      bookKey: string | null,
    ): Promise<void> => {
      const st = await statDisk(absPath);
      if (!st) return;
      out.push({
        relPath: toRelPath(dataRoot, absPath),
        absPath,
        kind,
        bookKey,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    };

    // state/folders.json
    await addFile(foldersPath(dataRoot), "folders", null);

    // state/progress/*.json
    const progDir = progressDir(dataRoot);
    for (const entry of await readDirSafe(progDir)) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      const abs = join(progDir, entry.name);
      let bookKey: string | null = null;
      try {
        const progress = await readJsonIfExists<ReadingProgress>(abs);
        if (progress && typeof progress.bookKey === "string") {
          bookKey = progress.bookKey;
        }
      } catch {
        bookKey = null;
      }
      await addFile(abs, "progress", bookKey);
    }

    // web/<provider>/<novel>/
    const webRoot = join(dataRoot, "web");
    for (const providerEntry of await readDirSafe(webRoot)) {
      if (!providerEntry.isDirectory) continue;
      const providerDir = join(webRoot, providerEntry.name);
      for (const novelEntry of await readDirSafe(providerDir)) {
        if (!novelEntry.isDirectory) continue;
        const bookDir = join(providerDir, novelEntry.name);
        const metaAbs = join(bookDir, "meta.json");
        let meta: WebNovelDiskMeta | null = null;
        try {
          meta = await readJsonIfExists<WebNovelDiskMeta>(metaAbs);
        } catch {
          meta = null;
        }
        if (!meta) continue;
        const bookKey = meta.bookKey ||
          makeWebBookKey(
            meta.providerId || providerEntry.name,
            meta.novelId || novelEntry.name,
          );
        await addFile(metaAbs, "web_meta", bookKey);
        const chaptersDir = join(bookDir, "chapters");
        for (const packEntry of await readDirSafe(chaptersDir)) {
          if (!packEntry.isFile || !packEntry.name.endsWith(".jsonl")) continue;
          await addFile(join(chaptersDir, packEntry.name), "web_pack", bookKey);
        }
      }
    }

    // wenku/<wenkuId>/
    const wenkuRoot = join(dataRoot, "wenku");
    for (const wenkuEntry of await readDirSafe(wenkuRoot)) {
      if (!wenkuEntry.isDirectory) continue;
      const bookDir = join(wenkuRoot, wenkuEntry.name);
      const metaAbs = join(bookDir, "meta.json");
      let meta: WenkuNovelDiskMeta | null = null;
      try {
        meta = await readJsonIfExists<WenkuNovelDiskMeta>(metaAbs);
      } catch {
        meta = null;
      }
      if (!meta) continue;
      const bookKey = meta.bookKey || makeWenkuBookKey(meta.wenkuId);
      await addFile(metaAbs, "wenku_meta", bookKey);
      if (isSafeRelPath(meta.coverFile ?? null)) {
        await addFile(join(bookDir, meta.coverFile as string), "cover", bookKey);
      }
      const volumesDir = join(bookDir, "volumes");
      for (const volEntry of await readDirSafe(volumesDir)) {
        // Ignore per-volume asset directories (volumes/<volKey>.assets/) and
        // anything nested under them so assets are never treated as volumes.
        if (volEntry.name.endsWith(".assets")) continue;
        if (!volEntry.isFile) continue;
        const abs = join(volumesDir, volEntry.name);
        if (wenkuVolumeCoverBaseName(volEntry.name)) {
          await addFile(abs, "wenku_volume_cover", bookKey);
        } else if (volEntry.name.endsWith(".meta.json")) {
          await addFile(abs, "wenku_volume_meta", bookKey);
        } else if (volEntry.name.endsWith(".epub")) {
          await addFile(abs, "wenku_volume_epub", bookKey);
        } else if (volEntry.name.endsWith(".jsonl")) {
          await addFile(abs, "wenku_volume_jsonl", bookKey);
        }
      }
    }

    // local/<localId>/
    const localRoot = join(dataRoot, "local");
    for (const localEntry of await readDirSafe(localRoot)) {
      if (!localEntry.isDirectory) continue;
      const bookDir = join(localRoot, localEntry.name);
      const metaAbs = join(bookDir, "meta.json");
      let meta: LocalBookDiskMeta | null = null;
      try {
        meta = await readJsonIfExists<LocalBookDiskMeta>(metaAbs);
      } catch {
        meta = null;
      }
      if (!meta) continue;
      const bookKey = meta.bookKey || makeLocalBookKey(meta.localId);
      await addFile(metaAbs, "local_meta", bookKey);
      const origName = meta.originalFile ||
        (meta.format === "epub" ? "original.epub" : "original.txt");
      if (isSafeRelPath(origName)) {
        await addFile(join(bookDir, origName), "local_original", bookKey);
      }
      if (meta.format === "txt") {
        await addFile(
          localChaptersJsonlPath(dataRoot, meta.localId),
          "local_chapters",
          bookKey,
        );
      }
      if (isSafeRelPath(meta.coverFile ?? null)) {
        await addFile(join(bookDir, meta.coverFile as string), "cover", bookKey);
      }
    }

    return out;
  }

  private computeRevisions(files: ScannedFile[]): Map<string, string> {
    const grouped = new Map<string, ScannedFile[]>();
    for (const file of files) {
      if (!file.bookKey || !isContentFileKind(file.kind)) continue;
      let list = grouped.get(file.bookKey);
      if (!list) {
        list = [];
        grouped.set(file.bookKey, list);
      }
      list.push(file);
    }
    const revisions = new Map<string, string>();
    for (const [bookKey, list] of grouped) {
      list.sort((a, b) => a.relPath.localeCompare(b.relPath));
      let totalSize = 0;
      let maxMtime = 0;
      let hash = 2166136261;
      const parts: string[] = [];
      for (const file of list) {
        totalSize += file.size;
        maxMtime = Math.max(maxMtime, file.mtimeMs);
        parts.push(`${file.relPath}:${file.size}:${file.mtimeMs}`);
      }
      const payload = parts.join("|");
      for (let i = 0; i < payload.length; i++) {
        hash ^= payload.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      revisions.set(
        bookKey,
        `rev-${list.length}-${totalSize}-${maxMtime}-${
          (hash >>> 0).toString(16)
        }`,
      );
    }
    return revisions;
  }

  // -------------------------------------------------------------------------
  // File ingestion handlers
  // -------------------------------------------------------------------------

  private async readIndexedLines(filePath: string): Promise<JsonlLineIndex[]> {
    const entries = await readJsonlWithOffsets(filePath);
    return entries.map((entry) =>
      recordToLineIndex(entry.record, entry.byteOffset, entry.byteLength)
    );
  }

  private async resolveCoverInfo(
    bookKey: string,
    coverFile: string | null | undefined,
  ): Promise<{ relPath: string; etag: string } | null> {
    if (!coverFile) return null;
    try {
      const resolved = await this.store.resolveCoverFile(bookKey, coverFile);
      if (!resolved) return null;
      return { relPath: coverFile, etag: resolved.etag };
    } catch {
      return null;
    }
  }

  private async ingestFile(
    file: ScannedFile,
    revision: string | null,
  ): Promise<void> {
    const dataRoot = this.store.dataRoot;
    switch (file.kind) {
      case "folders": {
        const state = await readJsonIfExists<FoldersDiskState>(file.absPath);
        if (state && Array.isArray(state.folders)) {
          this.libraryDb.syncFolders(state.folders as FolderDefinition[]);
        }
        return;
      }
      case "progress": {
        const progress = await readJsonIfExists<ReadingProgress>(file.absPath);
        if (!progress || typeof progress.bookKey !== "string") return;
        if (!this.libraryDb.getBookRow(progress.bookKey)) return;
        this.libraryDb.upsertProgress(progress);
        return;
      }
      case "web_meta": {
        let meta = await readJsonIfExists<WebNovelDiskMeta>(file.absPath);
        if (!meta) return;
        if (!meta.bookKey) {
          meta = {
            ...meta,
            bookKey: makeWebBookKey(meta.providerId, meta.novelId),
          };
        }
        const rev = file.bookKey
          ? this.currentRevisions.get(file.bookKey) ?? revision
          : revision;
        this.libraryDb.upsertWebBookMeta(
          meta,
          rev ?? this.fallbackRevision(meta.bookKey),
        );
        return;
      }
      case "web_pack": {
        const bookKey = file.bookKey;
        if (!bookKey) return;
        if (!this.libraryDb.getBookRow(bookKey)) return;
        const lines = await this.readIndexedLines(file.absPath);
        const packName = basename(file.absPath);
        const rev = this.currentRevisions.get(bookKey) ?? revision ??
          this.fallbackRevision(bookKey);
        this.libraryDb.upsertWebPackBlobs(bookKey, packName, lines, rev);
        return;
      }
      case "wenku_meta": {
        let meta = await readJsonIfExists<WenkuNovelDiskMeta>(file.absPath);
        if (!meta) return;
        if (!meta.bookKey) {
          meta = { ...meta, bookKey: makeWenkuBookKey(meta.wenkuId) };
        }
        const coverInfo = await this.resolveCoverInfo(meta.bookKey, meta.coverFile);
        const rev = this.currentRevisions.get(meta.bookKey) ?? revision ??
          this.fallbackRevision(meta.bookKey);
        this.libraryDb.upsertWenkuBookMeta(meta, coverInfo, rev);
        return;
      }
      case "wenku_volume_meta":
      case "wenku_volume_epub":
      case "wenku_volume_jsonl": {
        await this.ingestWenkuVolumeFile(file, revision);
        return;
      }
      case "wenku_volume_cover": {
        await this.ingestWenkuVolumeCoverFile(file, revision);
        return;
      }
      case "local_meta": {
        let meta = await readJsonIfExists<LocalBookDiskMeta>(file.absPath);
        if (!meta) return;
        if (!meta.bookKey) {
          meta = { ...meta, bookKey: makeLocalBookKey(meta.localId) };
        }
        const coverInfo = await this.resolveCoverInfo(meta.bookKey, meta.coverFile);
        const rev = this.currentRevisions.get(meta.bookKey) ?? revision ??
          this.fallbackRevision(meta.bookKey);
        this.libraryDb.upsertLocalBookMeta(meta, coverInfo, rev);
        if (meta.format === "txt") {
          await this.ingestLocalTxtContent(meta, rev);
        }
        return;
      }
      case "local_original": {
        if (!file.bookKey) return;
        const parsed = parseBookKey(file.bookKey);
        if (!parsed || parsed.kind !== "local") return;
        const meta = await readJsonIfExists<LocalBookDiskMeta>(
          localMetaPath(dataRoot, parsed.localId),
        );
        if (!meta) return;
        const normalized = meta.bookKey
          ? meta
          : { ...meta, bookKey: makeLocalBookKey(meta.localId) };
        const rev = this.currentRevisions.get(normalized.bookKey) ?? revision ??
          this.fallbackRevision(normalized.bookKey);
        if (normalized.format === "txt") {
          await this.ingestLocalTxtContent(normalized, rev);
        } else {
          const coverInfo = await this.resolveCoverInfo(
            normalized.bookKey,
            normalized.coverFile,
          );
          this.libraryDb.upsertLocalBookMeta(normalized, coverInfo, rev);
        }
        return;
      }
      case "local_chapters": {
        if (!file.bookKey) return;
        const parsed = parseBookKey(file.bookKey);
        if (!parsed || parsed.kind !== "local") return;
        const meta = await readJsonIfExists<LocalBookDiskMeta>(
          localMetaPath(dataRoot, parsed.localId),
        );
        if (!meta) return;
        const normalized = meta.bookKey
          ? meta
          : { ...meta, bookKey: makeLocalBookKey(meta.localId) };
        if (normalized.format !== "txt") return;
        if (!this.libraryDb.getBookRow(normalized.bookKey)) return;
        const rev = this.currentRevisions.get(normalized.bookKey) ?? revision ??
          this.fallbackRevision(normalized.bookKey);
        await this.ingestLocalTxtContent(normalized, rev);
        return;
      }
      case "cover": {
        if (!file.bookKey) return;
        const parsed = parseBookKey(file.bookKey);
        if (!parsed) return;
        if (parsed.kind === "wenku") {
          let meta = await readJsonIfExists<WenkuNovelDiskMeta>(
            wenkuMetaPath(dataRoot, parsed.wenkuId),
          );
          if (!meta) return;
          if (!meta.bookKey) {
            meta = { ...meta, bookKey: makeWenkuBookKey(meta.wenkuId) };
          }
          const coverInfo = await this.resolveCoverInfo(
            meta.bookKey,
            meta.coverFile,
          );
          const rev = this.currentRevisions.get(meta.bookKey) ?? revision ??
            this.fallbackRevision(meta.bookKey);
          this.libraryDb.upsertWenkuBookMeta(meta, coverInfo, rev);
        } else if (parsed.kind === "local") {
          let meta = await readJsonIfExists<LocalBookDiskMeta>(
            localMetaPath(dataRoot, parsed.localId),
          );
          if (!meta) return;
          if (!meta.bookKey) {
            meta = { ...meta, bookKey: makeLocalBookKey(meta.localId) };
          }
          const coverInfo = await this.resolveCoverInfo(
            meta.bookKey,
            meta.coverFile,
          );
          const rev = this.currentRevisions.get(meta.bookKey) ?? revision ??
            this.fallbackRevision(meta.bookKey);
          this.libraryDb.upsertLocalBookMeta(meta, coverInfo, rev);
        }
        return;
      }
      default:
        return;
    }
  }

  private async ingestLocalTxtContent(
    meta: LocalBookDiskMeta,
    revision: string | null,
  ): Promise<void> {
    const rev = revision ?? this.fallbackRevision(meta.bookKey);
    const lines = await this.ensureLocalTxtChapters(meta, rev);
    this.libraryDb.upsertJsonlSections(meta.bookKey, "", lines, rev);
  }

  private async ensureLocalTxtChapters(
    meta: LocalBookDiskMeta,
    _revision: string | null,
  ): Promise<JsonlLineIndex[]> {
    const dataRoot = this.store.dataRoot;
    const bookDir = localBookDir(dataRoot, meta.localId);
    const origName = meta.originalFile || "original.txt";
    const origPath = join(bookDir, origName);
    const chaptersPath = localChaptersJsonlPath(dataRoot, meta.localId);

    let bytes: Uint8Array | null = null;
    try {
      bytes = await Deno.readFile(origPath);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
      bytes = null;
    }
    if (!bytes) {
      try {
        return await this.readIndexedLines(chaptersPath);
      } catch {
        return [];
      }
    }

    let chaptersExists = false;
    try {
      const st = await Deno.stat(chaptersPath);
      chaptersExists = st.isFile;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }

    const config = meta.txtSplitConfig ?? {
      preset: "auto" as const,
      customRegex: null,
      fallbackChars: 12_000,
    };
    let effectiveEncoding = meta.encodingOverride ?? meta.detectedEncoding ??
      null;
    if (!effectiveEncoding) {
      try {
        effectiveEncoding = detectTxtEncoding(bytes).detectedEncoding;
      } catch {
        effectiveEncoding = "utf-8";
      }
    }
    const actualSha = await sha256Hex(bytes);
    let computedFingerprint: string;
    try {
      computedFingerprint = await computeTxtFingerprint(
        actualSha,
        effectiveEncoding,
        config,
      );
    } catch {
      computedFingerprint = actualSha;
    }
    const originalChanged = !!meta.originalSha256 &&
      meta.originalSha256 !== actualSha;
    const fingerprintMismatch = !!meta.chaptersFingerprint &&
      meta.chaptersFingerprint !== computedFingerprint;
    const mustRegenerate = !chaptersExists || originalChanged ||
      fingerprintMismatch;

    if (!mustRegenerate) {
      return await this.readIndexedLines(chaptersPath);
    }

    const decoded = decodeTxtWithEncoding(bytes, effectiveEncoding);
    const chapters = splitTxtChapters(decoded, config);
    const nowIso = meta.updatedAt || meta.addedAt || new Date(0).toISOString();
    const records = txtChaptersToJsonlRecords(chapters, meta.language, nowIso);
    const lines = await writeJsonlAtomic(dataRoot, chaptersPath, records);
    try {
      const st = await Deno.stat(chaptersPath);
      this.libraryDb.upsertTrackedFile({
        relPath: toRelPath(dataRoot, chaptersPath),
        kind: "local_chapters",
        bookKey: meta.bookKey,
        size: st.size,
        mtimeMs: Math.trunc(st.mtime?.getTime() ?? 0),
      });
    } catch {
      // Best-effort tracking; the next reconcile will pick it up.
    }
    return lines;
  }

  private async ingestWenkuVolumeFile(
    file: ScannedFile,
    revision: string | null,
  ): Promise<void> {
    const bookKey = file.bookKey;
    if (!bookKey) return;
    const parsed = parseBookKey(bookKey);
    if (!parsed || parsed.kind !== "wenku") return;
    const dataRoot = this.store.dataRoot;
    const volDirAbs = wenkuVolumesDir(dataRoot, parsed.wenkuId);
    const fileName = basename(file.absPath);
    if (file.kind === "wenku_volume_meta") {
      if (!fileName.endsWith(".meta.json")) return;
      const base = fileName.slice(0, -".meta.json".length);
      await this.ingestWenkuVolume({
        bookKey,
        wenkuId: parsed.wenkuId,
        volumeKeyHint: base,
        sidecarPath: file.absPath,
        volumeAbsPath: null,
        revision,
      });
      return;
    }
    if (fileName.endsWith(".epub")) {
      const base = fileName.slice(0, -".epub".length);
      await this.ingestWenkuVolume({
        bookKey,
        wenkuId: parsed.wenkuId,
        volumeKeyHint: base,
        sidecarPath: join(volDirAbs, `${base}.meta.json`),
        volumeAbsPath: file.absPath,
        revision,
      });
      return;
    }
    if (fileName.endsWith(".jsonl")) {
      const base = fileName.slice(0, -".jsonl".length);
      await this.ingestWenkuVolume({
        bookKey,
        wenkuId: parsed.wenkuId,
        volumeKeyHint: base,
        sidecarPath: join(volDirAbs, `${base}.meta.json`),
        volumeAbsPath: file.absPath,
        revision,
      });
    }
  }

  private async ingestWenkuVolumeCoverFile(
    file: ScannedFile,
    revision: string | null,
  ): Promise<void> {
    const bookKey = file.bookKey;
    if (!bookKey) return;
    const parsed = parseBookKey(bookKey);
    if (!parsed || parsed.kind !== "wenku") return;
    const volumeKey = wenkuVolumeCoverBaseName(basename(file.absPath));
    if (!volumeKey) return;
    const rev = this.currentRevisions.get(bookKey) ?? revision ??
      this.fallbackRevision(bookKey);
    this.libraryDb.updateWenkuVolumeCover(
      bookKey,
      volumeKey,
      toRelPath(this.store.dataRoot, file.absPath),
      rev,
    );
  }

  private async ingestWenkuVolume(opts: {
    bookKey: string;
    wenkuId: string;
    volumeKeyHint: string;
    sidecarPath: string;
    volumeAbsPath: string | null;
    revision: string | null;
  }): Promise<void> {
    const dataRoot = this.store.dataRoot;
    const volDirAbs = join(wenkuBookDir(dataRoot, opts.wenkuId), "volumes");

    let sidecar: WenkuVolumeSidecarMeta | null = null;
    try {
      sidecar = await readJsonIfExists<WenkuVolumeSidecarMeta>(
        opts.sidecarPath,
      );
    } catch {
      sidecar = null;
    }

    let volumeAbsPath = opts.volumeAbsPath;
    if (!volumeAbsPath) {
      const candidates: string[] = [];
      if (sidecar && typeof sidecar.file === "string" && isSafeRelPath(sidecar.file)) {
        candidates.push(join(volDirAbs, sidecar.file));
      }
      candidates.push(join(volDirAbs, `${opts.volumeKeyHint}.jsonl`));
      candidates.push(join(volDirAbs, `${opts.volumeKeyHint}.epub`));
      for (const candidate of candidates) {
        if (await statDisk(candidate)) {
          volumeAbsPath = candidate;
          break;
        }
      }
    }
    if (!volumeAbsPath) return;
    const volumeStat = await statDisk(volumeAbsPath);
    if (!volumeStat) return;

    const isEpub = volumeAbsPath.toLowerCase().endsWith(".epub");
    if (!sidecar) {
      if (isEpub) {
        const bytes = await Deno.readFile(volumeAbsPath);
        sidecar = await this.deriveWenkuEpubSidecar(
          bytes,
          opts.volumeKeyHint,
          volumeAbsPath,
        );
      } else {
        sidecar = await this.deriveWenkuJsonlSidecar(
          volumeStat.size,
          volumeAbsPath,
          opts.volumeKeyHint,
        );
      }
      try {
        await atomicWriteJson(dataRoot, opts.sidecarPath, sidecar);
        const st = await statDisk(opts.sidecarPath);
        if (st) {
          this.libraryDb.upsertTrackedFile({
            relPath: toRelPath(dataRoot, opts.sidecarPath),
            kind: "wenku_volume_meta",
            bookKey: opts.bookKey,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      } catch {
        // Best-effort sidecar persistence.
      }
    }

    const volumeKey = sidecar.volumeKey || opts.volumeKeyHint;
    const normalizedSidecar: WenkuVolumeSidecarMeta = {
      ...sidecar,
      volumeKey,
      volumeId: sidecar.volumeId || volumeKey,
      file: sidecar.file || basename(volumeAbsPath),
      sourceCounts: sidecar.sourceCounts ?? { total: 0, gpt: 0, sakura: 0 },
      includedLangs: Array.isArray(sidecar.includedLangs)
        ? sidecar.includedLangs
        : [],
      toc: Array.isArray(sidecar.toc) ? sidecar.toc : [],
    };

    let meta: WenkuNovelDiskMeta | null = null;
    try {
      meta = await readJsonIfExists<WenkuNovelDiskMeta>(
        wenkuMetaPath(dataRoot, opts.wenkuId),
      );
    } catch {
      meta = null;
    }
    const { bib } = this.findWenkuVolumeBib(
      meta,
      volumeKey,
      normalizedSidecar.volumeId,
    );
    const coverRelPath = await this.resolveWenkuVolumeCoverRelPath(
      dataRoot,
      opts.wenkuId,
      volumeKey,
      normalizedSidecar.coverFile ?? null,
      bib?.coverFile ?? null,
    );
    const presentation = this.resolveWenkuVolumePresentation(
      meta,
      volumeKey,
      normalizedSidecar.volumeId,
      opts.volumeKeyHint,
      normalizedSidecar,
      coverRelPath,
    );
    const relPath = toRelPath(dataRoot, volumeAbsPath);
    const rev = opts.revision ?? this.currentRevisions.get(opts.bookKey) ??
      this.fallbackRevision(opts.bookKey);

    this.libraryDb.upsertWenkuVolumeSidecar(
      opts.bookKey,
      normalizedSidecar,
      relPath,
      presentation.title,
      presentation.titleZh,
      presentation.coverRelPath,
      presentation.sortOrder,
      rev,
    );

    if (normalizedSidecar.format === "jsonl") {
      const lines = await this.readIndexedLines(volumeAbsPath);
      this.libraryDb.upsertJsonlSections(
        opts.bookKey,
        volumeKey,
        lines,
        rev,
      );
    }
  }

  private findWenkuVolumeBib(
    meta: WenkuNovelDiskMeta | null,
    volumeKey: string,
    volumeId: string,
  ): { bib: WenkuVolumeBibMeta | undefined; index: number } {
    const remoteVolumes = meta?.remoteVolumes ?? [];
    let index = remoteVolumes.findIndex((rv) =>
      rv.volumeKey === volumeKey || rv.volumeId === volumeId
    );
    if (index < 0) {
      index = remoteVolumes.findIndex((rv) => rv.volumeKey === volumeKey);
    }
    const bibVolumes = meta?.bibVolumes ?? [];
    let bib = index >= 0 ? bibVolumes[index] : undefined;
    if (!bib) {
      bib = bibVolumes.find((entry) =>
        !!entry.asin && (entry.asin === volumeId || entry.asin === volumeKey)
      );
    }
    if (!bib && bibVolumes.length === 1) bib = bibVolumes[0];
    return { bib, index };
  }

  private async resolveBookRelativeFileRelPath(
    dataRoot: string,
    bookDir: string,
    candidate: string | null | undefined,
  ): Promise<string | null> {
    if (!isSafeRelPath(candidate)) return null;
    const insideBook = join(bookDir, candidate);
    if (await statDisk(insideBook)) {
      return toRelPath(dataRoot, insideBook);
    }
    const fromDataRoot = join(dataRoot, candidate);
    if (await statDisk(fromDataRoot)) {
      return toRelPath(dataRoot, fromDataRoot);
    }
    return null;
  }

  private async resolveWenkuVolumeCoverRelPath(
    dataRoot: string,
    wenkuId: string,
    volumeKey: string,
    sidecarCoverFile: string | null | undefined,
    bibCoverFile: string | null | undefined,
  ): Promise<string | null> {
    const bookDir = wenkuBookDir(dataRoot, wenkuId);
    for (const candidate of [sidecarCoverFile, bibCoverFile]) {
      const resolved = await this.resolveBookRelativeFileRelPath(
        dataRoot,
        bookDir,
        candidate,
      );
      if (resolved) return resolved;
    }
    for (const ext of WENKU_VOLUME_COVER_EXTENSIONS) {
      const absPath = wenkuVolumeCoverPath(dataRoot, wenkuId, volumeKey, ext);
      if (await statDisk(absPath)) {
        return toRelPath(dataRoot, absPath);
      }
    }
    return null;
  }

  private resolveWenkuVolumePresentation(
    meta: WenkuNovelDiskMeta | null,
    volumeKey: string,
    volumeId: string,
    fallbackTitle: string,
    sidecar: WenkuVolumeSidecarMeta | null = null,
    resolvedCoverRelPath?: string | null,
  ): {
    title: string;
    titleZh: string | null;
    coverRelPath: string | null;
    sortOrder: number;
  } {
    const { bib, index } = this.findWenkuVolumeBib(meta, volumeKey, volumeId);
    const title = bib?.title || sidecar?.title || fallbackTitle || volumeKey;
    const titleZh = bib?.titleZh || sidecar?.titleZh || null;
    const coverRelPath = resolvedCoverRelPath !== undefined
      ? resolvedCoverRelPath
      : (isSafeRelPath(bib?.coverFile ?? null) ? bib!.coverFile as string : null);
    return {
      title,
      titleZh,
      coverRelPath,
      sortOrder: index >= 0 ? index : 0,
    };
  }

  private async deriveWenkuEpubSidecar(
    bytes: Uint8Array,
    volumeKeyHint: string,
    volumeAbsPath: string,
  ): Promise<WenkuVolumeSidecarMeta> {
    const parsed = validateAndParseEpub(bytes);
    let embedded: Partial<NoveliaEpubMergeManifest> | null = null;
    try {
      const zip = unzipSync(bytes);
      const raw = zip[PLAN_A_MANIFEST_ENTRY];
      if (raw) {
        const text = new TextDecoder().decode(raw);
        const parsedManifest = JSON.parse(text);
        if (parsedManifest && typeof parsedManifest === "object") {
          embedded = parsedManifest as Partial<NoveliaEpubMergeManifest>;
        }
      }
    } catch {
      embedded = null;
    }

    let total = 0;
    let gpt = 0;
    let sakura = 0;
    const embeddedCounts = embedded?.counts;
    if (
      embeddedCounts && typeof embeddedCounts === "object" &&
      Number.isFinite(Number(embeddedCounts.total))
    ) {
      total = Number(embeddedCounts.total) || 0;
      gpt = Number(embeddedCounts.gpt) || 0;
      sakura = Number(embeddedCounts.sakura) || 0;
    } else {
      try {
        const sections = extractEpubSectionTexts(bytes);
        total = sections.length;
        gpt = sections.filter((sec) =>
          sec.gptParagraphs.some((p) => p.trim().length > 0)
        ).length;
        sakura = sections.filter((sec) =>
          sec.sakuraParagraphs.some((p) => p.trim().length > 0)
        ).length;
      } catch {
        total = parsed.spineCount;
      }
    }

    const includedLangs: LangKey[] = ["jp"];
    if (gpt > 0) includedLangs.push("gpt");
    if (sakura > 0) includedLangs.push("sakura");
    let builtAt = new Date(0).toISOString();
    try {
      const st = await Deno.stat(volumeAbsPath);
      if (st.mtime) builtAt = st.mtime.toISOString();
    } catch {
      // Keep epoch fallback.
    }
    const volumeId = typeof embedded?.volumeId === "string" &&
        embedded.volumeId.length > 0
      ? embedded.volumeId
      : volumeKeyHint;
    const mergeRev = typeof embedded?.mergeRev === "number" &&
        Number.isFinite(embedded.mergeRev)
      ? Math.trunc(embedded.mergeRev)
      : 1;
    return {
      schemaVersion: 1,
      volumeId,
      volumeKey: volumeKeyHint,
      file: basename(volumeAbsPath),
      format: "epub",
      planAVersion: 1,
      mergeRev,
      sourceCounts: { total, gpt, sakura },
      includedLangs,
      fileSize: bytes.byteLength,
      sha256: await sha256Hex(bytes),
      builtAt,
      toc: Array.isArray(parsed.toc)
        ? parsed.toc.map((entry) => ({ href: entry.href, title: entry.title }))
        : [],
    };
  }

  private async deriveWenkuJsonlSidecar(
    _fileSize: number,
    volumeAbsPath: string,
    volumeKeyHint: string,
  ): Promise<WenkuVolumeSidecarMeta> {
    const entries = await readJsonlWithOffsets(volumeAbsPath);
    const records = entries.map((entry) => entry.record);
    const total = records.length;
    const gpt = records.filter((record) =>
      Array.isArray(record.gptParagraphs) && record.gptParagraphs.length > 0
    ).length;
    const sakura = records.filter((record) =>
      Array.isArray(record.sakuraParagraphs) &&
      record.sakuraParagraphs.length > 0
    ).length;
    const includedLangs: LangKey[] = ["jp"];
    if (gpt > 0) includedLangs.push("gpt");
    if (sakura > 0) includedLangs.push("sakura");
    let bytes: Uint8Array = new Uint8Array();
    try {
      bytes = await Deno.readFile(volumeAbsPath);
    } catch {
      bytes = new Uint8Array();
    }
    let builtAt = new Date(0).toISOString();
    try {
      const st = await Deno.stat(volumeAbsPath);
      if (st.mtime) builtAt = st.mtime.toISOString();
    } catch {
      // Keep epoch fallback.
    }
    const first = records[0] ?? null;
    return {
      schemaVersion: 1,
      volumeId: volumeKeyHint,
      volumeKey: volumeKeyHint,
      file: basename(volumeAbsPath),
      format: "jsonl",
      title: first?.volumeTitle ?? null,
      titleZh: first?.volumeTitleZh ?? null,
      coverFile: first?.volumeCover ?? null,
      chapterCount: records.length,
      planAVersion: 1,
      mergeRev: 1,
      sourceCounts: { total, gpt, sakura },
      includedLangs,
      fileSize: bytes.byteLength,
      sha256: await sha256Hex(bytes),
      builtAt,
      toc: records.map((record) => ({
        href: "ch:" + record.chapterId,
        title: record.titleZh || record.titleJp || record.chapterId,
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Deleted file handling
  // -------------------------------------------------------------------------

  private async handleDeletedTracked(
    entry: TrackedFileEntry,
    revisions: Map<string, string>,
  ): Promise<void> {
    const dataRoot = this.store.dataRoot;
    switch (entry.kind) {
      case "progress": {
        if (entry.bookKey) this.libraryDb.deleteProgress(entry.bookKey);
        return;
      }
      case "web_meta": {
        if (entry.bookKey) {
          this.libraryDb.deleteBook(entry.bookKey);
          this.searchDb.invalidateBook(entry.bookKey);
        }
        return;
      }
      case "web_pack": {
        if (entry.bookKey) {
          const rev = revisions.get(entry.bookKey) ??
            this.fallbackRevision(entry.bookKey);
          this.libraryDb.deleteWebPackBlobs(
            entry.bookKey,
            basename(entry.relPath),
            rev,
          );
          this.searchDb.invalidateBook(entry.bookKey);
        }
        return;
      }
      case "wenku_meta": {
        if (entry.bookKey) {
          this.libraryDb.deleteBook(entry.bookKey);
          this.searchDb.invalidateBook(entry.bookKey);
        }
        return;
      }
      case "wenku_volume_epub":
      case "wenku_volume_jsonl": {
        if (entry.bookKey) {
          const rev = revisions.get(entry.bookKey) ??
            this.fallbackRevision(entry.bookKey);
          this.libraryDb.deleteWenkuVolumeByRelPath(
            entry.bookKey,
            entry.relPath,
            rev,
          );
          this.searchDb.invalidateBook(entry.bookKey);
        }
        return;
      }
      case "wenku_volume_meta": {
        // Regenerate the sidecar from the embedded manifest if the volume data
        // file still exists.
        if (!entry.bookKey) return;
        const parsed = parseBookKey(entry.bookKey);
        if (!parsed || parsed.kind !== "wenku") return;
        const volDirAbs = wenkuVolumesDir(dataRoot, parsed.wenkuId);
        const fileName = basename(entry.relPath);
        if (!fileName.endsWith(".meta.json")) return;
        const base = fileName.slice(0, -".meta.json".length);
        const sidecarAbs = join(volDirAbs, fileName);
        for (const ext of ["jsonl", "epub"]) {
          const candidate = join(volDirAbs, `${base}.${ext}`);
          if (await statDisk(candidate)) {
            const rev = revisions.get(entry.bookKey) ??
              this.fallbackRevision(entry.bookKey);
            await this.ingestWenkuVolume({
              bookKey: entry.bookKey,
              wenkuId: parsed.wenkuId,
              volumeKeyHint: base,
              sidecarPath: sidecarAbs,
              volumeAbsPath: candidate,
              revision: rev,
            });
            break;
          }
        }
        return;
      }
      case "wenku_volume_cover": {
        if (entry.bookKey) {
          const rev = revisions.get(entry.bookKey) ??
            this.fallbackRevision(entry.bookKey);
          this.libraryDb.clearWenkuVolumeCoverByRelPath(
            entry.bookKey,
            entry.relPath,
            rev,
          );
        }
        return;
      }
      case "local_meta": {
        if (entry.bookKey) {
          this.libraryDb.deleteBook(entry.bookKey);
          this.searchDb.invalidateBook(entry.bookKey);
        }
        return;
      }
      case "local_chapters": {
        if (!entry.bookKey) return;
        const parsed = parseBookKey(entry.bookKey);
        if (!parsed || parsed.kind !== "local") return;
        const meta = await readJsonIfExists<LocalBookDiskMeta>(
          localMetaPath(dataRoot, parsed.localId),
        );
        if (!meta || meta.format !== "txt") return;
        const normalized = meta.bookKey
          ? meta
          : { ...meta, bookKey: makeLocalBookKey(meta.localId) };
        if (!this.libraryDb.getBookRow(normalized.bookKey)) return;
        const rev = revisions.get(normalized.bookKey) ??
          this.fallbackRevision(normalized.bookKey);
        await this.ingestLocalTxtContent(normalized, rev);
        return;
      }
      case "local_original": {
        if (entry.bookKey) this.searchDb.invalidateBook(entry.bookKey);
        return;
      }
      case "cover": {
        if (!entry.bookKey) return;
        const parsed = parseBookKey(entry.bookKey);
        if (!parsed) return;
        if (parsed.kind === "wenku") {
          const meta = await readJsonIfExists<WenkuNovelDiskMeta>(
            wenkuMetaPath(dataRoot, parsed.wenkuId),
          );
          if (!meta) return;
          const normalized = meta.bookKey
            ? meta
            : { ...meta, bookKey: makeWenkuBookKey(meta.wenkuId) };
          const rev = revisions.get(normalized.bookKey) ??
            this.fallbackRevision(normalized.bookKey);
          this.libraryDb.upsertWenkuBookMeta(normalized, null, rev);
        } else if (parsed.kind === "local") {
          const meta = await readJsonIfExists<LocalBookDiskMeta>(
            localMetaPath(dataRoot, parsed.localId),
          );
          if (!meta) return;
          const normalized = meta.bookKey
            ? meta
            : { ...meta, bookKey: makeLocalBookKey(meta.localId) };
          const rev = revisions.get(normalized.bookKey) ??
            this.fallbackRevision(normalized.bookKey);
          this.libraryDb.upsertLocalBookMeta(normalized, null, rev);
        }
        return;
      }
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // Search unit assembly
  // -------------------------------------------------------------------------

  async buildSearchUnitsForBook(bookKey: string): Promise<SearchUnitInput[]> {
    const parsed = parseBookKey(bookKey);
    if (!parsed) return [];
    const row = this.libraryDb.getBookRow(bookKey);
    if (!row) return [];
    const dataRoot = this.store.dataRoot;

    if (parsed.kind === "web") {
      const chaptersDir = webChaptersDir(dataRoot, parsed.providerId, parsed.novelId);
      const records = new Map<string, ChapterJsonlRecord>();
      const packEntries = (await readDirSafe(chaptersDir))
        .filter((entry) => entry.isFile && entry.name.endsWith(".jsonl"))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const pack of packEntries) {
        let entries: Awaited<ReturnType<typeof readJsonlWithOffsets>> = [];
        try {
          entries = await readJsonlWithOffsets(join(chaptersDir, pack.name));
        } catch {
          entries = [];
        }
        for (const entry of entries) {
          if (!entry.record || typeof entry.record.chapterId !== "string") {
            continue;
          }
          records.set(entry.record.chapterId, entry.record);
        }
      }

      const toc = this.libraryDb.getWebToc(bookKey);
      const units: SearchUnitInput[] = [];
      const used = new Set<string>();
      let nextSection = 0;
      for (const item of toc) {
        if (item.isHeading) continue;
        if (typeof item.sectionIndex === "number") {
          nextSection = Math.max(nextSection, item.sectionIndex + 1);
        }
        const chapterId = item.chapterId;
        if (!chapterId) continue;
        const rec = records.get(chapterId);
        if (!rec) continue;
        used.add(chapterId);
        units.push({
          volumeKey: "",
          sectionIndex: item.sectionIndex ?? nextSection++,
          chapterId,
          title: item.titleZh || item.titleJp || rec.titleZh || rec.titleJp ||
            chapterId,
          jpParagraphs: Array.isArray(rec.paragraphs) ? rec.paragraphs : [],
          gptParagraphs: Array.isArray(rec.gptParagraphs)
            ? rec.gptParagraphs
            : [],
          sakuraParagraphs: Array.isArray(rec.sakuraParagraphs)
            ? rec.sakuraParagraphs
            : [],
          plainParagraphs: [],
        });
      }
      // Include any downloaded chapters not referenced by the TOC.
      const orphanRecords = Array.from(records.values())
        .filter((rec) => !used.has(rec.chapterId))
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      for (const rec of orphanRecords) {
        if (used.has(rec.chapterId)) continue;
        used.add(rec.chapterId);
        units.push({
          volumeKey: "",
          sectionIndex: nextSection++,
          chapterId: rec.chapterId,
          title: rec.titleZh || rec.titleJp || rec.chapterId,
          jpParagraphs: Array.isArray(rec.paragraphs) ? rec.paragraphs : [],
          gptParagraphs: Array.isArray(rec.gptParagraphs)
            ? rec.gptParagraphs
            : [],
          sakuraParagraphs: Array.isArray(rec.sakuraParagraphs)
            ? rec.sakuraParagraphs
            : [],
          plainParagraphs: [],
        });
      }
      return units;
    }

    if (parsed.kind === "wenku") {
      const units: SearchUnitInput[] = [];
      const volumes = this.libraryDb.getWenkuVolumes(bookKey);
      for (const vol of volumes) {
        const detail = this.libraryDb.getWenkuVolume(bookKey, vol.volumeKey);
        if (!detail || !detail.relPath) continue;
        const absPath = join(dataRoot, detail.relPath);
        if (detail.format === "epub") {
          let bytes: Uint8Array;
          try {
            bytes = await Deno.readFile(absPath);
          } catch {
            continue;
          }
          let sections: ReturnType<typeof extractEpubSectionTexts> = [];
          try {
            sections = extractEpubSectionTexts(bytes);
          } catch {
            sections = [];
          }
          for (const sec of sections) {
            units.push({
              volumeKey: detail.volumeKey,
              sectionIndex: sec.sectionIndex,
              chapterId: sec.href || null,
              title: sec.title || detail.titleZh || detail.title ||
                detail.volumeKey,
              hasPairs: sec.isPlanA,
              jpParagraphs: Array.isArray(sec.jpParagraphs)
                ? sec.jpParagraphs
                : [],
              gptParagraphs: Array.isArray(sec.gptParagraphs)
                ? sec.gptParagraphs
                : [],
              sakuraParagraphs: Array.isArray(sec.sakuraParagraphs)
                ? sec.sakuraParagraphs
                : [],
              plainParagraphs: Array.isArray(sec.plainParagraphs)
                ? sec.plainParagraphs
                : [],
            });
          }
        } else if (detail.format === "jsonl") {
          let entries: Awaited<ReturnType<typeof readJsonlWithOffsets>> = [];
          try {
            entries = await readJsonlWithOffsets(absPath);
          } catch {
            entries = [];
          }
          for (let i = 0; i < entries.length; i++) {
            const rec = entries[i].record;
            units.push({
              volumeKey: detail.volumeKey,
              sectionIndex: typeof rec.seq === "number" ? rec.seq : i,
              chapterId: rec.chapterId ?? null,
              title: rec.titleZh || rec.titleJp || rec.chapterId || "",
              hasPairs: true,
              jpParagraphs: Array.isArray(rec.paragraphs) ? rec.paragraphs : [],
              gptParagraphs: Array.isArray(rec.gptParagraphs)
                ? rec.gptParagraphs
                : [],
              sakuraParagraphs: Array.isArray(rec.sakuraParagraphs)
                ? rec.sakuraParagraphs
                : [],
              plainParagraphs: [],
            });
          }
        }
      }
      return units;
    }

    // Local book
    let meta: LocalBookDiskMeta | null = null;
    try {
      meta = await readJsonIfExists<LocalBookDiskMeta>(
        localMetaPath(dataRoot, parsed.localId),
      );
    } catch {
      meta = null;
    }
    const format = String(row.local_format ?? meta?.format ?? "txt");
    if (format === "epub") {
      const origName = meta?.originalFile || "original.epub";
      const absPath = join(localBookDir(dataRoot, parsed.localId), origName);
      let bytes: Uint8Array;
      try {
        bytes = await Deno.readFile(absPath);
      } catch {
        return [];
      }
      let sections: ReturnType<typeof extractEpubSectionTexts> = [];
      try {
        sections = extractEpubSectionTexts(bytes);
      } catch {
        sections = [];
      }
      return sections.map((sec) => ({
        volumeKey: "",
        sectionIndex: sec.sectionIndex,
        chapterId: sec.href || null,
        title: sec.title || meta?.title || "",
        hasPairs: sec.isPlanA,
        jpParagraphs: Array.isArray(sec.jpParagraphs) ? sec.jpParagraphs : [],
        gptParagraphs: Array.isArray(sec.gptParagraphs) ? sec.gptParagraphs : [],
        sakuraParagraphs: Array.isArray(sec.sakuraParagraphs)
          ? sec.sakuraParagraphs
          : [],
        plainParagraphs: Array.isArray(sec.plainParagraphs)
          ? sec.plainParagraphs
          : [],
      }));
    }

    const chaptersPath = localChaptersJsonlPath(dataRoot, parsed.localId);
    let entries: Awaited<ReturnType<typeof readJsonlWithOffsets>> = [];
    try {
      entries = await readJsonlWithOffsets(chaptersPath);
    } catch {
      entries = [];
    }
    if (entries.length === 0 && meta) {
      try {
        await this.ensureLocalTxtChapters(
          meta.bookKey ? meta : { ...meta, bookKey },
          this.libraryDb.getContentRevision(bookKey),
        );
        entries = await readJsonlWithOffsets(chaptersPath);
      } catch {
        entries = [];
      }
    }
    return entries.map((entry, index) => {
      const rec = entry.record;
      return {
        volumeKey: "",
        sectionIndex: typeof rec.seq === "number" ? rec.seq : index,
        chapterId: rec.chapterId ?? null,
        title: rec.titleZh || rec.titleJp || "",
        jpParagraphs: [],
        gptParagraphs: [],
        sakuraParagraphs: [],
        plainParagraphs: Array.isArray(rec.paragraphs) ? rec.paragraphs : [],
      };
    });
  }
}
