// Local import service: two-step TXT/EPUB preview, staged commit, and
// metadata patching for Web, Wenku, and Local books.

import { join } from "@std/path";
import { ulid } from "ulid";
import type {
  BookPatchRequest,
  BookSummaryDto,
  ImportCommitRequest,
  ImportPreviewResponse,
} from "@shared/api.ts";
import type {
  BookLanguage,
  LocalBookDiskMeta,
  LocalBookFormat,
  TxtSplitConfig,
  TxtSplitPreset,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
} from "@shared/models.ts";
import { makeLocalBookKey, parseBookKey } from "@shared/models.ts";
import type { LibraryDb } from "../db/library_db.ts";
import type { SearchDb } from "../db/search_db.ts";
import {
  atomicWriteBytes,
  atomicWriteJson,
  ensureDir,
  readJsonIfExists,
  sha256Hex,
} from "../storage/fs_atomic.ts";
import { writeJsonlAtomic, type JsonlLineIndex } from "../storage/jsonl.ts";
import {
  importStagingDir,
  localBookDir,
  localChaptersJsonlPath,
  localMetaPath,
  toRelPath,
  webMetaPath,
  wenkuMetaPath,
} from "../storage/paths.ts";
import type { NovelStore } from "../storage/store.ts";
import {
  EpubValidationError,
  type ParsedEpubInfo,
  validateAndParseEpub,
} from "./epub_parser.ts";
import {
  computeTxtFingerprint,
  decodeTxtWithEncoding,
  detectTextLanguage,
  detectTxtEncoding,
  parseFilenameMetadata,
  splitTxtChapters,
  SUPPORTED_TXT_ENCODINGS,
  txtChaptersToJsonlRecords,
} from "./txt_parser.ts";

const DEFAULT_STAGING_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const DEFAULT_FALLBACK_CHARS = 12_000;
const IMPORT_TOKEN_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const encoder = new TextEncoder();

export class ImportServiceError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = "ImportServiceError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface LocalImportServiceOptions {
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  stagingTtlMs?: number;
  maxUploadBytes?: number;
}

interface StagingMeta {
  token: string;
  originalFilename: string;
  format: LocalBookFormat;
  fileSize: number;
  sha256: string;
  createdAtMs: number;
}

interface CoverInfo {
  relPath: string;
  etag: string;
}

function assertValidImportToken(token: string): string {
  if (typeof token !== "string" || !IMPORT_TOKEN_RE.test(token)) {
    throw new ImportServiceError(
      "INVALID_IMPORT_TOKEN",
      400,
      "无效的导入令牌",
    );
  }
  return token;
}

function detectImportFormat(filename: string): LocalBookFormat {
  const lower = (filename ?? "").trim().toLowerCase();
  if (lower.endsWith(".epub")) return "epub";
  if (lower.endsWith(".txt")) return "txt";
  throw new ImportServiceError(
    "UNSUPPORTED_FORMAT",
    400,
    `不支持的文件格式：${filename}`,
  );
}

function validateEncodingOverride(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ImportServiceError(
      "UNSUPPORTED_ENCODING",
      400,
      `不支持的文本编码：${String(value)}`,
    );
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (!(SUPPORTED_TXT_ENCODINGS as readonly string[]).includes(normalized)) {
    throw new ImportServiceError(
      "UNSUPPORTED_ENCODING",
      400,
      `不支持的文本编码：${value}`,
    );
  }
  return normalized;
}

function buildSplitConfig(
  preset?: TxtSplitPreset,
  customRegex?: string | null,
): TxtSplitConfig {
  return {
    preset: preset ?? "auto",
    customRegex: customRegex ?? null,
    fallbackChars: DEFAULT_FALLBACK_CHARS,
  };
}

function cloneSplitConfig(
  config: TxtSplitConfig | null | undefined,
): TxtSplitConfig {
  if (!config) return buildSplitConfig("auto", null);
  const fallbackChars =
    Number.isFinite(config.fallbackChars) && config.fallbackChars > 0
      ? Math.trunc(config.fallbackChars)
      : DEFAULT_FALLBACK_CHARS;
  return {
    preset: config.preset,
    customRegex: typeof config.customRegex === "string"
      ? config.customRegex
      : null,
    fallbackChars,
  };
}

function splitTxtOrThrow(
  text: string,
  config: TxtSplitConfig,
): ReturnType<typeof splitTxtChapters> {
  try {
    return splitTxtChapters(text, config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (config.preset === "custom") {
      throw new ImportServiceError("INVALID_CUSTOM_REGEX", 400, message);
    }
    throw new ImportServiceError("INVALID_SPLIT_CONFIG", 400, message);
  }
}

function parseEpubOrThrow(bytes: Uint8Array): ParsedEpubInfo {
  try {
    return validateAndParseEpub(bytes);
  } catch (err) {
    if (err instanceof EpubValidationError) {
      const isDrm = err.code === "EPUB_DRM_PROTECTED" ||
        err.code === "DRM_PROTECTED";
      throw new ImportServiceError(
        isDrm ? "EPUB_DRM_PROTECTED" : err.code,
        isDrm ? 422 : 400,
        err.message,
      );
    }
    if (err instanceof ImportServiceError) throw err;
    throw new ImportServiceError(
      "INVALID_EPUB",
      400,
      err instanceof Error ? err.message : String(err),
    );
  }
}

function deriveEpubLanguage(parsed: ParsedEpubInfo): BookLanguage {
  if (
    parsed.language === "ja" || parsed.language === "zh" ||
    parsed.language === "en"
  ) {
    return parsed.language;
  }
  return detectTextLanguage(`${parsed.title} ${parsed.description}`);
}

function coverExtensionForMime(mimeType: string, fallbackExt: string): string {
  const mime = (mimeType ?? "").split(";")[0].trim().toLowerCase();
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
    default: {
      const lower = (fallbackExt ?? "").toLowerCase();
      if (lower === ".jpg" || lower === ".jpeg") return ".jpg";
      if (lower === ".png" || lower === ".webp" || lower === ".gif") {
        return lower;
      }
      return ".jpg";
    }
  }
}

function cleanAuthors(values: string[] | undefined | null): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

function cleanUniqueTags(values: string[] | undefined | null): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

async function computeLocalContentRevision(
  meta: LocalBookDiskMeta,
): Promise<string> {
  return await sha256Hex(
    encoder.encode(`${meta.originalSha256}:${meta.updatedAt}`),
  );
}

export class LocalImportService {
  private readonly store: NovelStore;
  private readonly libraryDb: LibraryDb;
  private readonly searchDb: SearchDb;
  private readonly stagingTtlMs: number;
  private readonly maxUploadBytes: number;

  constructor(options: LocalImportServiceOptions) {
    this.store = options.store;
    this.libraryDb = options.libraryDb;
    this.searchDb = options.searchDb;
    this.stagingTtlMs = options.stagingTtlMs ?? DEFAULT_STAGING_TTL_MS;
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  // -------------------------------------------------------------------------
  // Staging helpers
  // -------------------------------------------------------------------------

  private stagingDir(): string {
    return importStagingDir(this.store.dataRoot);
  }

  private stagingRawPath(token: string): string {
    return join(this.stagingDir(), `${token}.raw`);
  }

  private stagingMetaPath(token: string): string {
    return join(this.stagingDir(), `${token}.meta.json`);
  }

  private async trackFile(
    absPath: string,
    kind: string,
    bookKey: string,
  ): Promise<void> {
    const stat = await Deno.stat(absPath);
    this.libraryDb.upsertTrackedFile({
      relPath: toRelPath(this.store.dataRoot, absPath),
      kind,
      bookKey,
      size: stat.size,
      mtimeMs: Math.trunc(stat.mtime?.getTime() ?? 0),
    });
  }

  private async removeStagingFiles(
    rawPath: string,
    metaPath: string,
  ): Promise<void> {
    for (const path of [rawPath, metaPath]) {
      try {
        await Deno.remove(path);
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
  }

  private async readStaging(token: string): Promise<{
    meta: StagingMeta;
    bytes: Uint8Array;
    rawPath: string;
    metaPath: string;
  }> {
    const rawPath = this.stagingRawPath(token);
    const metaPath = this.stagingMetaPath(token);
    let meta: StagingMeta | null = null;
    try {
      meta = await readJsonIfExists<StagingMeta>(metaPath);
    } catch {
      meta = null;
    }
    if (
      !meta || typeof meta !== "object" ||
      (meta.format !== "epub" && meta.format !== "txt") ||
      typeof meta.originalFilename !== "string" ||
      typeof meta.sha256 !== "string"
    ) {
      throw new ImportServiceError(
        "STAGING_NOT_FOUND",
        404,
        "导入暂存文件不存在或已过期",
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = await Deno.readFile(rawPath);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        throw new ImportServiceError(
          "STAGING_NOT_FOUND",
          404,
          "导入暂存文件不存在或已过期",
        );
      }
      throw err;
    }
    return { meta, bytes, rawPath, metaPath };
  }

  async sweepExpiredStaging(): Promise<number> {
    const dir = this.stagingDir();
    const entries: Deno.DirEntry[] = [];
    try {
      for await (const entry of Deno.readDir(dir)) {
        entries.push(entry);
      }
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        return 0;
      }
      throw err;
    }

    const now = Date.now();
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile) continue;
      const name = entry.name;
      if (!name.endsWith(".raw") && !name.endsWith(".meta.json")) continue;
      const fullPath = join(dir, name);
      let stat: Deno.FileInfo;
      try {
        stat = await Deno.lstat(fullPath);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        throw err;
      }
      if (stat.isDirectory) continue;
      const mtimeMs = stat.mtime?.getTime() ?? 0;
      if (now - mtimeMs <= this.stagingTtlMs) continue;
      try {
        await Deno.remove(fullPath);
        removed++;
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
    return removed;
  }

  // -------------------------------------------------------------------------
  // Preview / commit
  // -------------------------------------------------------------------------

  private duplicateWarning(duplicateBookKey: string | null): string[] {
    if (!duplicateBookKey) return [];
    return [`检测到重复书籍（duplicate）：${duplicateBookKey}`];
  }

  private async buildPreview(params: {
    token: string;
    filename: string;
    format: LocalBookFormat;
    bytes: Uint8Array;
    sha256: string;
    duplicateBookKey: string | null;
    encodingOverride?: string | null;
    splitPreset?: TxtSplitPreset;
    customRegex?: string | null;
  }): Promise<ImportPreviewResponse> {
    const base = {
      importToken: params.token,
      format: params.format,
      originalFilename: params.filename,
      fileSize: params.bytes.byteLength,
      sha256: params.sha256,
      duplicateBookKey: params.duplicateBookKey,
    };

    if (params.format === "epub") {
      const parsed = parseEpubOrThrow(params.bytes);
      return {
        ...base,
        suggestedTitle: parsed.title,
        suggestedAuthors: parsed.authors,
        suggestedLanguage: deriveEpubLanguage(parsed),
        hasCover: parsed.cover !== null,
        warnings: [
          ...parsed.warnings,
          ...this.duplicateWarning(params.duplicateBookKey),
        ],
        epub: {
          spineCount: parsed.spineCount,
          isVerticalRtl: parsed.isVerticalRtl,
          publisher: parsed.publisher,
          description: parsed.description,
        },
      };
    }

    const detection = detectTxtEncoding(params.bytes);
    const override = validateEncodingOverride(params.encodingOverride);
    const effectiveEncoding = override ?? detection.detectedEncoding;
    const text = override !== null
      ? decodeTxtWithEncoding(params.bytes, override)
      : detection.decoded;
    const splitConfig = buildSplitConfig(
      params.splitPreset,
      params.customRegex,
    );
    const chapters = splitTxtOrThrow(text, splitConfig);
    const parsedFilename = parseFilenameMetadata(params.filename);
    return {
      ...base,
      suggestedTitle: parsedFilename.title,
      suggestedAuthors: parsedFilename.authors,
      suggestedLanguage: detectTextLanguage(text.slice(0, 8000)),
      hasCover: false,
      warnings: this.duplicateWarning(params.duplicateBookKey),
      txt: {
        detectedEncoding: detection.detectedEncoding,
        effectiveEncoding,
        encodingCandidates: [...SUPPORTED_TXT_ENCODINGS],
        snippet: text.slice(0, 600),
        splitPreset: splitConfig.preset,
        customRegex: splitConfig.customRegex,
        chapterCount: chapters.length,
        sampleToc: chapters.slice(0, 30).map((chapter, index) => ({
          index,
          title: chapter.title,
          volumeTitle: chapter.volumeTitle,
        })),
      },
    };
  }

  async previewUpload(input: {
    filename: string;
    bytes: Uint8Array;
    encodingOverride?: string | null;
    splitPreset?: TxtSplitPreset;
    customRegex?: string | null;
  }): Promise<ImportPreviewResponse> {
    await this.sweepExpiredStaging();

    if (!input.bytes || input.bytes.byteLength === 0) {
      throw new ImportServiceError("EMPTY_FILE", 400, "上传文件为空");
    }
    if (input.bytes.byteLength > this.maxUploadBytes) {
      throw new ImportServiceError(
        "FILE_TOO_LARGE",
        413,
        `文件大小超过上限（${this.maxUploadBytes} 字节）`,
      );
    }

    const filename = input.filename;
    const format = detectImportFormat(filename);
    const sha256 = await sha256Hex(input.bytes);
    const duplicateBookKey = await this.libraryDb.findLocalBookBySha256(
      sha256,
      this.store,
    );
    const token = ulid();

    const preview = await this.buildPreview({
      token,
      filename,
      format,
      bytes: input.bytes,
      sha256,
      duplicateBookKey,
      encodingOverride: input.encodingOverride,
      splitPreset: input.splitPreset,
      customRegex: input.customRegex,
    });

    const stagingMeta: StagingMeta = {
      token,
      originalFilename: filename,
      format,
      fileSize: input.bytes.byteLength,
      sha256,
      createdAtMs: Date.now(),
    };
    const rawPath = this.stagingRawPath(token);
    const metaPath = this.stagingMetaPath(token);
    await atomicWriteBytes(this.store.dataRoot, rawPath, input.bytes);
    await atomicWriteJson(this.store.dataRoot, metaPath, stagingMeta);
    return preview;
  }

  async repreviewStaging(input: {
    importToken: string;
    encodingOverride?: string | null;
    splitPreset?: TxtSplitPreset;
    customRegex?: string | null;
  }): Promise<ImportPreviewResponse> {
    const token = assertValidImportToken(input.importToken);
    const { meta, bytes } = await this.readStaging(token);
    const duplicateBookKey = await this.libraryDb.findLocalBookBySha256(
      meta.sha256,
      this.store,
    );
    return await this.buildPreview({
      token,
      filename: meta.originalFilename,
      format: meta.format,
      bytes,
      sha256: meta.sha256,
      duplicateBookKey,
      encodingOverride: input.encodingOverride,
      splitPreset: input.splitPreset,
      customRegex: input.customRegex,
    });
  }

  private async filterFolderIds(
    requested: string[] | undefined | null,
  ): Promise<string[]> {
    if (!Array.isArray(requested) || requested.length === 0) return [];
    const state = await this.store.readFolders();
    const valid = new Set(state.folders.map((folder) => folder.id));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of requested) {
      if (typeof id !== "string" || !valid.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  private requireSummary(bookKey: string): BookSummaryDto {
    const summary = this.libraryDb.getBookSummary(bookKey);
    if (!summary) {
      throw new ImportServiceError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    return summary;
  }

  async commitImport(req: ImportCommitRequest): Promise<BookSummaryDto> {
    await this.sweepExpiredStaging();

    const token = assertValidImportToken(req.importToken);
    const { meta: staging, bytes, rawPath, metaPath } = await this.readStaging(
      token,
    );
    const dataRoot = this.store.dataRoot;
    const filename = staging.originalFilename;
    const parsedFilename = parseFilenameMetadata(filename);

    let title = (req.title ?? "").trim();
    if (title.length === 0) {
      title = parsedFilename.title.trim() || filename;
    }
    const localFolders = await this.filterFolderIds(req.folders ?? []);
    const tags = cleanUniqueTags(req.tags ?? []);
    const localId = ulid();
    const bookKey = makeLocalBookKey(localId);
    const now = new Date().toISOString();
    const bookDir = localBookDir(dataRoot, localId);

    if (staging.format === "epub") {
      const parsed = parseEpubOrThrow(bytes);
      const language = req.language ?? deriveEpubLanguage(parsed);
      const authors = req.authors !== undefined
        ? cleanAuthors(req.authors)
        : cleanAuthors(parsed.authors);
      const introduction = req.introduction ?? parsed.description;

      await ensureDir(bookDir);
      const originalPath = join(bookDir, "original.epub");
      await atomicWriteBytes(dataRoot, originalPath, bytes);

      let coverFile: string | null = null;
      let coverInfo: CoverInfo | null = null;
      if (parsed.cover) {
        const ext = coverExtensionForMime(
          parsed.cover.mimeType,
          parsed.cover.ext,
        );
        coverFile = `cover${ext}`;
        const coverPath = join(bookDir, coverFile);
        await atomicWriteBytes(dataRoot, coverPath, parsed.cover.bytes);
        const coverEtag = await sha256Hex(parsed.cover.bytes);
        coverInfo = { relPath: coverFile, etag: coverEtag };
      }

      const meta: LocalBookDiskMeta = {
        schemaVersion: 1,
        bookKey,
        localId,
        title,
        authors,
        introduction,
        language,
        format: "epub",
        originalFile: "original.epub",
        originalFilename: filename,
        originalSha256: staging.sha256,
        coverFile,
        localFolders,
        tags,
        addedAt: now,
        updatedAt: now,
      };
      await this.store.writeLocalMeta(meta);

      await this.trackFile(originalPath, "local_original", bookKey);
      if (coverFile) {
        await this.trackFile(join(bookDir, coverFile), "cover", bookKey);
      }
      await this.trackFile(
        localMetaPath(dataRoot, localId),
        "local_meta",
        bookKey,
      );

      const contentRevision = await computeLocalContentRevision(meta);
      this.libraryDb.upsertLocalBookMeta(meta, coverInfo, contentRevision);
    } else {
      const detection = detectTxtEncoding(bytes);
      const detectedEncoding = detection.detectedEncoding;
      const override = validateEncodingOverride(req.encodingOverride);
      const effectiveEncoding = override ?? detectedEncoding;
      const text = decodeTxtWithEncoding(bytes, effectiveEncoding);
      const splitConfig = buildSplitConfig(req.splitPreset, req.customRegex);
      const chapters = splitTxtOrThrow(text, splitConfig);
      const language = req.language ??
        detectTextLanguage(text.slice(0, 8000));
      const authors = req.authors !== undefined
        ? cleanAuthors(req.authors)
        : cleanAuthors(parsedFilename.authors);
      const introduction = req.introduction ?? "";

      await ensureDir(bookDir);
      const originalPath = join(bookDir, "original.txt");
      await atomicWriteBytes(dataRoot, originalPath, bytes);
      const chaptersPath = localChaptersJsonlPath(dataRoot, localId);
      const records = txtChaptersToJsonlRecords(chapters, language, now);
      const lineIndices = await writeJsonlAtomic(
        dataRoot,
        chaptersPath,
        records,
      );
      const chaptersFingerprint = await computeTxtFingerprint(
        staging.sha256,
        effectiveEncoding,
        splitConfig,
      );

      const meta: LocalBookDiskMeta = {
        schemaVersion: 1,
        bookKey,
        localId,
        title,
        authors,
        introduction,
        language,
        format: "txt",
        originalFile: "original.txt",
        originalFilename: filename,
        originalSha256: staging.sha256,
        coverFile: null,
        detectedEncoding,
        encodingOverride: override,
        txtSplitConfig: splitConfig,
        chaptersFingerprint,
        chapterCount: chapters.length,
        localFolders,
        tags,
        addedAt: now,
        updatedAt: now,
      };
      await this.store.writeLocalMeta(meta);

      await this.trackFile(originalPath, "local_original", bookKey);
      await this.trackFile(chaptersPath, "local_chapters", bookKey);
      await this.trackFile(
        localMetaPath(dataRoot, localId),
        "local_meta",
        bookKey,
      );

      const contentRevision = await computeLocalContentRevision(meta);
      this.libraryDb.upsertLocalBookMeta(meta, null, contentRevision);
      this.libraryDb.upsertJsonlSections(
        bookKey,
        "",
        lineIndices,
        contentRevision,
      );
    }

    this.searchDb.invalidateBook(bookKey);
    await this.removeStagingFiles(rawPath, metaPath);
    return this.requireSummary(bookKey);
  }

  // -------------------------------------------------------------------------
  // Metadata patching
  // -------------------------------------------------------------------------

  private async resolveCoverInfo(
    bookKey: string,
    coverFile: string | null | undefined,
  ): Promise<CoverInfo | null> {
    if (!coverFile) return null;
    try {
      const resolved = await this.store.resolveCoverFile(bookKey, coverFile);
      if (!resolved) return null;
      return { relPath: coverFile, etag: resolved.etag };
    } catch {
      return null;
    }
  }

  private async resolveExistingRevision(
    bookKey: string,
    timestamp: string,
  ): Promise<string> {
    const existing = this.libraryDb.getContentRevision(bookKey);
    if (existing) return existing;
    return await sha256Hex(encoder.encode(`${bookKey}:${timestamp}`));
  }

  async patchBookMeta(
    bookKey: string,
    patch: BookPatchRequest,
  ): Promise<BookSummaryDto> {
    const parsed = parseBookKey(bookKey);
    if (!parsed) {
      throw new ImportServiceError(
        "INVALID_BOOK_KEY",
        400,
        `无效的书籍标识：${bookKey}`,
      );
    }

    const filteredFolders = patch.folders !== undefined
      ? await this.filterFolderIds(patch.folders)
      : undefined;
    const now = new Date().toISOString();
    const dataRoot = this.store.dataRoot;

    if (parsed.kind === "web") {
      const meta = await this.store.readWebMeta(
        parsed.providerId,
        parsed.novelId,
      );
      if (!meta) {
        throw new ImportServiceError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      const updated: WebNovelDiskMeta = {
        ...meta,
        bookKey: meta.bookKey || bookKey,
        titleZh: patch.title !== undefined
          ? (patch.title.trim() || null)
          : meta.titleZh,
        localFolders: filteredFolders !== undefined
          ? filteredFolders
          : (meta.localFolders ?? []),
        autoSyncEnabled: patch.autoSyncEnabled !== undefined
          ? !!patch.autoSyncEnabled
          : meta.autoSyncEnabled,
        updatedAt: now,
      };
      await this.store.writeWebMeta(updated);
      const revision = await this.resolveExistingRevision(bookKey, now);
      this.libraryDb.upsertWebBookMeta(updated, revision);
      await this.trackFile(
        webMetaPath(dataRoot, parsed.providerId, parsed.novelId),
        "web_meta",
        bookKey,
      );
      return this.requireSummary(bookKey);
    }

    if (parsed.kind === "wenku") {
      const meta = await this.store.readWenkuMeta(parsed.wenkuId);
      if (!meta) {
        throw new ImportServiceError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      const updated: WenkuNovelDiskMeta = {
        ...meta,
        bookKey: meta.bookKey || bookKey,
        titleZh: patch.title !== undefined
          ? (patch.title.trim() || null)
          : meta.titleZh,
        localFolders: filteredFolders !== undefined
          ? filteredFolders
          : (meta.localFolders ?? []),
        autoSyncEnabled: patch.autoSyncEnabled !== undefined
          ? !!patch.autoSyncEnabled
          : meta.autoSyncEnabled,
        updatedAt: now,
      };
      await this.store.writeWenkuMeta(updated);
      const coverInfo = await this.resolveCoverInfo(bookKey, updated.coverFile);
      const revision = await this.resolveExistingRevision(bookKey, now);
      this.libraryDb.upsertWenkuBookMeta(updated, coverInfo, revision);
      await this.trackFile(
        wenkuMetaPath(dataRoot, parsed.wenkuId),
        "wenku_meta",
        bookKey,
      );
      return this.requireSummary(bookKey);
    }

    // Local book
    const meta = await this.store.readLocalMeta(parsed.localId);
    if (!meta) {
      throw new ImportServiceError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }

    const nextMeta: LocalBookDiskMeta = {
      ...meta,
      bookKey: meta.bookKey || bookKey,
      title: patch.title !== undefined
        ? (patch.title.trim() || meta.title)
        : meta.title,
      authors: patch.authors !== undefined
        ? cleanAuthors(patch.authors)
        : (meta.authors ?? []),
      introduction: patch.introduction !== undefined
        ? patch.introduction
        : (meta.introduction ?? ""),
      localFolders: filteredFolders !== undefined
        ? filteredFolders
        : (meta.localFolders ?? []),
      tags: patch.tags !== undefined
        ? cleanUniqueTags(patch.tags)
        : (meta.tags ?? []),
      updatedAt: now,
    };

    let lineIndices: JsonlLineIndex[] | null = null;
    let chaptersPath: string | null = null;
    const needsResplit = nextMeta.format === "txt" &&
      (patch.encodingOverride !== undefined ||
        patch.txtSplitConfig !== undefined);

    if (needsResplit) {
      const bookDir = localBookDir(dataRoot, parsed.localId);
      const originalPath = join(
        bookDir,
        nextMeta.originalFile || "original.txt",
      );
      let originalBytes: Uint8Array;
      try {
        originalBytes = await Deno.readFile(originalPath);
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) {
          throw new ImportServiceError(
            "ORIGINAL_FILE_NOT_FOUND",
            404,
            "本地 TXT 原文件不存在",
          );
        }
        throw err;
      }

      const detectedFromBytes = detectTxtEncoding(originalBytes)
        .detectedEncoding;
      const detectedEncoding = nextMeta.detectedEncoding ??
        detectedFromBytes;
      const override = patch.encodingOverride !== undefined
        ? validateEncodingOverride(patch.encodingOverride)
        : validateEncodingOverride(nextMeta.encodingOverride ?? null);
      const effectiveEncoding = override ?? detectedEncoding;
      const text = decodeTxtWithEncoding(originalBytes, effectiveEncoding);
      const splitConfig = patch.txtSplitConfig !== undefined
        ? cloneSplitConfig(patch.txtSplitConfig)
        : cloneSplitConfig(nextMeta.txtSplitConfig);
      const chapters = splitTxtOrThrow(text, splitConfig);
      const records = txtChaptersToJsonlRecords(
        chapters,
        nextMeta.language,
        now,
      );
      chaptersPath = localChaptersJsonlPath(dataRoot, parsed.localId);
      lineIndices = await writeJsonlAtomic(dataRoot, chaptersPath, records);
      nextMeta.detectedEncoding = detectedEncoding;
      nextMeta.encodingOverride = override;
      nextMeta.txtSplitConfig = splitConfig;
      nextMeta.chaptersFingerprint = await computeTxtFingerprint(
        nextMeta.originalSha256,
        effectiveEncoding,
        splitConfig,
      );
      nextMeta.chapterCount = chapters.length;
    }

    await this.store.writeLocalMeta(nextMeta);
    const coverInfo = await this.resolveCoverInfo(bookKey, nextMeta.coverFile);
    const contentRevision = needsResplit
      ? await computeLocalContentRevision(nextMeta)
      : await this.resolveExistingRevision(bookKey, now);
    this.libraryDb.upsertLocalBookMeta(nextMeta, coverInfo, contentRevision);
    if (lineIndices !== null) {
      this.libraryDb.upsertJsonlSections(
        bookKey,
        "",
        lineIndices,
        contentRevision,
      );
    }
    await this.trackFile(
      localMetaPath(dataRoot, parsed.localId),
      "local_meta",
      bookKey,
    );
    if (chaptersPath !== null) {
      await this.trackFile(chaptersPath, "local_chapters", bookKey);
      this.searchDb.invalidateBook(bookKey);
    }
    return this.requireSummary(bookKey);
  }
}
