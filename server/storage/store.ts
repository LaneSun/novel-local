import { basename, extname, join, relative } from "@std/path";
import { ulid } from "ulid";
import {
  atomicWriteTextSameDir,
  DEFAULT_SERVER_TOML_SECTIONS,
  formatConfigToml,
  mergeServerTomlSections,
  readConfigToml,
  writeConfigTomlExclusive,
  type RawServerTomlSections,
} from "../config_toml.ts";
import type { FontsListResponse } from "@shared/api.ts";
import type {
  FolderDefinition,
  FoldersDiskState,
  FontInfo,
  LocalBookDiskMeta,
  ReadingProgress,
  SkippedFontInfo,
  StoreManifest,
  SyncStatusDiskState,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
  WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import {
  makeLocalBookKey,
  makeWebBookKey,
  makeWenkuBookKey,
  parseBookKey,
  safePathSegment,
} from "@shared/models.ts";
import type {
  AppSettingsDiskState,
  ReaderPreferences,
  SyncSettings,
  UiSettings,
} from "@shared/prefs.ts";
import {
  createDefaultAppSettings,
  DEFAULT_SYNC_SETTINGS,
  DEFAULT_UI_SETTINGS,
  sanitizeReaderPreferences,
  sanitizeSyncSettings,
} from "@shared/prefs.ts";
import {
  atomicWriteBytes,
  atomicWriteJson,
  ensureDir,
  KeyedMutex,
  readJsonIfExists,
  sweepTmpDir,
  writeJsonExclusive,
} from "./fs_atomic.ts";
import {
  bookDirForKey,
  cacheThumbsDir,
  foldersPath,
  fontsDir,
  localMetaPath,
  progressDir,
  progressPath,
  settingsPath,
  stateDir,
  storeManifestPath,
  syncStatusPath,
  tmpDir,
  webMetaPath,
  wenkuMetaPath,
  wenkuVolumeMetaPath,
} from "./paths.ts";

type FontFormat = FontInfo["format"];

const FONT_FORMATS = new Map<string, FontFormat>([
  [".woff2", "woff2"],
  [".woff", "woff"],
  [".ttf", "ttf"],
  [".otf", "otf"],
]);

const TTC_EXTS = new Set([".ttc", ".otc"]);

function fontExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
}

function fontStem(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx >= 0 ? filename.slice(0, idx) : filename;
}

function validateFontFilename(filename: string): string {
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    filename === "." ||
    filename === ".."
  ) {
    throw new Error("Invalid font filename");
  }
  if (
    filename !== basename(filename) ||
    filename.includes("/") ||
    filename.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(filename)
  ) {
    throw new Error(`Font filename must be a safe basename: ${filename}`);
  }
  const ext = fontExtension(filename);
  if (!FONT_FORMATS.has(ext)) {
    throw new Error(`Unsupported font extension: ${ext || "(none)"}`);
  }
  const stem = fontStem(filename);
  if (!stem || stem === "." || stem === "..") {
    throw new Error(`Invalid font filename: ${filename}`);
  }
  return filename;
}

async function buildFontInfo(filename: string, filePath: string): Promise<FontInfo> {
  const stat = await Deno.stat(filePath);
  const format = FONT_FORMATS.get(fontExtension(filename));
  if (!format) {
    throw new Error(`Unsupported font extension for ${filename}`);
  }
  const sizeBytes = stat.size;
  const mtimeMs = Math.trunc(stat.mtime?.getTime() ?? 0);
  return {
    id: safePathSegment(filename),
    filename,
    familyName: fontStem(filename),
    format,
    sizeBytes,
    etag: `${sizeBytes}-${mtimeMs}`,
  };
}

async function readDirEntries(dirPath: string): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];
  for await (const entry of Deno.readDir(dirPath)) {
    entries.push(entry);
  }
  return entries;
}

function mergeDefined<T extends object>(
  base: T,
  patch: Partial<T> | null | undefined,
): T {
  const out = { ...base } as Record<string, unknown>;
  if (patch && typeof patch === "object") {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out as T;
}

function createDefaultFoldersState(): FoldersDiskState {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    folders: [],
  };
}

function createDefaultSyncStatus(): SyncStatusDiskState {
  return {
    schemaVersion: 1,
    lastScheduledRunAt: null,
    nextScheduledRunAt: null,
    history: [],
    manualRetryQueue: [],
  };
}

function isSafeCoverRelativePath(coverFile: string): boolean {
  if (!coverFile || coverFile.includes("\0") || coverFile.includes("..")) {
    return false;
  }
  if (
    coverFile.startsWith("/") ||
    coverFile.startsWith("\\") ||
    coverFile.includes("\\")
  ) {
    return false;
  }
  const segments = coverFile.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export class NovelStore {
  readonly dataRoot: string;
  readonly cacheDir: string;
  readonly configFilePath: string | null;
  private readonly tomlSections: RawServerTomlSections;
  private tmpSweptOnBoot = false;
  readonly mutex = new KeyedMutex();

  constructor(config: {
    dataRoot: string;
    cacheDir: string;
    configFilePath?: string | null;
    tomlSections?: RawServerTomlSections;
  }) {
    this.dataRoot = config.dataRoot;
    this.cacheDir = config.cacheDir;
    this.configFilePath = config.configFilePath ?? null;
    this.tomlSections = config.tomlSections ?? DEFAULT_SERVER_TOML_SECTIONS;
  }

  async ensureInitialized(
    options?: { sweepAllTmp?: boolean },
  ): Promise<StoreManifest> {
    await ensureDir(this.dataRoot);
    await Promise.all([
      ensureDir(join(this.dataRoot, "web")),
      ensureDir(join(this.dataRoot, "wenku")),
      ensureDir(join(this.dataRoot, "local")),
      ensureDir(stateDir(this.dataRoot)),
      ensureDir(progressDir(this.dataRoot)),
      ensureDir(fontsDir(this.dataRoot)),
      ensureDir(tmpDir(this.dataRoot)),
      ensureDir(this.cacheDir),
      ensureDir(cacheThumbsDir(this.cacheDir)),
    ]);

    if (options?.sweepAllTmp || !this.tmpSweptOnBoot) {
      await sweepTmpDir(this.dataRoot);
      this.tmpSweptOnBoot = true;
    } else {
      // Never delete active in-flight `.tmp` files written by concurrent sync lanes.
      await sweepTmpDir(this.dataRoot, { tmpMaxAgeMs: 10 * 60 * 1000 });
    }

    const manifestPath = storeManifestPath(this.dataRoot);
    let manifest = await readJsonIfExists<StoreManifest>(manifestPath);
    if (!manifest) {
      const candidate: StoreManifest = {
        formatVersion: 1,
        storeId: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };
      const wrote = await writeJsonExclusive(manifestPath, candidate);
      if (wrote) {
        manifest = candidate;
      } else {
        manifest = (await readJsonIfExists<StoreManifest>(manifestPath)) ?? candidate;
      }
    }

    if (this.configFilePath) {
      const existingToml = await readConfigToml(this.configFilePath);
      if (!existingToml) {
        const legacySettings = await this.readLegacyJsonSettings();
        await writeConfigTomlExclusive(
          this.configFilePath,
          this.tomlSections,
          legacySettings ?? createDefaultAppSettings(),
        );
      }
    } else {
      const settingsFile = settingsPath(this.dataRoot);
      if ((await readJsonIfExists<unknown>(settingsFile)) === null) {
        await writeJsonExclusive(settingsFile, createDefaultAppSettings());
      }
    }

    const foldersFile = foldersPath(this.dataRoot);
    if ((await readJsonIfExists<unknown>(foldersFile)) === null) {
      await writeJsonExclusive(foldersFile, createDefaultFoldersState());
    }

    return manifest;
  }

  // -------------------------------------------------------------------------
  // Settings (default: app-directory TOML; legacy state/settings.json fallback)
  // -------------------------------------------------------------------------

  private async readLegacyJsonSettings(): Promise<AppSettingsDiskState | null> {
    const disk = await readJsonIfExists<Partial<AppSettingsDiskState>>(
      settingsPath(this.dataRoot),
    );
    if (!disk || typeof disk !== "object") {
      return null;
    }
    return {
      schemaVersion: 1,
      readerPrefsUpdatedAt:
        typeof disk.readerPrefsUpdatedAt === "number" &&
          Number.isFinite(disk.readerPrefsUpdatedAt)
          ? disk.readerPrefsUpdatedAt
          : 0,
      readerPrefs: sanitizeReaderPreferences(disk.readerPrefs),
      sync: sanitizeSyncSettings(mergeDefined(DEFAULT_SYNC_SETTINGS, disk.sync)),
      ui: mergeDefined(DEFAULT_UI_SETTINGS, disk.ui),
    };
  }

  private async readSettingsUnlocked(): Promise<AppSettingsDiskState> {
    if (this.configFilePath) {
      const parsed = await readConfigToml(this.configFilePath);
      if (parsed?.hasAppSettings) {
        return {
          ...parsed.appSettings,
          sync: sanitizeSyncSettings(parsed.appSettings.sync),
        };
      }
      const legacy = await this.readLegacyJsonSettings();
      if (legacy) return legacy;
      const defaults = createDefaultAppSettings();
      return { ...defaults, sync: sanitizeSyncSettings(defaults.sync) };
    }
    const legacy = await this.readLegacyJsonSettings();
    if (legacy) return legacy;
    const defaults = createDefaultAppSettings();
    return { ...defaults, sync: sanitizeSyncSettings(defaults.sync) };
  }

  private async writeSettingsUnlocked(next: AppSettingsDiskState): Promise<void> {
    if (this.configFilePath) {
      const existing = await readConfigToml(this.configFilePath);
      const sections = mergeServerTomlSections(this.tomlSections, existing);
      const text = formatConfigToml(sections, next);
      await atomicWriteTextSameDir(this.configFilePath, text);
      return;
    }
    await atomicWriteJson(this.dataRoot, settingsPath(this.dataRoot), next);
  }

  async readSettings(): Promise<AppSettingsDiskState> {
    return await this.mutex.withLock("state:settings", async () => {
      return await this.readSettingsUnlocked();
    });
  }

  async patchReaderPrefs(
    readerPrefs: ReaderPreferences,
    updatedAt: number,
  ): Promise<{ readerPrefs: ReaderPreferences; readerPrefsUpdatedAt: number }> {
    return await this.mutex.withLock("state:settings", async () => {
      const current = await this.readSettingsUnlocked();
      if (updatedAt >= current.readerPrefsUpdatedAt) {
        const next: AppSettingsDiskState = {
          ...current,
          readerPrefs: sanitizeReaderPreferences(readerPrefs),
          readerPrefsUpdatedAt: updatedAt,
        };
        await this.writeSettingsUnlocked(next);
        return {
          readerPrefs: next.readerPrefs,
          readerPrefsUpdatedAt: next.readerPrefsUpdatedAt,
        };
      }
      return {
        readerPrefs: current.readerPrefs,
        readerPrefsUpdatedAt: current.readerPrefsUpdatedAt,
      };
    });
  }

  async patchAppSettings(
    patch: { sync?: Partial<SyncSettings>; ui?: Partial<UiSettings> },
  ): Promise<AppSettingsDiskState> {
    return await this.mutex.withLock("state:settings", async () => {
      const current = await this.readSettingsUnlocked();
      const next: AppSettingsDiskState = {
        ...current,
        sync: sanitizeSyncSettings(mergeDefined(current.sync, patch.sync)),
        ui: mergeDefined(current.ui, patch.ui),
      };
      await this.writeSettingsUnlocked(next);
      return next;
    });
  }

  // -------------------------------------------------------------------------
  // Folders
  // -------------------------------------------------------------------------

  private async readFoldersUnlocked(): Promise<FoldersDiskState> {
    const disk = await readJsonIfExists<Partial<FoldersDiskState>>(
      foldersPath(this.dataRoot),
    );
    if (!disk || !Array.isArray(disk.folders)) {
      return createDefaultFoldersState();
    }
    return {
      schemaVersion: 1,
      updatedAt:
        typeof disk.updatedAt === "string"
          ? disk.updatedAt
          : new Date().toISOString(),
      folders: disk.folders,
    };
  }

  private async writeFoldersUnlocked(state: FoldersDiskState): Promise<void> {
    await atomicWriteJson(this.dataRoot, foldersPath(this.dataRoot), state);
  }

  private nextFolderSortOrder(folders: FolderDefinition[]): number {
    let max = -1;
    for (const folder of folders) {
      if (Number.isFinite(folder.sortOrder) && folder.sortOrder > max) {
        max = folder.sortOrder;
      }
    }
    return max + 1;
  }

  async readFolders(): Promise<FoldersDiskState> {
    return await this.mutex.withLock("state:folders", async () => {
      return await this.readFoldersUnlocked();
    });
  }

  async ensureFolderByTitle(title: string): Promise<FolderDefinition> {
    return await this.mutex.withLock("state:folders", async () => {
      const state = await this.readFoldersUnlocked();
      const trimmed = title.trim();
      const existing = state.folders.find((folder) => folder.title === trimmed);
      if (existing) return existing;

      const now = new Date().toISOString();
      const folder: FolderDefinition = {
        id: ulid(),
        title: trimmed,
        sortOrder: this.nextFolderSortOrder(state.folders),
        createdAt: now,
      };
      await this.writeFoldersUnlocked({
        ...state,
        updatedAt: now,
        folders: [...state.folders, folder],
      });
      return folder;
    });
  }

  async createFolder(title: string): Promise<FolderDefinition> {
    return await this.mutex.withLock("state:folders", async () => {
      const state = await this.readFoldersUnlocked();
      const now = new Date().toISOString();
      const folder: FolderDefinition = {
        id: ulid(),
        title: title.trim(),
        sortOrder: this.nextFolderSortOrder(state.folders),
        createdAt: now,
      };
      await this.writeFoldersUnlocked({
        ...state,
        updatedAt: now,
        folders: [...state.folders, folder],
      });
      return folder;
    });
  }

  async renameFolder(id: string, title: string): Promise<FolderDefinition | null> {
    return await this.mutex.withLock("state:folders", async () => {
      const state = await this.readFoldersUnlocked();
      const index = state.folders.findIndex((folder) => folder.id === id);
      if (index === -1) return null;
      const updated: FolderDefinition = {
        ...state.folders[index],
        title: title.trim(),
      };
      const folders = state.folders.slice();
      folders[index] = updated;
      await this.writeFoldersUnlocked({
        ...state,
        updatedAt: new Date().toISOString(),
        folders,
      });
      return updated;
    });
  }

  async deleteFolder(id: string): Promise<boolean> {
    return await this.mutex.withLock("state:folders", async () => {
      const state = await this.readFoldersUnlocked();
      const folders = state.folders.filter((folder) => folder.id !== id);
      if (folders.length === state.folders.length) return false;
      await this.writeFoldersUnlocked({
        ...state,
        updatedAt: new Date().toISOString(),
        folders,
      });
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Sync status
  // -------------------------------------------------------------------------

  private async readSyncStatusUnlocked(): Promise<SyncStatusDiskState> {
    const disk = await readJsonIfExists<Partial<SyncStatusDiskState>>(
      syncStatusPath(this.dataRoot),
    );
    if (!disk || typeof disk !== "object") {
      return createDefaultSyncStatus();
    }
    return {
      schemaVersion: 1,
      lastScheduledRunAt:
        typeof disk.lastScheduledRunAt === "string"
          ? disk.lastScheduledRunAt
          : null,
      nextScheduledRunAt:
        typeof disk.nextScheduledRunAt === "string"
          ? disk.nextScheduledRunAt
          : null,
      history: Array.isArray(disk.history) ? disk.history : [],
      manualRetryQueue: Array.isArray(disk.manualRetryQueue)
        ? disk.manualRetryQueue
        : [],
    };
  }

  async readSyncStatus(): Promise<SyncStatusDiskState> {
    return await this.mutex.withLock("state:sync-status", async () => {
      return await this.readSyncStatusUnlocked();
    });
  }

  async writeSyncStatus(status: SyncStatusDiskState): Promise<void> {
    await this.mutex.withLock("state:sync-status", async () => {
      await atomicWriteJson(this.dataRoot, syncStatusPath(this.dataRoot), status);
    });
  }

  async updateSyncStatus(
    mutator: (current: SyncStatusDiskState) => SyncStatusDiskState,
  ): Promise<SyncStatusDiskState> {
    return await this.mutex.withLock("state:sync-status", async () => {
      const current = await this.readSyncStatusUnlocked();
      const next = mutator(current);
      const normalized: SyncStatusDiskState = {
        schemaVersion: 1,
        lastScheduledRunAt: next.lastScheduledRunAt ?? null,
        nextScheduledRunAt: next.nextScheduledRunAt ?? null,
        history: Array.isArray(next.history) ? next.history : [],
        manualRetryQueue: Array.isArray(next.manualRetryQueue)
          ? next.manualRetryQueue
          : [],
      };
      await atomicWriteJson(
        this.dataRoot,
        syncStatusPath(this.dataRoot),
        normalized,
      );
      return normalized;
    });
  }

  // -------------------------------------------------------------------------
  // Reading progress
  // -------------------------------------------------------------------------

  async readProgress(bookKey: string): Promise<ReadingProgress | null> {
    return await this.mutex.withLock(`progress:${bookKey}`, async () => {
      return await readJsonIfExists<ReadingProgress>(
        progressPath(this.dataRoot, bookKey),
      );
    });
  }

  async writeProgress(progress: ReadingProgress): Promise<void> {
    await this.mutex.withLock(`progress:${progress.bookKey}`, async () => {
      const toWrite: ReadingProgress = {
        ...progress,
        source: progress.source ?? "local",
      };
      await atomicWriteJson(
        this.dataRoot,
        progressPath(this.dataRoot, progress.bookKey),
        toWrite,
      );
    });
  }

  async hydrateProgressOnce(progress: ReadingProgress): Promise<boolean> {
    return await this.mutex.withLock(`progress:${progress.bookKey}`, async () => {
      const toWrite: ReadingProgress = {
        ...progress,
        source: progress.source ?? "local",
      };
      return await writeJsonExclusive(
        progressPath(this.dataRoot, progress.bookKey),
        toWrite,
      );
    });
  }

  // -------------------------------------------------------------------------
  // Book metadata
  // -------------------------------------------------------------------------

  async readWebMeta(
    providerId: string,
    novelId: string,
  ): Promise<WebNovelDiskMeta | null> {
    const bookKey = makeWebBookKey(providerId, novelId);
    return await this.mutex.withLock(bookKey, async () => {
      return await readJsonIfExists<WebNovelDiskMeta>(
        webMetaPath(this.dataRoot, providerId, novelId),
      );
    });
  }

  async writeWebMeta(meta: WebNovelDiskMeta): Promise<void> {
    const bookKey = makeWebBookKey(meta.providerId, meta.novelId);
    await this.mutex.withLock(bookKey, async () => {
      await atomicWriteJson(
        this.dataRoot,
        webMetaPath(this.dataRoot, meta.providerId, meta.novelId),
        meta,
      );
    });
  }

  async readWenkuMeta(wenkuId: string): Promise<WenkuNovelDiskMeta | null> {
    const bookKey = makeWenkuBookKey(wenkuId);
    return await this.mutex.withLock(bookKey, async () => {
      return await readJsonIfExists<WenkuNovelDiskMeta>(
        wenkuMetaPath(this.dataRoot, wenkuId),
      );
    });
  }

  async writeWenkuMeta(meta: WenkuNovelDiskMeta): Promise<void> {
    const bookKey = makeWenkuBookKey(meta.wenkuId);
    await this.mutex.withLock(bookKey, async () => {
      await atomicWriteJson(
        this.dataRoot,
        wenkuMetaPath(this.dataRoot, meta.wenkuId),
        meta,
      );
    });
  }

  async readWenkuVolumeSidecar(
    wenkuId: string,
    volumeKey: string,
  ): Promise<WenkuVolumeSidecarMeta | null> {
    const bookKey = makeWenkuBookKey(wenkuId);
    return await this.mutex.withLock(bookKey, async () => {
      return await readJsonIfExists<WenkuVolumeSidecarMeta>(
        wenkuVolumeMetaPath(this.dataRoot, wenkuId, volumeKey),
      );
    });
  }

  async writeWenkuVolumeSidecar(
    wenkuId: string,
    sidecar: WenkuVolumeSidecarMeta,
  ): Promise<void> {
    const bookKey = makeWenkuBookKey(wenkuId);
    await this.mutex.withLock(bookKey, async () => {
      await atomicWriteJson(
        this.dataRoot,
        wenkuVolumeMetaPath(this.dataRoot, wenkuId, sidecar.volumeKey),
        sidecar,
      );
    });
  }

  async readLocalMeta(localId: string): Promise<LocalBookDiskMeta | null> {
    const bookKey = makeLocalBookKey(localId);
    return await this.mutex.withLock(bookKey, async () => {
      return await readJsonIfExists<LocalBookDiskMeta>(
        localMetaPath(this.dataRoot, localId),
      );
    });
  }

  async writeLocalMeta(meta: LocalBookDiskMeta): Promise<void> {
    const bookKey = makeLocalBookKey(meta.localId);
    await this.mutex.withLock(bookKey, async () => {
      await atomicWriteJson(
        this.dataRoot,
        localMetaPath(this.dataRoot, meta.localId),
        meta,
      );
    });
  }

  async deleteBookDirectory(bookKey: string): Promise<void> {
    await this.mutex.withLock(bookKey, async () => {
      const dir = bookDirForKey(this.dataRoot, bookKey);
      try {
        await Deno.remove(dir, { recursive: true });
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    });
    await this.mutex.withLock(`progress:${bookKey}`, async () => {
      try {
        await Deno.remove(progressPath(this.dataRoot, bookKey));
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Fonts
  // -------------------------------------------------------------------------

  async scanFonts(): Promise<FontsListResponse> {
    const dir = fontsDir(this.dataRoot);
    let entries: Deno.DirEntry[];
    try {
      entries = await readDirEntries(dir);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        return { fonts: [], skipped: [] };
      }
      throw err;
    }

    const fonts: FontInfo[] = [];
    const skipped: SkippedFontInfo[] = [];

    for (const entry of entries) {
      if (!entry.isFile) continue;
      const ext = fontExtension(entry.name);
      if (TTC_EXTS.has(ext)) {
        skipped.push({ filename: entry.name, reason: "ttc_unsupported" });
        continue;
      }
      if (!FONT_FORMATS.has(ext)) {
        skipped.push({ filename: entry.name, reason: "unsupported_ext" });
        continue;
      }
      const filePath = join(dir, entry.name);
      try {
        fonts.push(await buildFontInfo(entry.name, filePath));
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        throw err;
      }
    }

    const cmp = (a: { filename: string }, b: { filename: string }) =>
      a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0;
    fonts.sort(cmp);
    skipped.sort(cmp);
    return { fonts, skipped };
  }

  async saveFont(filename: string, bytes: Uint8Array): Promise<FontInfo> {
    const safeName = validateFontFilename(filename);
    const targetPath = join(fontsDir(this.dataRoot), safeName);
    await atomicWriteBytes(this.dataRoot, targetPath, bytes);
    return await buildFontInfo(safeName, targetPath);
  }

  async deleteFont(fontId: string): Promise<boolean> {
    const dir = fontsDir(this.dataRoot);
    let entries: Deno.DirEntry[];
    try {
      entries = await readDirEntries(dir);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) return false;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isFile) continue;
      if (!FONT_FORMATS.has(fontExtension(entry.name))) continue;
      if (safePathSegment(entry.name) !== fontId) continue;
      try {
        await Deno.remove(join(dir, entry.name));
        return true;
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        throw err;
      }
    }
    return false;
  }

  async resolveFontPath(
    fontId: string,
  ): Promise<{ path: string; info: FontInfo } | null> {
    const { fonts } = await this.scanFonts();
    const info = fonts.find((font) => font.id === fontId);
    if (!info) return null;
    return {
      path: join(fontsDir(this.dataRoot), info.filename),
      info,
    };
  }

  // -------------------------------------------------------------------------
  // Covers
  // -------------------------------------------------------------------------

  mimeTypeForExt(ext: string): string {
    const lower = ext.toLowerCase();
    const normalized = lower.startsWith(".") ? lower : `.${lower}`;
    switch (normalized) {
      case ".jpg":
      case ".jpeg":
        return "image/jpeg";
      case ".png":
        return "image/png";
      case ".webp":
        return "image/webp";
      case ".gif":
        return "image/gif";
      case ".avif":
        return "image/avif";
      case ".svg":
        return "image/svg+xml";
      default:
        return "application/octet-stream";
    }
  }

  async resolveCoverFile(
    bookKey: string,
    coverFile: string | null,
  ): Promise<
    {
      absPath: string;
      mimeType: string;
      size: number;
      mtimeMs: number;
      etag: string;
    } | null
  > {
    const parsed = parseBookKey(bookKey);
    if (!parsed) return null;
    if (!coverFile || typeof coverFile !== "string") return null;
    if (!isSafeCoverRelativePath(coverFile)) return null;

    const bookDir = bookDirForKey(this.dataRoot, bookKey);
    const candidates = [
      join(bookDir, coverFile),
      join(this.dataRoot, coverFile),
    ];

    let absPath: string | null = null;
    let stat: Deno.FileInfo | null = null;
    for (const candidate of candidates) {
      const rel = relative(bookDir, candidate).replaceAll("\\", "/");
      if (!rel || rel.startsWith("..") || rel.startsWith("/")) continue;
      try {
        const info = await Deno.stat(candidate);
        if (info.isFile) {
          absPath = candidate;
          stat = info;
          break;
        }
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
    if (!absPath || !stat) return null;

    const size = stat.size;
    const mtimeMs = Math.trunc(stat.mtime?.getTime() ?? 0);
    return {
      absPath,
      mimeType: this.mimeTypeForExt(extname(coverFile)),
      size,
      mtimeMs,
      etag: `${size}-${mtimeMs}`,
    };
  }
}
