// Deno HTTP API router + static SPA server for novel-local.

import { extname, join, relative, resolve } from "@std/path";
import type {
  ApiErrorEnvelope,
  BookDetailDto,
  BookPatchRequest,
  BookSummaryDto,
  ChapterManifestEntry,
  FontsListResponse,
  ImportCommitRequest,
  InBookSearchResponse,
  LibraryListResponse,
  PrefsGetResponse,
  PrefsPutRequest,
  ReaderManifestDto,
  RemoteFavoredFolderDto,
  RemoteFavoredFoldersResponse,
  SettingsResponse,
  SettingsUpdateRequest,
  SyncRetryDismissRequest,
  SyncRetryRequest,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
  SyncTriggerResponse,
  SystemInfoDto,
  WenkuVolumeDto,
} from "@shared/api.ts";
import type {
  BookKind,
  FolderDefinition,
  FontInfo,
  LangKey,
  LocalBookFormat,
  ReadingProgress,
  SyncLane,
  TxtSplitPreset,
} from "@shared/models.ts";
import { parseBookKey } from "@shared/models.ts";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import type {
  AppSettingsDiskState,
  ReaderPreferences,
  SyncSettings,
} from "@shared/prefs.ts";
import type { ServerSseEvent } from "@shared/sse.ts";
import type { ServerConfig } from "../config.ts";
import type { LibraryDb } from "../db/library_db.ts";
import type { SearchDb } from "../db/search_db.ts";
import type { LibraryRebuilder } from "../db/rebuilder.ts";
import type { NoveliaAuthManager } from "../novelia/auth.ts";
import type {
  NoveliaClient,
  RemoteFavoredList,
} from "../novelia/client.ts";
import { ImportServiceError } from "../import/importer.ts";
import type { LocalImportService } from "../import/importer.ts";
import { validateAndParseEpub } from "../import/epub_parser.ts";
import type { SseEventHub } from "../sync/event_hub.ts";
import type { NovelStore } from "../storage/store.ts";
import {
  readJsonlSliceBytes,
  readJsonlWithOffsets,
  type JsonlLineIndex,
} from "../storage/jsonl.ts";
import {
  bookDirForKey,
  cacheThumbsDir,
  foldersPath,
  localBookDir,
  localChaptersJsonlPath,
  progressPath,
  toRelPath,
  webChaptersDir,
  wenkuVolumeFilePath,
} from "../storage/paths.ts";
import { applyApiSecurityHeaders, applyHtmlSecurityHeaders } from "./csp.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const MAX_FONT_BYTES = 50 * 1024 * 1024;

const ALLOWED_ASSET_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".avif",
  ".svg",
]);
const WENKU_VOLUME_ASSET_PATH_RE =
  /^volumes\/[a-zA-Z0-9._-]+\.assets\/[a-zA-Z0-9._-]+$/;
const WEB_ASSET_PATH_RE = /^assets\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+$/;

export interface SyncEngineLike {
  trigger(
    req: SyncTriggerRequest,
    trigger?: "manual" | "scheduled",
  ): SyncTriggerResponse;
  pause(lane?: SyncLane): boolean;
  resume(lane?: SyncLane): boolean;
  cancel(lane?: SyncLane): boolean;
  retryManual(req?: SyncRetryRequest): SyncTriggerResponse;
  dismissManualRetry(
    req?: SyncRetryDismissRequest,
  ): Promise<{ removed: number }>;
  getSnapshot(): SyncStateSnapshotDto;
}

export interface SyncSchedulerLike {
  reconfigure(sync: SyncSettings): Promise<void> | void;
}

export interface AppRouterDeps {
  config: ServerConfig;
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  rebuilder: LibraryRebuilder;
  auth: Pick<NoveliaAuthManager, "getStatus" | "testAndReload">;
  client?: Pick<NoveliaClient, "updateRateLimits"> &
    Partial<Pick<NoveliaClient, "listFavored">>;
  importer: LocalImportService;
  syncEngine: SyncEngineLike;
  scheduler: SyncSchedulerLike;
  events: SseEventHub;
}

type SystemSnapshotEvent = Extract<
  ServerSseEvent,
  { type: "system.snapshot" }
>;

type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

interface RouteContext {
  req: Request;
  url: URL;
  method: string;
  params: Record<string, string | undefined>;
}

class RouterHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = "RouterHttpError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  applyApiSecurityHeaders(headers);
  if (extraHeaders) {
    const extra = new Headers(extraHeaders);
    extra.forEach((value, key) => headers.set(key, value));
  }
  const body = JSON.stringify(data) ?? "null";
  return new Response(body, { status, headers });
}

function errorResponse(
  code: string,
  message: string,
  status: number,
  details?: unknown,
  extraHeaders?: HeadersInit,
): Response {
  const error: ApiErrorEnvelope["error"] = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return jsonResponse({ error } satisfies ApiErrorEnvelope, status, extraHeaders);
}

function decodePathParam(
  params: Record<string, string | undefined>,
  name: string,
): string {
  const raw = params[name];
  if (raw === undefined) {
    throw new RouterHttpError("INVALID_PARAM", 400, `缺少路径参数：${name}`);
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new RouterHttpError("INVALID_PARAM", 400, `路径参数编码无效：${name}`);
  }
}

async function readJsonObject<T extends object>(req: Request): Promise<T> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    throw new RouterHttpError("INVALID_JSON", 400, "无法读取请求体");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RouterHttpError("INVALID_JSON", 400, "请求体不是有效的 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RouterHttpError("INVALID_JSON", 400, "请求体必须是 JSON 对象");
  }
  return parsed as T;
}

async function readOptionalJsonObject<T extends object>(
  req: Request,
): Promise<T> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    throw new RouterHttpError("INVALID_JSON", 400, "无法读取请求体");
  }
  if (text.trim().length === 0) {
    return {} as T;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RouterHttpError("INVALID_JSON", 400, "请求体不是有效的 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RouterHttpError("INVALID_JSON", 400, "请求体必须是 JSON 对象");
  }
  return parsed as T;
}

function parseOptionalSyncLane(value: unknown): SyncLane | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new RouterHttpError("INVALID_LANE", 400, "无效的同步通道");
  }
  const lane = value.trim();
  if (lane.length === 0) return undefined;
  if (lane === "web" || lane === "wenku") return lane;
  throw new RouterHttpError("INVALID_LANE", 400, `无效的同步通道：${lane}`);
}

async function readOptionalSyncLane(
  ctx: RouteContext,
): Promise<SyncLane | undefined> {
  const queryLane = ctx.url.searchParams.get("lane");
  if (queryLane !== null) {
    const parsed = parseOptionalSyncLane(queryLane);
    if (parsed !== undefined) return parsed;
  }
  const body = await readOptionalSyncObject(ctx.req);
  return parseOptionalSyncLane(body.lane);
}

async function readOptionalSyncObject(req: Request): Promise<{
  lane?: unknown;
  bookKey?: unknown;
}> {
  return await readOptionalJsonObject<{ lane?: unknown; bookKey?: unknown }>(
    req,
  );
}

async function readOptionalSyncRetryRequest(
  ctx: RouteContext,
): Promise<SyncRetryRequest> {
  const body = await readOptionalSyncObject(ctx.req);
  const queryBookKey = ctx.url.searchParams.get("bookKey");
  const queryLane = ctx.url.searchParams.get("lane");

  let bookKey: string | undefined;
  if (body.bookKey !== undefined && body.bookKey !== null) {
    if (typeof body.bookKey !== "string") {
      throw new RouterHttpError("INVALID_BOOK_KEY", 400, "无效的 bookKey");
    }
    if (body.bookKey.trim().length > 0) bookKey = body.bookKey;
  }
  if (
    bookKey === undefined && queryBookKey !== null &&
    queryBookKey.trim().length > 0
  ) {
    bookKey = queryBookKey;
  }

  let lane = parseOptionalSyncLane(body.lane);
  if (lane === undefined && queryLane !== null) {
    lane = parseOptionalSyncLane(queryLane);
  }

  const result: SyncRetryRequest = {};
  if (bookKey !== undefined) result.bookKey = bookKey;
  if (lane !== undefined) result.lane = lane;
  return result;
}

function parseBookAssetRelPath(rawAssetPath: string | undefined): string {
  if (rawAssetPath === undefined || rawAssetPath.length === 0) {
    throw new RouterHttpError("INVALID_ASSET_PATH", 400, "缺少资源路径");
  }
  if (
    rawAssetPath.startsWith("/") ||
    rawAssetPath.includes("\\") ||
    rawAssetPath.includes("\0") ||
    rawAssetPath.includes("..")
  ) {
    throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
  }
  const rawSegments = rawAssetPath.split("/");
  if (rawSegments.some((segment) => segment.length === 0)) {
    throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
  }
  const decodedSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
    if (
      decoded.length === 0 ||
      decoded === "." ||
      decoded.includes("..") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
    decodedSegments.push(decoded);
  }
  const decodedPath = decodedSegments.join("/");
  let relPath: string;
  if (decodedPath.startsWith("volumes/")) {
    if (!WENKU_VOLUME_ASSET_PATH_RE.test(decodedPath)) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
    relPath = decodedPath;
  } else if (decodedPath.startsWith("assets/")) {
    if (!WEB_ASSET_PATH_RE.test(decodedPath)) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
    relPath = decodedPath;
  } else {
    if (!decodedSegments.every((segment) => /^[a-zA-Z0-9._-]+$/.test(segment))) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
    relPath = `assets/${decodedPath}`;
    if (!WEB_ASSET_PATH_RE.test(relPath)) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }
  }
  const ext = extname(relPath).toLowerCase();
  if (!ALLOWED_ASSET_EXTENSIONS.has(ext)) {
    throw new RouterHttpError("UNSUPPORTED_ASSET_TYPE", 400, "不支持的资源类型");
  }
  return relPath;
}

function syncEngineErrorLike(
  err: unknown,
): { code: string; message: string; status: number } | null {
  if (!(err instanceof Error)) return null;
  const candidate = err as Error & { code?: unknown; status?: unknown };
  if (
    typeof candidate.code === "string" &&
    typeof candidate.status === "number" &&
    Number.isFinite(candidate.status)
  ) {
    return {
      code: candidate.code,
      message: candidate.message || candidate.code,
      status: candidate.status,
    };
  }
  return null;
}

async function parseFormData(req: Request): Promise<FormData> {
  try {
    return await req.formData();
  } catch {
    throw new RouterHttpError("INVALID_FORM_DATA", 400, "无效的表单数据");
  }
}

function isUploadedFile(value: FormDataEntryValue | null): value is File {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as unknown as {
    arrayBuffer?: unknown;
    name?: unknown;
    size?: unknown;
  };
  return typeof candidate.arrayBuffer === "function" &&
    typeof candidate.name === "string" &&
    typeof candidate.size === "number";
}

function formString(form: FormData, key: string): string | null {
  const value = form.get(key);
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const quoted = `"${etag}"`;
  return trimmed.split(",").some((part) => {
    const token = part.trim();
    return token === quoted || token === etag || token === `W/${quoted}`;
  });
}

function recordToLineIndex(
  record: ChapterJsonlRecord,
  byteOffset: number,
  byteLength: number,
): JsonlLineIndex {
  const paragraphs = Array.isArray(record.paragraphs) ? record.paragraphs : [];
  const gptParagraphs = Array.isArray(record.gptParagraphs)
    ? record.gptParagraphs
    : null;
  const sakuraParagraphs = Array.isArray(record.sakuraParagraphs)
    ? record.sakuraParagraphs
    : null;
  return {
    seq: typeof record.seq === "number" && Number.isFinite(record.seq)
      ? record.seq
      : 0,
    chapterId: record.chapterId,
    volumeTitle: record.volumeTitle ?? null,
    titleJp: record.titleJp ?? null,
    titleZh: record.titleZh ?? null,
    byteOffset,
    byteLength,
    primaryUtf8Bytes:
      typeof record.primaryUtf8Bytes === "number" &&
        Number.isFinite(record.primaryUtf8Bytes)
        ? record.primaryUtf8Bytes
        : 256,
    paragraphCount: paragraphs.length,
    hasJp: paragraphs.length > 0,
    hasGpt: !!gptParagraphs && gptParagraphs.length > 0,
    hasSakura: !!sakuraParagraphs && sakuraParagraphs.length > 0,
    gptGlossaryUuid: record.gptGlossaryUuid ?? null,
    sakuraGlossaryUuid: record.sakuraGlossaryUuid ?? null,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    contentHash: record.contentHash ?? null,
  };
}

function entriesToLineIndices(
  entries: Awaited<ReturnType<typeof readJsonlWithOffsets>>,
): JsonlLineIndex[] {
  return entries.map((entry) =>
    recordToLineIndex(entry.record, entry.byteOffset, entry.byteLength)
  );
}

/**
 * Reads a byte slice and verifies it still contains the expected chapterId.
 * Returns null when the cached offset/length is stale or unreadable so callers
 * can self-heal by rescanning the JSONL file.
 */
async function readVerifiedSlice(
  filePath: string,
  byteOffset: number,
  byteLength: number,
  expectedChapterId: string,
): Promise<Uint8Array | null> {
  if (
    !Number.isFinite(byteOffset) || !Number.isFinite(byteLength) ||
    byteOffset < 0 || byteLength <= 0
  ) {
    return null;
  }
  try {
    const bytes = await readJsonlSliceBytes(filePath, byteOffset, byteLength);
    const parsed = JSON.parse(decoder.decode(bytes)) as { chapterId?: unknown };
    if (
      parsed && typeof parsed === "object" &&
      parsed.chapterId === expectedChapterId
    ) {
      return bytes;
    }
    return null;
  } catch {
    return null;
  }
}

async function sliceForEntry(
  filePath: string,
  entry: { record: ChapterJsonlRecord; byteOffset: number; byteLength: number },
): Promise<Uint8Array> {
  try {
    return await readJsonlSliceBytes(
      filePath,
      entry.byteOffset,
      entry.byteLength,
    );
  } catch {
    return encoder.encode(JSON.stringify(entry.record));
  }
}

function parseIntParam(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.trunc(parsed);
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function asBodyInit(bytes: Uint8Array): BodyInit {
  return bytes as unknown as BodyInit;
}

function fontMimeType(format: FontInfo["format"]): string {
  switch (format) {
    case "woff2":
      return "font/woff2";
    case "woff":
      return "font/woff";
    case "ttf":
      return "font/ttf";
    case "otf":
      return "font/otf";
  }
}

function staticMimeType(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    case ".webmanifest":
      return "application/manifest+json";
    case ".json":
      return "application/json; charset=utf-8";
    case ".ico":
      return "image/x-icon";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".map":
      return "application/json; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    default:
      return null;
  }
}

async function fileSizeBytes(filePath: string): Promise<number> {
  try {
    const stat = await Deno.stat(filePath);
    return stat.isFile ? stat.size : 0;
  } catch (err) {
    if (
      err instanceof Deno.errors.NotFound ||
      err instanceof Deno.errors.NotADirectory
    ) {
      return 0;
    }
    throw err;
  }
}

async function sumDbFilesBytes(dbPath: string): Promise<number> {
  return (await fileSizeBytes(dbPath)) +
    (await fileSizeBytes(`${dbPath}-wal`)) +
    (await fileSizeBytes(`${dbPath}-shm`));
}

async function directoryBytes(dirPath: string): Promise<number> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(dirPath)) {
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
  let total = 0;
  for (const entry of entries) {
    const child = join(dirPath, entry.name);
    if (entry.isDirectory) {
      total += await directoryBytes(child);
    } else if (entry.isFile) {
      try {
        const stat = await Deno.stat(child);
        if (stat.isFile) total += stat.size;
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
  }
  return total;
}

type RangeResult =
  | { ok: true; start: number; end: number }
  | { ok: false };

function parseRangeHeader(raw: string, totalSize: number): RangeResult {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
  if (!match) return { ok: false };
  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";
  if (totalSize <= 0) return { ok: false };
  if (startStr === "" && endStr === "") return { ok: false };
  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffix);
    return { ok: true, start, end: totalSize - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { ok: false };
  }
  if (endStr === "") {
    return { ok: true, start, end: totalSize - 1 };
  }
  const endRaw = Number(endStr);
  if (!Number.isSafeInteger(endRaw) || endRaw < start) return { ok: false };
  return { ok: true, start, end: Math.min(endRaw, totalSize - 1) };
}

async function readFileRange(
  filePath: string,
  start: number,
  length: number,
): Promise<Uint8Array> {
  const file = await Deno.open(filePath, { read: true });
  try {
    await file.seek(start, Deno.SeekMode.Start);
    const out = new Uint8Array(length);
    let read = 0;
    while (read < length) {
      const n = await file.read(out.subarray(read));
      if (n === null || n === 0) {
        throw new Error("Unexpected EOF while reading file range");
      }
      read += n;
    }
    return out;
  } finally {
    file.close();
  }
}

export function createAppHandler(
  deps: AppRouterDeps,
): (req: Request) => Promise<Response> {
  const dataRoot = deps.store.dataRoot;

  const trackExistingFile = async (
    absPath: string,
    kind: string,
    bookKey: string | null,
  ): Promise<void> => {
    try {
      const stat = await Deno.stat(absPath);
      if (!stat.isFile) return;
      deps.libraryDb.upsertTrackedFile({
        relPath: toRelPath(dataRoot, absPath),
        kind,
        bookKey,
        size: stat.size,
        mtimeMs: Math.trunc(stat.mtime?.getTime() ?? 0),
      });
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        return;
      }
      throw err;
    }
  };

  // -------------------------------------------------------------------------
  // Books
  // -------------------------------------------------------------------------

  const handleListBooks = (ctx: RouteContext): Response => {
    const { url } = ctx;
    const q = url.searchParams.get("q")?.trim() ?? "";
    const kindRaw = url.searchParams.get("kind");
    const kind: BookKind | undefined = kindRaw === "web" ||
        kindRaw === "wenku" || kindRaw === "local"
      ? kindRaw
      : undefined;
    const folderIdRaw = url.searchParams.get("folderId");
    const folderId = folderIdRaw && folderIdRaw.length > 0
      ? folderIdRaw
      : undefined;
    const translationRaw = url.searchParams.get("translation");
    const translation:
      | "all"
      | "sakura"
      | "gpt"
      | "any_zh"
      | "untranslated"
      | undefined = translationRaw === "all" || translationRaw === "sakura" ||
        translationRaw === "gpt" || translationRaw === "any_zh" ||
        translationRaw === "untranslated"
      ? translationRaw
      : undefined;
    const sortRaw = url.searchParams.get("sort");
    const sort: "last_read" | "updated" | "added" | "title" | undefined =
      sortRaw === "last_read" || sortRaw === "updated" ||
        sortRaw === "added" || sortRaw === "title"
        ? sortRaw
        : undefined;
    const limitRaw = url.searchParams.get("limit");
    const limitNum = limitRaw !== null ? Number(limitRaw) : NaN;
    const limit = Number.isFinite(limitNum) && limitNum > 0
      ? Math.min(200, Math.max(1, Math.trunc(limitNum)))
      : undefined;
    const offsetRaw = url.searchParams.get("offset");
    const offsetNum = offsetRaw !== null ? Number(offsetRaw) : NaN;
    const offset = Number.isFinite(offsetNum) && offsetNum >= 0
      ? Math.max(0, Math.trunc(offsetNum))
      : undefined;
    const result: LibraryListResponse = deps.libraryDb.listBooks({
      query: q.length > 0 ? q : undefined,
      kind,
      folderId,
      translation,
      sort,
      limit,
      offset,
    });
    return jsonResponse(result);
  };

  const handleGetBook = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const summary = deps.libraryDb.getBookSummary(bookKey);
    if (!summary) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const parsed = parseBookKey(bookKey);
    const progress = deps.libraryDb.getProgress(bookKey);
    const contentRevision = deps.libraryDb.getContentRevision(bookKey) ?? "";

    const detail: BookDetailDto = {
      ...summary,
      introduction: "",
      introductionJp: null,
      keywords: [],
      attentions: [],
      artists: [],
      publisher: null,
      imprint: null,
      glossary: {},
      contentRevision,
      progress,
    };

    if (summary.kind === "web") {
      const meta = parsed?.kind === "web"
        ? await deps.store.readWebMeta(parsed.providerId, parsed.novelId)
        : null;
      detail.introduction = (meta?.introductionZh &&
          meta.introductionZh.trim().length > 0)
        ? meta.introductionZh
        : (meta?.introductionJp ?? "");
      detail.introductionJp = meta?.introductionJp ?? null;
      detail.keywords = meta?.keywords ?? [];
      detail.attentions = meta?.attentions ?? [];
      detail.glossary = meta?.glossary ?? {};
      detail.webToc = deps.libraryDb.getWebToc(bookKey);
      detail.webVolumes = deps.libraryDb.getWebVolumes(
        bookKey,
        meta?.volumes ?? null,
      );
    } else if (summary.kind === "wenku") {
      const meta = parsed?.kind === "wenku"
        ? await deps.store.readWenkuMeta(parsed.wenkuId)
        : null;
      detail.introduction = meta?.introduction ?? "";
      detail.keywords = meta?.keywords ?? [];
      detail.artists = meta?.artists ?? [];
      detail.publisher = meta?.publisher ?? null;
      detail.imprint = meta?.imprint ?? null;
      detail.glossary = meta?.glossary ?? {};
      const encodedKey = encodeURIComponent(bookKey);
      const volumes: WenkuVolumeDto[] = deps.libraryDb.getWenkuVolumes(
        bookKey,
      ).map((vol) => ({
        ...vol,
        coverUrl: vol.hasCover
          ? `/api/books/${encodedKey}/cover?volumeKey=${
            encodeURIComponent(vol.volumeKey)
          }`
          : (vol.coverUrl ?? null),
      }));
      detail.wenkuVolumes = volumes;
    } else {
      const meta = parsed?.kind === "local"
        ? await deps.store.readLocalMeta(parsed.localId)
        : null;
      const format: LocalBookFormat = meta?.format ??
        (summary.localFormat === "epub" ? "epub" : "txt");
      detail.introduction = meta?.introduction ?? "";
      detail.keywords = meta?.tags ?? [];
      let chapterCount = meta?.chapterCount ?? 0;
      let toc: { sectionIndex: number; title: string; volumeTitle?: string | null }[] =
        [];
      if (format === "txt") {
        const sections = deps.libraryDb.getJsonlSections(bookKey, "");
        chapterCount = meta?.chapterCount ?? sections.length;
        toc = sections.map((section) => ({
          sectionIndex: section.sectionIndex,
          title: section.titleZh || section.titleJp || section.chapterId ||
            `第 ${section.sectionIndex + 1} 节`,
          volumeTitle: section.volumeTitle ?? null,
        }));
      } else if (parsed?.kind === "local") {
        try {
          const origName = meta?.originalFile || "original.epub";
          const bytes = await Deno.readFile(
            join(localBookDir(dataRoot, parsed.localId), origName),
          );
          const epubInfo = validateAndParseEpub(bytes);
          chapterCount = meta?.chapterCount ?? epubInfo.spineCount;
          toc = epubInfo.toc.map((entry, index) => ({
            sectionIndex: index,
            title: entry.title,
          }));
        } catch {
          toc = [];
        }
      }
      detail.localMeta = {
        format,
        originalFilename: meta?.originalFilename ?? "",
        language: meta?.language ?? "other",
        detectedEncoding: meta?.detectedEncoding ?? null,
        encodingOverride: meta?.encodingOverride ?? null,
        txtSplitConfig: meta?.txtSplitConfig ?? null,
        chapterCount,
        toc,
      };
    }

    return jsonResponse(detail);
  };

  const handlePatchBook = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const body = await readJsonObject<BookPatchRequest>(ctx.req);
    const updated: BookSummaryDto = await deps.importer.patchBookMeta(
      bookKey,
      body,
    );
    return jsonResponse(updated);
  };

  const handleDeleteBook = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    if (!deps.libraryDb.getBookRow(bookKey)) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    await deps.store.deleteBookDirectory(bookKey);
    deps.libraryDb.deleteBook(bookKey);
    for (const entry of deps.libraryDb.getAllTrackedFiles().values()) {
      if (entry.bookKey === bookKey) {
        deps.libraryDb.deleteTrackedFile(entry.relPath);
      }
    }
    deps.searchDb.invalidateBook(bookKey);
    return jsonResponse({ deleted: true, bookKey });
  };

  const resolveBookCoverRelPath = async (
    bookKey: string,
    volumeKey: string | null,
  ): Promise<string | null> => {
    const parsed = parseBookKey(bookKey);
    let relPath: string | null = null;

    if (volumeKey && parsed?.kind === "wenku") {
      const vol = deps.libraryDb.getWenkuVolume(bookKey, volumeKey) as
        | (WenkuVolumeDto & {
          relPath?: string | null;
          coverRelPath?: string | null;
        })
        | null;
      if (
        typeof vol?.coverRelPath === "string" && vol.coverRelPath.length > 0
      ) {
        relPath = vol.coverRelPath;
      }
      if (!relPath) {
        // library_db's public volume DTO may not expose coverRelPath; fall back
        // to the canonical Wenku disk metadata bib entry for this volume.
        try {
          const meta = await deps.store.readWenkuMeta(parsed.wenkuId);
          if (meta) {
            const volumes = meta.remoteVolumes ?? [];
            let index = volumes.findIndex((rv) =>
              rv.volumeKey === volumeKey ||
              (vol && rv.volumeId === vol.volumeId)
            );
            if (index < 0 && vol) {
              index = volumes.findIndex((rv) =>
                rv.volumeKey === vol.volumeKey
              );
            }
            const bibs = meta.bibVolumes ?? [];
            let bib = index >= 0 ? bibs[index] : undefined;
            if (!bib && vol) {
              bib = bibs.find((entry) =>
                !!entry.asin &&
                (entry.asin === vol.volumeId || entry.asin === volumeKey)
              );
            }
            if (!bib && vol && bibs.length === 1) bib = bibs[0];
            if (typeof bib?.coverFile === "string" && bib.coverFile.length > 0) {
              relPath = bib.coverFile;
            }
          }
        } catch {
          // Fall through to the book-level cover.
        }
      }
    } else if (volumeKey && parsed?.kind === "web") {
      try {
        const meta = await deps.store.readWebMeta(
          parsed.providerId,
          parsed.novelId,
        );
        const matched = meta?.volumes?.find((entry) =>
          entry.volumeKey === volumeKey
        );
        if (
          typeof matched?.coverFile === "string" &&
          matched.coverFile.length > 0
        ) {
          relPath = matched.coverFile;
        }
      } catch {
        // Fall through to the book-level cover.
      }
    }

    if (!relPath) {
      const row = deps.libraryDb.getBookRow(bookKey);
      relPath = typeof row?.cover_rel_path === "string" &&
          row.cover_rel_path.length > 0
        ? row.cover_rel_path
        : null;
    }
    return relPath;
  };

  const handleGetCover = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    let volumeKey: string | null;
    if (ctx.params.volumeKey !== undefined) {
      const decoded = decodePathParam(ctx.params, "volumeKey");
      volumeKey = decoded.length > 0 ? decoded : null;
    } else {
      const volumeKeyRaw = ctx.url.searchParams.get("volumeKey");
      volumeKey = volumeKeyRaw && volumeKeyRaw.length > 0
        ? volumeKeyRaw
        : null;
    }
    const relPath = await resolveBookCoverRelPath(bookKey, volumeKey);
    const resolved = await deps.store.resolveCoverFile(bookKey, relPath);
    if (!resolved) {
      throw new RouterHttpError(
        "COVER_NOT_FOUND",
        404,
        `封面不存在：${bookKey}`,
      );
    }
    const etag = `"${resolved.etag}"`;
    const baseHeaders = new Headers();
    baseHeaders.set("ETag", etag);
    baseHeaders.set("Content-Type", resolved.mimeType);
    baseHeaders.set("Cache-Control", "public, max-age=86400");
    if (resolved.mimeType === "image/svg+xml") {
      baseHeaders.set(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'",
      );
    }
    applyApiSecurityHeaders(baseHeaders);

    if (matchesEtag(ctx.req.headers.get("if-none-match"), resolved.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    const headers = new Headers(baseHeaders);
    headers.set("Content-Length", String(resolved.size));
    if (ctx.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const bytes = await Deno.readFile(resolved.absPath);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  const handleGetBookAsset = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    if (!parseBookKey(bookKey)) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const relPath = parseBookAssetRelPath(ctx.params.assetPath);
    const bookDir = resolve(bookDirForKey(dataRoot, bookKey));
    const absPath = resolve(bookDir, relPath);
    const relCheck = relative(bookDir, absPath).replaceAll("\\", "/");
    if (
      !relCheck ||
      relCheck === ".." ||
      relCheck.startsWith("../") ||
      relCheck.startsWith("/") ||
      relCheck !== relPath
    ) {
      throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
    }

    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(absPath);
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        throw new RouterHttpError(
          "ASSET_NOT_FOUND",
          404,
          `资源不存在：${relPath}`,
        );
      }
      throw err;
    }
    if (!stat.isFile) {
      throw new RouterHttpError(
        "ASSET_NOT_FOUND",
        404,
        `资源不存在：${relPath}`,
      );
    }

    try {
      const realBookDir = await Deno.realPath(bookDir);
      const realAbsPath = await Deno.realPath(absPath);
      const realRel = relative(realBookDir, realAbsPath).replaceAll("\\", "/");
      if (
        !realRel ||
        realRel === ".." ||
        realRel.startsWith("../") ||
        realRel.startsWith("/")
      ) {
        throw new RouterHttpError("INVALID_ASSET_PATH", 400, "无效的资源路径");
      }
    } catch (err) {
      if (err instanceof RouterHttpError) throw err;
      if (
        !(err instanceof Deno.errors.NotFound) &&
        !(err instanceof Deno.errors.NotADirectory)
      ) {
        throw err;
      }
    }

    const size = stat.size;
    const mtimeMs = Math.trunc(stat.mtime?.getTime() ?? 0);
    const etag = `${size}-${mtimeMs}`;
    const headers = new Headers();
    const contentType = deps.store.mimeTypeForExt(extname(relPath));
    headers.set("Content-Type", contentType);
    headers.set("ETag", `"${etag}"`);
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    if (contentType === "image/svg+xml") {
      headers.set(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'",
      );
    }
    applyApiSecurityHeaders(headers);

    if (matchesEtag(ctx.req.headers.get("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }

    headers.set("Content-Length", String(size));
    if (ctx.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const bytes = await Deno.readFile(absPath);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  // -------------------------------------------------------------------------
  // Manifest & chapter
  // -------------------------------------------------------------------------

  const handleGetManifest = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const summary = deps.libraryDb.getBookSummary(bookKey);
    if (!summary) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const parsed = parseBookKey(bookKey);
    const progress = deps.libraryDb.getProgress(bookKey);
    const contentRevision = deps.libraryDb.getContentRevision(bookKey) ?? "";
    const volumeKeyRaw = ctx.url.searchParams.get("volumeKey");
    const requestedVolumeKey = volumeKeyRaw && volumeKeyRaw.length > 0
      ? volumeKeyRaw
      : null;

    const manifest: ReaderManifestDto = {
      bookKey,
      volumeKey: null,
      kind: summary.kind,
      readerType: "chapter-jsonl",
      title: summary.title,
      titleJp: summary.titleJp,
      authors: summary.authors,
      language: "ja",
      contentRevision,
      mergeRev: null,
      hasCover: summary.hasCover,
      progress,
    };

    if (summary.kind === "web") {
      const meta = parsed?.kind === "web"
        ? await deps.store.readWebMeta(parsed.providerId, parsed.novelId)
        : null;
      const webVolumes = deps.libraryDb.getWebVolumes(
        bookKey,
        meta?.volumes ?? null,
      );
      const toc = deps.libraryDb.getWebToc(bookKey);
      const blobs = deps.libraryDb.getWebChapterBlobs(bookKey);
      const sections: ChapterManifestEntry[] = [];
      let currentVolumeTitle: string | null = null;
      for (const item of toc) {
        if (item.isHeading) {
          currentVolumeTitle = (item.titleZh && item.titleZh.trim().length > 0)
            ? item.titleZh
            : (item.titleJp && item.titleJp.trim().length > 0 ? item.titleJp : null);
          continue;
        }
        if (!item.downloaded || !item.chapterId) continue;
        const blob = blobs.get(item.chapterId);
        const group = webVolumes.find((volume) =>
          item.tocIndex >= volume.startTocIndex &&
          item.tocIndex <= volume.endTocIndex
        );
        const groupTitle = group
          ? (group.titleZh && group.titleZh.trim().length > 0
            ? group.titleZh
            : (group.title && group.title.trim().length > 0
              ? group.title
              : group.volumeKey))
          : currentVolumeTitle;
        sections.push({
          sectionIndex: sections.length,
          chapterId: item.chapterId,
          volumeKey: group?.volumeKey ?? null,
          volumeTitle: groupTitle,
          volumeTitleZh: group?.titleZh ?? null,
          volumeCoverUrl: group?.coverUrl ?? null,
          titleJp: item.titleJp && item.titleJp.length > 0
            ? item.titleJp
            : null,
          titleZh: item.titleZh ?? null,
          size: Math.max(256, blob?.primaryUtf8Bytes ?? 256),
          hasJp: blob ? blob.hasJp : item.hasJp,
          hasGpt: blob ? blob.hasGpt : item.hasGpt,
          hasSakura: blob ? blob.hasSakura : item.hasSakura,
        });
      }
      manifest.readerType = "chapter-jsonl";
      manifest.sections = sections;
    } else if (summary.kind === "wenku") {
      const volumes = deps.libraryDb.getWenkuVolumes(bookKey);
      let selected: WenkuVolumeDto | null = null;
      if (requestedVolumeKey) {
        const candidate = volumes.find((vol) =>
          vol.volumeKey === requestedVolumeKey
        );
        if (candidate && candidate.status === "ready") selected = candidate;
      }
      if (!selected && progress?.volumeKey) {
        const candidate = volumes.find((vol) =>
          vol.volumeKey === progress.volumeKey && vol.status === "ready"
        );
        if (candidate) selected = candidate;
      }
      if (!selected) {
        selected = volumes.find((vol) => vol.status === "ready") ?? null;
      }
      if (!selected) {
        throw new RouterHttpError(
          "NO_READY_VOLUME",
          404,
          `该书没有已就绪的卷：${bookKey}`,
        );
      }

      const readyVolumes = volumes.filter((vol) => vol.status === "ready");
      const index = readyVolumes.findIndex((vol) =>
        vol.volumeKey === selected!.volumeKey
      );
      const prev = index > 0 ? readyVolumes[index - 1] : null;
      const next = index >= 0 && index + 1 < readyVolumes.length
        ? readyVolumes[index + 1]
        : null;
      const adjacent = {
        prev: prev
          ? {
            volumeKey: prev.volumeKey,
            title: prev.titleZh || prev.title || prev.volumeKey,
          }
          : null,
        next: next
          ? {
            volumeKey: next.volumeKey,
            title: next.titleZh || next.title || next.volumeKey,
          }
          : null,
      };

      const volumeCoverUrl = selected.hasCover
        ? `/api/books/${encodeURIComponent(bookKey)}/cover?volumeKey=${
          encodeURIComponent(selected.volumeKey)
        }`
        : null;
      manifest.volumeKey = selected.volumeKey;
      manifest.volumeTitle = selected.titleZh || selected.title ||
        selected.volumeKey;
      manifest.volumeCoverUrl = volumeCoverUrl;
      manifest.mergeRev = selected.mergeRev;
      manifest.adjacentVolumes = adjacent;

      if (selected.format === "epub") {
        manifest.readerType = "epub";
        manifest.epubUrl = `/api/books/${
          encodeURIComponent(bookKey)
        }/epub?volumeKey=${
          encodeURIComponent(selected.volumeKey)
        }&rev=${selected.mergeRev}`;
      } else {
        manifest.readerType = "chapter-jsonl";
        const sections = deps.libraryDb.getJsonlSections(
          bookKey,
          selected.volumeKey,
        ).map((section) => ({
          sectionIndex: section.sectionIndex,
          chapterId: section.chapterId,
          volumeKey: selected!.volumeKey,
          volumeTitle: selected!.title,
          volumeTitleZh: selected!.titleZh,
          volumeCoverUrl,
          titleJp: section.titleJp,
          titleZh: section.titleZh,
          size: Math.max(256, section.primaryUtf8Bytes),
          hasJp: section.hasJp,
          hasGpt: section.hasGpt,
          hasSakura: section.hasSakura,
        }));
        manifest.sections = sections;
      }
    } else {
      const meta = parsed?.kind === "local"
        ? await deps.store.readLocalMeta(parsed.localId)
        : null;
      const format: LocalBookFormat = meta?.format ??
        (summary.localFormat === "epub" ? "epub" : "txt");
      manifest.language = meta?.language ?? "other";
      if (format === "epub") {
        manifest.readerType = "epub";
        manifest.epubUrl = `/api/books/${
          encodeURIComponent(bookKey)
        }/epub?rev=${encodeURIComponent(contentRevision)}`;
      } else {
        manifest.readerType = "chapter-jsonl";
        manifest.sections = deps.libraryDb.getJsonlSections(bookKey, "").map(
          (section) => ({
            sectionIndex: section.sectionIndex,
            chapterId: section.chapterId,
            volumeTitle: section.volumeTitle,
            titleJp: section.titleJp,
            titleZh: section.titleZh,
            size: Math.max(256, section.primaryUtf8Bytes),
            hasJp: section.hasJp,
            hasGpt: section.hasGpt,
            hasSakura: section.hasSakura,
          }),
        );
      }
    }

    return jsonResponse(manifest);
  };

  const chapterResponse = (bytes: Uint8Array): Response => {
    const headers = new Headers();
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("Cache-Control", "private, max-age=60");
    applyApiSecurityHeaders(headers);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  const handleGetChapter = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const row = deps.libraryDb.getBookRow(bookKey);
    if (!row) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const kind = String(row.kind ?? "") as BookKind;
    const url = ctx.url;
    const sectionIndex = parseIntParam(url, "sectionIndex");
    const chapterIdRaw = url.searchParams.get("chapterId");
    const chapterIdParam = chapterIdRaw && chapterIdRaw.length > 0
      ? chapterIdRaw
      : null;
    const volumeKeyRaw = url.searchParams.get("volumeKey");
    const volumeKeyParam = volumeKeyRaw && volumeKeyRaw.length > 0
      ? volumeKeyRaw
      : null;

    if (kind === "web") {
      let chapterId = chapterIdParam;
      if (!chapterId && sectionIndex !== null) {
        const toc = deps.libraryDb.getWebToc(bookKey);
        const match = toc.find((item) =>
          !item.isHeading && item.sectionIndex === sectionIndex &&
          !!item.chapterId
        );
        if (match?.chapterId) chapterId = match.chapterId;
      }
      if (!chapterId) {
        throw new RouterHttpError(
          "CHAPTER_NOT_FOUND",
          404,
          "未找到指定章节",
        );
      }
      const blob = deps.libraryDb.getWebChapterBlob(bookKey, chapterId);
      if (!blob) {
        throw new RouterHttpError(
          "CHAPTER_NOT_FOUND",
          404,
          `未找到章节：${chapterId}`,
        );
      }
      const parsed = parseBookKey(bookKey);
      if (!parsed || parsed.kind !== "web") {
        throw new RouterHttpError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      const packPath = join(
        webChaptersDir(dataRoot, parsed.providerId, parsed.novelId),
        blob.packFile,
      );
      const fastBytes = await readVerifiedSlice(
        packPath,
        blob.byteOffset,
        blob.byteLength,
        chapterId,
      );
      if (fastBytes) {
        return chapterResponse(fastBytes);
      }

      const entries = await readJsonlWithOffsets(packPath);
      const lines = entriesToLineIndices(entries);
      deps.libraryDb.upsertWebPackBlobs(bookKey, blob.packFile, lines);
      const match = entries.find((entry) =>
        entry.record.chapterId === chapterId
      );
      if (!match) {
        throw new RouterHttpError(
          "CHAPTER_NOT_FOUND",
          404,
          `未找到章节：${chapterId}`,
        );
      }
      const bytes = await sliceForEntry(packPath, match);
      return chapterResponse(bytes);
    }

    const volumeKey = kind === "wenku" ? (volumeKeyParam ?? "") : "";
    let section = sectionIndex !== null
      ? deps.libraryDb.getJsonlSection(bookKey, volumeKey, sectionIndex)
      : null;
    if (!section && chapterIdParam) {
      const sameVolume = deps.libraryDb.getJsonlSections(bookKey, volumeKey);
      section = sameVolume.find((s) => s.chapterId === chapterIdParam) ?? null;
      if (!section && kind === "wenku") {
        const allSections = deps.libraryDb.getJsonlSections(bookKey);
        section = allSections.find((s) =>
          s.chapterId === chapterIdParam
        ) ?? null;
      }
    }
    if (!section) {
      throw new RouterHttpError(
        "CHAPTER_NOT_FOUND",
        404,
        "未找到指定章节",
      );
    }

    let jsonlPath: string;
    if (kind === "wenku") {
      const parsed = parseBookKey(bookKey);
      if (!parsed || parsed.kind !== "wenku") {
        throw new RouterHttpError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      jsonlPath = wenkuVolumeFilePath(
        dataRoot,
        parsed.wenkuId,
        section.volumeKey || volumeKey,
        "jsonl",
      );
    } else {
      const parsed = parseBookKey(bookKey);
      if (!parsed || parsed.kind !== "local") {
        throw new RouterHttpError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      jsonlPath = localChaptersJsonlPath(dataRoot, parsed.localId);
    }

    const fastBytes = await readVerifiedSlice(
      jsonlPath,
      section.byteOffset,
      section.byteLength,
      section.chapterId,
    );
    if (fastBytes) {
      return chapterResponse(fastBytes);
    }

    const entries = await readJsonlWithOffsets(jsonlPath);
    const lines = entriesToLineIndices(entries);
    deps.libraryDb.upsertJsonlSections(
      bookKey,
      section.volumeKey || volumeKey,
      lines,
    );
    const match = entries.find((entry) =>
      entry.record.chapterId === (chapterIdParam ?? section.chapterId)
    );
    if (!match) {
      throw new RouterHttpError(
        "CHAPTER_NOT_FOUND",
        404,
        "未找到指定章节",
      );
    }
    const bytes = await sliceForEntry(jsonlPath, match);
    return chapterResponse(bytes);
  };

  const handleGetEpub = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const row = deps.libraryDb.getBookRow(bookKey);
    if (!row) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const parsed = parseBookKey(bookKey);
    if (!parsed) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const kind = String(row.kind ?? parsed.kind) as BookKind;
    const volumeKeyRaw = ctx.url.searchParams.get("volumeKey");
    const volumeKeyParam = volumeKeyRaw && volumeKeyRaw.length > 0
      ? volumeKeyRaw
      : null;
    let epubPath: string | null = null;

    if (kind === "local") {
      if (parsed.kind !== "local") {
        throw new RouterHttpError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      const meta = await deps.store.readLocalMeta(parsed.localId);
      const format = String(row.local_format ?? meta?.format ?? "txt");
      if (format !== "epub") {
        throw new RouterHttpError(
          "EPUB_NOT_FOUND",
          404,
          "该书没有 EPUB 文件",
        );
      }
      const origName = meta?.originalFile || "original.epub";
      epubPath = join(localBookDir(dataRoot, parsed.localId), origName);
    } else if (kind === "wenku") {
      if (parsed.kind !== "wenku") {
        throw new RouterHttpError(
          "BOOK_NOT_FOUND",
          404,
          `书籍不存在：${bookKey}`,
        );
      }
      type VolumeWithRel = WenkuVolumeDto & { relPath?: string | null };
      let vol: VolumeWithRel | null = null;
      if (volumeKeyParam) {
        vol = deps.libraryDb.getWenkuVolume(bookKey, volumeKeyParam) as
          | VolumeWithRel
          | null;
      } else {
        const progress = deps.libraryDb.getProgress(bookKey);
        if (progress?.volumeKey) {
          const candidate = deps.libraryDb.getWenkuVolume(
            bookKey,
            progress.volumeKey,
          ) as VolumeWithRel | null;
          if (
            candidate && candidate.status === "ready" &&
            candidate.format === "epub"
          ) {
            vol = candidate;
          }
        }
        if (!vol) {
          const vols = deps.libraryDb.getWenkuVolumes(bookKey);
          const first = vols.find((v) =>
            v.status === "ready" && v.format === "epub"
          );
          if (first) {
            vol = deps.libraryDb.getWenkuVolume(bookKey, first.volumeKey) as
              | VolumeWithRel
              | null;
          }
        }
      }
      if (
        !vol || vol.status !== "ready" || vol.format !== "epub"
      ) {
        throw new RouterHttpError(
          "EPUB_NOT_FOUND",
          404,
          `未找到可用的 EPUB 卷：${bookKey}`,
        );
      }
      if (typeof vol.relPath === "string" && vol.relPath.length > 0) {
        epubPath = join(dataRoot, vol.relPath);
      } else {
        epubPath = wenkuVolumeFilePath(
          dataRoot,
          parsed.wenkuId,
          vol.volumeKey,
          "epub",
        );
      }
    } else {
      throw new RouterHttpError(
        "EPUB_NOT_FOUND",
        404,
        "该书没有 EPUB 文件",
      );
    }

    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(epubPath);
    } catch (err) {
      if (
        err instanceof Deno.errors.NotFound ||
        err instanceof Deno.errors.NotADirectory
      ) {
        throw new RouterHttpError(
          "EPUB_NOT_FOUND",
          404,
          `EPUB 文件不存在：${bookKey}`,
        );
      }
      throw err;
    }
    if (!stat.isFile) {
      throw new RouterHttpError(
        "EPUB_NOT_FOUND",
        404,
        `EPUB 文件不存在：${bookKey}`,
      );
    }

    const totalSize = stat.size;
    const mtimeMs = Math.trunc(stat.mtime?.getTime() ?? 0);
    const etag = `${totalSize}-${mtimeMs}`;
    const revParam = ctx.url.searchParams.get("rev");
    const cacheControl = revParam && revParam.length > 0
      ? "public, max-age=31536000, immutable"
      : "private, max-age=60";
    const rangeHeader = ctx.req.headers.get("range");

    const baseHeaders = new Headers();
    baseHeaders.set("Accept-Ranges", "bytes");
    baseHeaders.set("Content-Type", "application/epub+zip");
    baseHeaders.set("ETag", `"${etag}"`);
    baseHeaders.set("Cache-Control", cacheControl);
    applyApiSecurityHeaders(baseHeaders);

    if (
      !rangeHeader &&
      matchesEtag(ctx.req.headers.get("if-none-match"), etag)
    ) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    if (rangeHeader) {
      const parsedRange = parseRangeHeader(rangeHeader, totalSize);
      if (!parsedRange.ok) {
        return errorResponse(
          "RANGE_NOT_SATISFIABLE",
          "请求的 Range 无法满足",
          416,
          undefined,
          {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${totalSize}`,
          },
        );
      }
      const { start, end } = parsedRange;
      const length = end - start + 1;
      const headers = new Headers(baseHeaders);
      headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
      headers.set("Content-Length", String(length));
      if (ctx.method === "HEAD") {
        return new Response(null, { status: 206, headers });
      }
      const bytes = await readFileRange(epubPath, start, length);
      return new Response(asBodyInit(bytes), { status: 206, headers });
    }

    const headers = new Headers(baseHeaders);
    headers.set("Content-Length", String(totalSize));
    if (ctx.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const bytes = await Deno.readFile(epubPath);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  // -------------------------------------------------------------------------
  // Progress
  // -------------------------------------------------------------------------

  const handleGetProgress = (ctx: RouteContext): Response => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    const progress = deps.libraryDb.getProgress(bookKey);
    return jsonResponse(progress ?? null);
  };

  const handlePutProgress = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    if (!deps.libraryDb.getBookRow(bookKey)) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const incoming = await readJsonObject<Partial<ReadingProgress>>(ctx.req);
    const existing = deps.libraryDb.getProgress(bookKey);
    const now = new Date().toISOString();

    const fractionRaw = incoming.fraction !== undefined
      ? Number(incoming.fraction)
      : (existing?.fraction ?? 0);
    const fraction = clampFraction(
      Number.isFinite(fractionRaw) ? fractionRaw : 0,
    );
    const volumeKey = incoming.volumeKey !== undefined
      ? (incoming.volumeKey === null ? null : String(incoming.volumeKey))
      : (existing?.volumeKey ?? null);
    const volumeMergeRev = incoming.volumeMergeRev !== undefined
      ? (typeof incoming.volumeMergeRev === "number" &&
          Number.isFinite(incoming.volumeMergeRev)
        ? Math.trunc(incoming.volumeMergeRev)
        : null)
      : (existing?.volumeMergeRev ?? null);
    const sectionIndex = incoming.sectionIndex !== undefined &&
        Number.isFinite(Number(incoming.sectionIndex))
      ? Math.max(0, Math.trunc(Number(incoming.sectionIndex)))
      : (existing?.sectionIndex ?? 0);
    const chapterId = incoming.chapterId !== undefined
      ? (incoming.chapterId === null ? null : String(incoming.chapterId))
      : (existing?.chapterId ?? null);
    const pairIndex = incoming.pairIndex !== undefined
      ? (typeof incoming.pairIndex === "number" &&
          Number.isFinite(incoming.pairIndex)
        ? Math.trunc(incoming.pairIndex)
        : null)
      : (existing?.pairIndex ?? null);
    const cfi = incoming.cfi !== undefined
      ? (incoming.cfi === null ? null : String(incoming.cfi))
      : (existing?.cfi ?? null);
    const displayLabel = incoming.displayLabel !== undefined
      ? String(incoming.displayLabel)
      : (existing?.displayLabel ?? "");
    const lastReadAt = typeof incoming.lastReadAt === "string" &&
        incoming.lastReadAt.length > 0
      ? incoming.lastReadAt
      : now;

    const progress: ReadingProgress = {
      schemaVersion: 1,
      bookKey,
      source: "local",
      volumeKey,
      volumeMergeRev,
      sectionIndex,
      chapterId,
      pairIndex,
      cfi,
      fraction,
      displayLabel,
      lastReadAt,
      updatedAt: now,
    };
    if (incoming.noveliaHydratedAt !== undefined) {
      progress.noveliaHydratedAt = incoming.noveliaHydratedAt;
    } else if (existing?.noveliaHydratedAt !== undefined) {
      progress.noveliaHydratedAt = existing.noveliaHydratedAt;
    }
    if (incoming.noveliaLastReadChapterId !== undefined) {
      progress.noveliaLastReadChapterId = incoming.noveliaLastReadChapterId;
    } else if (existing?.noveliaLastReadChapterId !== undefined) {
      progress.noveliaLastReadChapterId = existing.noveliaLastReadChapterId;
    }

    await deps.store.writeProgress(progress);
    deps.libraryDb.upsertProgress(progress);
    await trackExistingFile(
      progressPath(dataRoot, bookKey),
      "progress",
      bookKey,
    );
    return jsonResponse(progress);
  };

  // -------------------------------------------------------------------------
  // In-book search
  // -------------------------------------------------------------------------

  const handleSearchWarmup = async (
    ctx: RouteContext,
  ): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    if (!deps.libraryDb.getBookRow(bookKey)) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    await deps.rebuilder.ensureBookPackIndexed(bookKey);
    return jsonResponse({ bookKey, indexed: true });
  };

  const handleSearch = async (ctx: RouteContext): Promise<Response> => {
    const bookKey = decodePathParam(ctx.params, "bookKey");
    if (!deps.libraryDb.getBookRow(bookKey)) {
      throw new RouterHttpError(
        "BOOK_NOT_FOUND",
        404,
        `书籍不存在：${bookKey}`,
      );
    }
    const { url } = ctx;
    const query = url.searchParams.get("q") ?? "";
    const langRaw = url.searchParams.get("lang");
    const lang: "all" | LangKey | "plain" =
      langRaw === "sakura" || langRaw === "gpt" || langRaw === "jp" ||
        langRaw === "plain" || langRaw === "all"
        ? langRaw
        : "all";
    const volumeKeyRaw = url.searchParams.get("volumeKey");
    const volumeKey = volumeKeyRaw && volumeKeyRaw.length > 0
      ? volumeKeyRaw
      : undefined;
    const limitRaw = url.searchParams.get("limit");
    let limit = 150;
    if (limitRaw !== null && limitRaw.trim() !== "") {
      const parsed = Number(limitRaw);
      if (Number.isFinite(parsed)) {
        limit = Math.min(500, Math.max(1, Math.trunc(parsed)));
      }
    }
    await deps.rebuilder.ensureBookPackIndexed(bookKey);
    const result: InBookSearchResponse = deps.searchDb.searchBook({
      bookKey,
      query,
      lang,
      volumeKey,
      limit,
    });
    return jsonResponse(result);
  };

  // -------------------------------------------------------------------------
  // Folders (local tags)
  // -------------------------------------------------------------------------

  const syncFoldersToDb = async (): Promise<void> => {
    const state = await deps.store.readFolders();
    deps.libraryDb.syncFolders(state.folders);
    await trackExistingFile(foldersPath(dataRoot), "folders", null);
  };

  const handleListFolders = (ctx: RouteContext): Response => {
    void ctx;
    const folders = deps.libraryDb.listBooks({}).folders;
    return jsonResponse({ folders });
  };

  const handleCreateFolder = async (ctx: RouteContext): Promise<Response> => {
    const body = await readJsonObject<{ title?: unknown }>(ctx.req);
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      throw new RouterHttpError(
        "INVALID_FOLDER_TITLE",
        400,
        "文件夹标题不能为空",
      );
    }
    const folder: FolderDefinition = await deps.store.createFolder(body.title);
    await syncFoldersToDb();
    return jsonResponse(folder, 201);
  };

  const handleRenameFolder = async (ctx: RouteContext): Promise<Response> => {
    const folderId = decodePathParam(ctx.params, "folderId");
    const body = await readJsonObject<{ title?: unknown }>(ctx.req);
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      throw new RouterHttpError(
        "INVALID_FOLDER_TITLE",
        400,
        "文件夹标题不能为空",
      );
    }
    const folder = await deps.store.renameFolder(folderId, body.title);
    if (!folder) {
      throw new RouterHttpError(
        "FOLDER_NOT_FOUND",
        404,
        `文件夹不存在：${folderId}`,
      );
    }
    await syncFoldersToDb();
    return jsonResponse(folder);
  };

  const handleDeleteFolder = async (ctx: RouteContext): Promise<Response> => {
    const folderId = decodePathParam(ctx.params, "folderId");
    const deleted = await deps.store.deleteFolder(folderId);
    if (!deleted) {
      throw new RouterHttpError(
        "FOLDER_NOT_FOUND",
        404,
        `文件夹不存在：${folderId}`,
      );
    }
    await syncFoldersToDb();
    return jsonResponse({ deleted: true, folderId });
  };

  // -------------------------------------------------------------------------
  // Local import
  // -------------------------------------------------------------------------

  const handleImportPreview = async (ctx: RouteContext): Promise<Response> => {
    const contentType = (ctx.req.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("multipart/form-data")) {
      const form = await parseFormData(ctx.req);
      const file = form.get("file");
      if (!isUploadedFile(file)) {
        throw new RouterHttpError("MISSING_FILE", 400, "缺少上传文件");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encodingOverride = formString(form, "encodingOverride");
      const splitPresetRaw = formString(form, "splitPreset");
      const customRegex = formString(form, "customRegex");
      const preview = await deps.importer.previewUpload({
        filename: file.name,
        bytes,
        encodingOverride,
        splitPreset: splitPresetRaw
          ? (splitPresetRaw as TxtSplitPreset)
          : undefined,
        customRegex,
      });
      return jsonResponse(preview);
    }

    if (
      contentType.includes("application/json") || contentType.length === 0
    ) {
      const body = await readJsonObject<{
        importToken?: unknown;
        encodingOverride?: unknown;
        splitPreset?: unknown;
        customRegex?: unknown;
      }>(ctx.req);
      const importToken = typeof body.importToken === "string"
        ? body.importToken
        : "";
      const preview = await deps.importer.repreviewStaging({
        importToken,
        encodingOverride: typeof body.encodingOverride === "string"
          ? body.encodingOverride
          : null,
        splitPreset: typeof body.splitPreset === "string" &&
            body.splitPreset.length > 0
          ? (body.splitPreset as TxtSplitPreset)
          : undefined,
        customRegex: typeof body.customRegex === "string"
          ? body.customRegex
          : null,
      });
      return jsonResponse(preview);
    }

    throw new RouterHttpError(
      "UNSUPPORTED_CONTENT_TYPE",
      400,
      "不支持的 Content-Type",
    );
  };

  const handleImportCommit = async (ctx: RouteContext): Promise<Response> => {
    const body = await readJsonObject<ImportCommitRequest>(ctx.req);
    const summary: BookSummaryDto = await deps.importer.commitImport(body);
    return jsonResponse(summary, 201);
  };

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  const handleAuthStatus = async (): Promise<Response> => {
    const status = await deps.auth.getStatus();
    return jsonResponse(status);
  };

  const handleAuthReload = async (): Promise<Response> => {
    const status = await deps.auth.testAndReload();
    deps.events.publish({
      type: "auth.status_changed",
      ts: new Date().toISOString(),
      auth: status,
    });
    return jsonResponse(status);
  };

  // -------------------------------------------------------------------------
  // Sync
  // -------------------------------------------------------------------------

  const handleSyncStatus = (): Response => {
    const snapshot: SyncStateSnapshotDto = deps.syncEngine.getSnapshot();
    return jsonResponse(snapshot);
  };

  const handleGetRemoteFolders = async (): Promise<Response> => {
    if (!deps.client?.listFavored) {
      throw new RouterHttpError(
        "SYNC_CLIENT_UNAVAILABLE",
        503,
        "同步客户端不可用",
      );
    }
    let favored: RemoteFavoredList;
    try {
      favored = await deps.client.listFavored();
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
      const message = err instanceof Error && err.message
        ? err.message
        : "获取远程收藏夹失败";
      if (code === "UNCONFIGURED" || code === "LOGIN_FAILED") {
        throw new RouterHttpError(code, 401, message);
      }
      throw new RouterHttpError(
        code || "REMOTE_FOLDERS_FAILED",
        502,
        message,
      );
    }
    const settings = await deps.store.readSettings();
    const disabledWeb = new Set(
      settings.sync.disabledRemoteWebFolders ?? [],
    );
    const disabledWenku = new Set(
      settings.sync.disabledRemoteWenkuFolders ?? [],
    );
    const toDto = (
      folder: { id?: unknown; title?: unknown },
      disabled: Set<string>,
    ): RemoteFavoredFolderDto | null => {
      const id = typeof folder?.id === "string" ? folder.id : "";
      if (!id) return null;
      const title = typeof folder?.title === "string" ? folder.title : "";
      return { id, title, enabled: !disabled.has(id) };
    };
    const web = (Array.isArray(favored?.favoredWeb)
      ? favored.favoredWeb
      : [])
      .map((folder) => toDto(folder, disabledWeb))
      .filter((item): item is RemoteFavoredFolderDto => item !== null);
    const wenku = (Array.isArray(favored?.favoredWenku)
      ? favored.favoredWenku
      : [])
      .map((folder) => toDto(folder, disabledWenku))
      .filter((item): item is RemoteFavoredFolderDto => item !== null);
    const response: RemoteFavoredFoldersResponse = {
      web,
      wenku,
      fetchedAt: new Date().toISOString(),
    };
    return jsonResponse(response);
  };

  const handleSyncTrigger = async (ctx: RouteContext): Promise<Response> => {
    const body = await readJsonObject<SyncTriggerRequest>(ctx.req);
    const result = deps.syncEngine.trigger(body, "manual");
    return jsonResponse(result, 202);
  };

  const handleSyncPause = async (ctx: RouteContext): Promise<Response> => {
    const lane = await readOptionalSyncLane(ctx);
    return jsonResponse({ ok: deps.syncEngine.pause(lane) });
  };

  const handleSyncResume = async (ctx: RouteContext): Promise<Response> => {
    const lane = await readOptionalSyncLane(ctx);
    return jsonResponse({ ok: deps.syncEngine.resume(lane) });
  };

  const handleSyncCancel = async (ctx: RouteContext): Promise<Response> => {
    const lane = await readOptionalSyncLane(ctx);
    return jsonResponse({ ok: deps.syncEngine.cancel(lane) });
  };

  const handleSyncRetry = async (ctx: RouteContext): Promise<Response> => {
    const body = await readOptionalSyncRetryRequest(ctx);
    const result = deps.syncEngine.retryManual(body);
    return jsonResponse(result, 202);
  };

  const handleSyncRetryDismiss = async (
    ctx: RouteContext,
  ): Promise<Response> => {
    const body = await readOptionalSyncRetryRequest(ctx);
    const result = await deps.syncEngine.dismissManualRetry(body);
    return jsonResponse(result);
  };

  // -------------------------------------------------------------------------
  // SSE
  // -------------------------------------------------------------------------

  const handleEvents = async (ctx: RouteContext): Promise<Response> => {
    const snapshot: SystemSnapshotEvent = {
      type: "system.snapshot",
      ts: new Date().toISOString(),
      auth: await deps.auth.getStatus(),
      sync: deps.syncEngine.getSnapshot(),
      rebuild: deps.rebuilder.getState(),
    };
    return deps.events.createResponse(snapshot);
  };

  // -------------------------------------------------------------------------
  // Prefs & settings
  // -------------------------------------------------------------------------

  const handleGetPrefs = async (): Promise<Response> => {
    const settings = await deps.store.readSettings();
    const response: PrefsGetResponse = {
      readerPrefs: settings.readerPrefs,
      readerPrefsUpdatedAt: settings.readerPrefsUpdatedAt,
    };
    return jsonResponse(response);
  };

  const handlePutPrefs = async (ctx: RouteContext): Promise<Response> => {
    const body = await readJsonObject<PrefsPutRequest>(ctx.req);
    const updatedAt = typeof body.readerPrefsUpdatedAt === "number" &&
        Number.isFinite(body.readerPrefsUpdatedAt)
      ? body.readerPrefsUpdatedAt
      : 0;
    const readerPrefs = (body.readerPrefs ?? {}) as ReaderPreferences;
    const result = await deps.store.patchReaderPrefs(readerPrefs, updatedAt);
    const response: PrefsGetResponse = {
      readerPrefs: result.readerPrefs,
      readerPrefsUpdatedAt: result.readerPrefsUpdatedAt,
    };
    return jsonResponse(response);
  };

  const handleGetSettings = async (): Promise<Response> => {
    const settings: AppSettingsDiskState = await deps.store.readSettings();
    return jsonResponse(settings);
  };

  const handlePutSettings = async (ctx: RouteContext): Promise<Response> => {
    const body = await readJsonObject<SettingsUpdateRequest>(ctx.req);
    const updated = await deps.store.patchAppSettings(body);
    if (body.sync !== undefined && body.sync !== null) {
      deps.client?.updateRateLimits(updated.sync);
      await deps.scheduler.reconfigure(updated.sync);
    }
    const response: SettingsResponse = updated;
    return jsonResponse(response);
  };

  // -------------------------------------------------------------------------
  // Fonts
  // -------------------------------------------------------------------------

  const handleListFonts = async (): Promise<Response> => {
    const result: FontsListResponse = await deps.store.scanFonts();
    return jsonResponse(result);
  };

  const handleUploadFont = async (ctx: RouteContext): Promise<Response> => {
    const form = await parseFormData(ctx.req);
    const file = form.get("file");
    if (!isUploadedFile(file)) {
      throw new RouterHttpError("MISSING_FILE", 400, "缺少字体文件");
    }
    if (file.size > MAX_FONT_BYTES) {
      throw new RouterHttpError(
        "FONT_TOO_LARGE",
        413,
        "字体文件超过 50MB 上限",
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength > MAX_FONT_BYTES) {
      throw new RouterHttpError(
        "FONT_TOO_LARGE",
        413,
        "字体文件超过 50MB 上限",
      );
    }
    let info: FontInfo;
    try {
      info = await deps.store.saveFont(file.name, bytes);
    } catch (err) {
      throw new RouterHttpError(
        "INVALID_FONT",
        400,
        err instanceof Error ? err.message : "无效的字体文件",
      );
    }
    return jsonResponse(info, 201);
  };

  const handleDeleteFont = async (ctx: RouteContext): Promise<Response> => {
    const fontId = decodePathParam(ctx.params, "fontId");
    const deleted = await deps.store.deleteFont(fontId);
    if (!deleted) {
      throw new RouterHttpError(
        "FONT_NOT_FOUND",
        404,
        `字体不存在：${fontId}`,
      );
    }
    return jsonResponse({ deleted: true, fontId });
  };

  const handleGetFont = async (ctx: RouteContext): Promise<Response> => {
    const fontId = decodePathParam(ctx.params, "fontId");
    const resolved = await deps.store.resolveFontPath(fontId);
    if (!resolved) {
      throw new RouterHttpError(
        "FONT_NOT_FOUND",
        404,
        `字体不存在：${fontId}`,
      );
    }
    const { path, info } = resolved;
    const etag = `"${info.etag}"`;
    const baseHeaders = new Headers();
    baseHeaders.set("Access-Control-Allow-Origin", "*");
    baseHeaders.set(
      "Cache-Control",
      "public, max-age=31536000, immutable",
    );
    baseHeaders.set("ETag", etag);
    baseHeaders.set("Content-Type", fontMimeType(info.format));
    applyApiSecurityHeaders(baseHeaders);

    if (matchesEtag(ctx.req.headers.get("if-none-match"), info.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    const headers = new Headers(baseHeaders);
    headers.set("Content-Length", String(info.sizeBytes));
    if (ctx.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const bytes = await Deno.readFile(path);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  // -------------------------------------------------------------------------
  // System & admin
  // -------------------------------------------------------------------------

  const handleSystemInfo = async (): Promise<Response> => {
    const manifest = await deps.store.ensureInitialized();
    const cacheSizes = {
      libraryDbBytes: await sumDbFilesBytes(deps.libraryDb.dbPath),
      searchDbBytes: await sumDbFilesBytes(deps.searchDb.dbPath),
      thumbsBytes: await directoryBytes(cacheThumbsDir(deps.config.cacheDir)),
    };
    const info: SystemInfoDto = {
      configFilePath: deps.config.configFilePath,
      dataRoot: deps.config.dataRoot,
      cacheDir: deps.config.cacheDir,
      storeId: manifest.storeId,
      booksCount: deps.libraryDb.getBooksCount(),
      cacheSizes,
      rebuild: deps.rebuilder.getState(),
    };
    return jsonResponse(info);
  };

  const handleAdminReconcile = async (): Promise<Response> => {
    const result = await deps.rebuilder.reconcile();
    return jsonResponse(result);
  };

  const handleAdminRebuild = async (): Promise<Response> => {
    let settled = false;
    void deps.rebuilder.forceFullRebuild().then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const deadline = Date.now() + 500;
    while (
      !settled && deps.rebuilder.getState().state === "ready" &&
      Date.now() < deadline
    ) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
    return jsonResponse(
      { started: true, rebuild: deps.rebuilder.getState() },
      202,
    );
  };

  // -------------------------------------------------------------------------
  // Static SPA serving
  // -------------------------------------------------------------------------

  const serveStatic = async (
    req: Request,
    url: URL,
    method: string,
  ): Promise<Response> => {
    if (method !== "GET" && method !== "HEAD") {
      return errorResponse(
        "METHOD_NOT_ALLOWED",
        "方法不允许",
        405,
        undefined,
        { Allow: "GET, HEAD" },
      );
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return errorResponse("INVALID_PATH", "无效的请求路径", 400);
    }
    if (
      decodedPath.includes("\0") || decodedPath.includes("\\")
    ) {
      return errorResponse("INVALID_PATH", "无效的请求路径", 400);
    }
    const segments = decodedPath.split("/");
    if (segments.some((segment) => segment === "..")) {
      return errorResponse("INVALID_PATH", "无效的请求路径", 400);
    }
    const rel = decodedPath.replace(/^\/+/, "");
    const root = resolve(deps.config.webDistDir);
    const candidate = resolve(root, rel);
    const rootPrefix = root.endsWith("/") ? root : `${root}/`;
    if (candidate !== root && !candidate.startsWith(rootPrefix)) {
      return errorResponse("INVALID_PATH", "无效的请求路径", 400);
    }

    let stat: Deno.FileInfo | null = null;
    if (rel.length > 0) {
      try {
        const fileStat = await Deno.stat(candidate);
        if (fileStat.isFile) stat = fileStat;
      } catch (err) {
        if (
          !(err instanceof Deno.errors.NotFound) &&
          !(err instanceof Deno.errors.NotADirectory)
        ) {
          throw err;
        }
      }
    }
    if (stat) {
      const ext = extname(candidate).toLowerCase();
      const mime = staticMimeType(ext) ?? "application/octet-stream";
      const headers = new Headers();
      headers.set("Content-Type", mime);
      headers.set("Content-Length", String(stat.size));
      const isAsset = decodedPath.startsWith("/assets/");
      if (isAsset) {
        headers.set(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
      } else if (ext === ".html" || ext === ".htm") {
        headers.set("Cache-Control", "no-cache");
      } else {
        headers.set("Cache-Control", "public, max-age=3600");
      }
      if (ext === ".html" || ext === ".htm") {
        applyHtmlSecurityHeaders(headers);
      } else {
        applyApiSecurityHeaders(headers);
      }
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      const bytes = await Deno.readFile(candidate);
      return new Response(asBodyInit(bytes), { status: 200, headers });
    }

    // SPA fallback: serve index.html for client-side routes.
    const indexPath = join(root, "index.html");
    let indexStat: Deno.FileInfo | null = null;
    try {
      const s = await Deno.stat(indexPath);
      if (s.isFile) indexStat = s;
    } catch (err) {
      if (
        !(err instanceof Deno.errors.NotFound) &&
        !(err instanceof Deno.errors.NotADirectory)
      ) {
        throw err;
      }
    }
    if (!indexStat) {
      const headers = new Headers();
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      applyApiSecurityHeaders(headers);
      return new Response(
        "Web 前端尚未构建。请先运行 `deno task build`，或在开发时运行 `deno task dev`。\n",
        { status: 404, headers },
      );
    }
    const headers = new Headers();
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Content-Length", String(indexStat.size));
    headers.set("Cache-Control", "no-cache");
    applyHtmlSecurityHeaders(headers);
    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }
    const bytes = await Deno.readFile(indexPath);
    return new Response(asBodyInit(bytes), { status: 200, headers });
  };

  // -------------------------------------------------------------------------
  // Route table
  // -------------------------------------------------------------------------

  const route = (
    method: HttpMethod,
    pathname: string,
    handler: (ctx: RouteContext) => Promise<Response> | Response,
  ) => ({
    method,
    pattern: new URLPattern({ pathname }),
    handler,
  });

  const routes = [
    route("GET", "/api/books", handleListBooks),
    route("GET", "/api/books/:bookKey", handleGetBook),
    route("PATCH", "/api/books/:bookKey", handlePatchBook),
    route("DELETE", "/api/books/:bookKey", handleDeleteBook),
    route("GET", "/api/books/:bookKey/cover", handleGetCover),
    route("HEAD", "/api/books/:bookKey/cover", handleGetCover),
    route(
      "GET",
      "/api/books/:bookKey/volumes/:volumeKey/cover",
      handleGetCover,
    ),
    route(
      "HEAD",
      "/api/books/:bookKey/volumes/:volumeKey/cover",
      handleGetCover,
    ),
    route("GET", "/api/books/:bookKey/assets/:assetPath*", handleGetBookAsset),
    route("HEAD", "/api/books/:bookKey/assets/:assetPath*", handleGetBookAsset),
    route("GET", "/api/books/:bookKey/manifest", handleGetManifest),
    route("GET", "/api/books/:bookKey/chapter", handleGetChapter),
    route("GET", "/api/books/:bookKey/epub", handleGetEpub),
    route("HEAD", "/api/books/:bookKey/epub", handleGetEpub),
    route("GET", "/api/books/:bookKey/progress", handleGetProgress),
    route("PUT", "/api/books/:bookKey/progress", handlePutProgress),
    route("POST", "/api/books/:bookKey/search/warmup", handleSearchWarmup),
    route("GET", "/api/books/:bookKey/search", handleSearch),
    route("GET", "/api/folders", handleListFolders),
    route("POST", "/api/folders", handleCreateFolder),
    route("PATCH", "/api/folders/:folderId", handleRenameFolder),
    route("DELETE", "/api/folders/:folderId", handleDeleteFolder),
    route("POST", "/api/import/preview", handleImportPreview),
    route("POST", "/api/import/commit", handleImportCommit),
    route("GET", "/api/auth/status", handleAuthStatus),
    route("POST", "/api/auth/reload", handleAuthReload),
    route("GET", "/api/sync/status", handleSyncStatus),
    route("GET", "/api/sync/remote-folders", handleGetRemoteFolders),
    route("POST", "/api/sync/trigger", handleSyncTrigger),
    route("POST", "/api/sync/pause", handleSyncPause),
    route("POST", "/api/sync/resume", handleSyncResume),
    route("POST", "/api/sync/cancel", handleSyncCancel),
    route("POST", "/api/sync/retry", handleSyncRetry),
    route("POST", "/api/sync/retry/dismiss", handleSyncRetryDismiss),
    route("DELETE", "/api/sync/retry", handleSyncRetryDismiss),
    route("GET", "/api/events", handleEvents),
    route("GET", "/api/prefs", handleGetPrefs),
    route("PUT", "/api/prefs", handlePutPrefs),
    route("GET", "/api/settings", handleGetSettings),
    route("PUT", "/api/settings", handlePutSettings),
    route("GET", "/api/fonts", handleListFonts),
    route("POST", "/api/fonts", handleUploadFont),
    route("DELETE", "/api/fonts/:fontId", handleDeleteFont),
    route("GET", "/api/fonts/:fontId", handleGetFont),
    route("HEAD", "/api/fonts/:fontId", handleGetFont),
    route("GET", "/api/system/info", handleSystemInfo),
    route("POST", "/api/admin/reconcile", handleAdminReconcile),
    route("POST", "/api/admin/rebuild", handleAdminRebuild),
  ];

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    try {
      for (const entry of routes) {
        if (entry.method !== method) continue;
        const match = entry.pattern.exec(url.href);
        if (!match) continue;
        const params = match.pathname.groups as Record<
          string,
          string | undefined
        >;
        return await entry.handler({ req, url, method, params });
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        return errorResponse(
          "NOT_FOUND",
          `API 路由不存在：${method} ${url.pathname}`,
          404,
        );
      }
      return await serveStatic(req, url, method);
    } catch (err) {
      if (err instanceof RouterHttpError) {
        return errorResponse(
          err.code,
          err.message,
          err.status,
          err.details,
        );
      }
      if (err instanceof ImportServiceError) {
        return errorResponse(
          err.code,
          err.message,
          err.status,
          err.details,
        );
      }
      const syncErr = syncEngineErrorLike(err);
      if (syncErr) {
        return errorResponse(syncErr.code, syncErr.message, syncErr.status);
      }
      return errorResponse("INTERNAL_ERROR", "服务器内部错误", 500);
    }
  };
}
