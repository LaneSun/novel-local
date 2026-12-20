// Typed REST client for the novel-local backend (/api/*).
// All DTOs come from shared/api.ts and shared/models.ts.

import type {
  ApiErrorEnvelope,
  AuthStatusDto,
  BookDetailDto,
  BookPatchRequest,
  BookSummaryDto,
  FontsListResponse,
  ImportCommitRequest,
  ImportPreviewResponse,
  InBookSearchResponse,
  LibraryListResponse,
  PrefsGetResponse,
  PrefsPutRequest,
  ReaderManifestDto,
  RebuildStateSnapshotDto,
  RemoteFavoredFoldersResponse,
  SettingsResponse,
  SettingsUpdateRequest,
  SyncRetryDismissRequest,
  SyncRetryRequest,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
  SyncTriggerResponse,
  SystemInfoDto,
} from "@shared/api.ts";
import type {
  FolderDefinition,
  FontInfo,
  LangKey,
  ReadingProgress,
  SyncLane,
  TxtSplitPreset,
} from "@shared/models.ts";

export class ApiClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(
    message: string,
    code: string,
    status: number,
    details?: unknown,
  ) {
    super(message);
    this.name = "ApiClientError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

interface RequestOptions {
  method?: string;
  body?: BodyInit | null;
  headers?: Record<string, string>;
  keepalive?: boolean;
  signal?: AbortSignal;
}

function isFormDataBody(body: BodyInit | null | undefined): boolean {
  return typeof FormData !== "undefined" && body instanceof FormData;
}

function errorMessageFromUnknown(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "网络请求失败";
}

async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.headers ?? {}),
  };
  const hasBody = options.body !== undefined && options.body !== null;
  const isStringBody = typeof options.body === "string";
  if (
    hasBody &&
    isStringBody &&
    !isFormDataBody(options.body) &&
    !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")
  ) {
    headers["Content-Type"] = "application/json";
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      keepalive: options.keepalive,
      credentials: "same-origin",
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(errorMessageFromUnknown(err), "NETWORK_ERROR", 0);
  }

  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    let message = `请求失败 (${response.status})`;
    let details: unknown;
    try {
      const text = await response.text();
      if (text) {
        const parsed = JSON.parse(text) as Partial<ApiErrorEnvelope>;
        if (parsed && parsed.error && typeof parsed.error === "object") {
          if (typeof parsed.error.code === "string" && parsed.error.code) {
            code = parsed.error.code;
          }
          if (typeof parsed.error.message === "string" && parsed.error.message) {
            message = parsed.error.message;
          }
          details = parsed.error.details;
        }
      }
    } catch {
      // Non-JSON error body: keep the HTTP fallback message.
    }
    throw new ApiClientError(message, code, response.status, details);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw new ApiClientError(
      errorMessageFromUnknown(err),
      "RESPONSE_READ_ERROR",
      response.status,
    );
  }
  if (!text) return undefined as T;

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiClientError(
      "服务器返回了无效的 JSON",
      "INVALID_JSON",
      response.status,
    );
  }
}

function jsonRequest<T>(
  method: string,
  path: string,
  body: unknown,
  extra?: { keepalive?: boolean; signal?: AbortSignal },
): Promise<T> {
  return request<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    keepalive: extra?.keepalive,
    signal: extra?.signal,
  });
}

function buildQuery(
  entries: Array<[string, string | number | null | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.length === 0) continue;
    params.set(key, text);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

const enc = encodeURIComponent;

export const api = {
  // -------------------------------------------------------------------------
  // Library & Book Detail
  // -------------------------------------------------------------------------
  listBooks(
    params?: {
      q?: string;
      kind?: string;
      folderId?: string;
      translation?: string;
      sort?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<LibraryListResponse> {
    const qs = buildQuery([
      ["q", params?.q?.trim() || undefined],
      ["kind", params?.kind],
      ["folderId", params?.folderId],
      ["translation", params?.translation],
      ["sort", params?.sort],
      ["limit", params?.limit],
      ["offset", params?.offset],
    ]);
    return request<LibraryListResponse>(`/api/books${qs}`);
  },

  getBook(bookKey: string): Promise<BookDetailDto> {
    return request<BookDetailDto>(`/api/books/${enc(bookKey)}`);
  },

  patchBook(
    bookKey: string,
    patch: BookPatchRequest,
  ): Promise<BookSummaryDto> {
    return jsonRequest<BookSummaryDto>(
      "PATCH",
      `/api/books/${enc(bookKey)}`,
      patch,
    );
  },

  deleteBook(bookKey: string): Promise<{ deleted: true; bookKey: string }> {
    return request<{ deleted: true; bookKey: string }>(
      `/api/books/${enc(bookKey)}`,
      { method: "DELETE" },
    );
  },

  coverUrl(
    bookKey: string,
    opts?: { volumeKey?: string | null; etag?: string | null },
  ): string {
    const qs = buildQuery([
      ["volumeKey", opts?.volumeKey],
      ["v", opts?.etag],
    ]);
    return `/api/books/${enc(bookKey)}/cover${qs}`;
  },

  // -------------------------------------------------------------------------
  // Reader Manifest, Progress & Search
  // -------------------------------------------------------------------------
  getReaderManifest(
    bookKey: string,
    volumeKey?: string | null,
  ): Promise<ReaderManifestDto> {
    const qs = buildQuery([["volumeKey", volumeKey]]);
    return request<ReaderManifestDto>(`/api/books/${enc(bookKey)}/manifest${qs}`);
  },

  async getProgress(bookKey: string): Promise<ReadingProgress | null> {
    try {
      const res = await request<ReadingProgress | null>(
        `/api/books/${enc(bookKey)}/progress`,
      );
      return res ?? null;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) return null;
      throw err;
    }
  },

  saveProgress(
    bookKey: string,
    progress: Partial<ReadingProgress>,
    opts?: { keepalive?: boolean },
  ): Promise<ReadingProgress> {
    return jsonRequest<ReadingProgress>(
      "PUT",
      `/api/books/${enc(bookKey)}/progress`,
      progress,
      { keepalive: opts?.keepalive },
    );
  },

  warmupSearch(bookKey: string): Promise<{ bookKey: string; indexed: boolean }> {
    return request<{ bookKey: string; indexed: boolean }>(
      `/api/books/${enc(bookKey)}/search/warmup`,
      { method: "POST" },
    );
  },

  searchBook(
    bookKey: string,
    params: {
      q: string;
      lang?: "all" | LangKey | "plain";
      volumeKey?: string | null;
      limit?: number;
    },
  ): Promise<InBookSearchResponse> {
    const qs = buildQuery([
      ["q", params.q],
      ["lang", params.lang],
      ["volumeKey", params.volumeKey],
      ["limit", params.limit],
    ]);
    return request<InBookSearchResponse>(
      `/api/books/${enc(bookKey)}/search${qs}`,
    );
  },

  // -------------------------------------------------------------------------
  // Local Folders / Tags
  // -------------------------------------------------------------------------
  listFolders(): Promise<{
    folders: (FolderDefinition & { count: number })[];
  }> {
    return request<{ folders: (FolderDefinition & { count: number })[] }>(
      "/api/folders",
    );
  },

  createFolder(title: string): Promise<FolderDefinition> {
    return jsonRequest<FolderDefinition>("POST", "/api/folders", { title });
  },

  renameFolder(folderId: string, title: string): Promise<FolderDefinition> {
    return jsonRequest<FolderDefinition>(
      "PATCH",
      `/api/folders/${enc(folderId)}`,
      { title },
    );
  },

  deleteFolder(folderId: string): Promise<{ deleted: true; folderId: string }> {
    return request<{ deleted: true; folderId: string }>(
      `/api/folders/${enc(folderId)}`,
      { method: "DELETE" },
    );
  },

  // -------------------------------------------------------------------------
  // Local Import (two-step preview / commit)
  // -------------------------------------------------------------------------
  previewImportFile(
    file: File,
    opts?: {
      encodingOverride?: string | null;
      splitPreset?: TxtSplitPreset;
      customRegex?: string | null;
    },
  ): Promise<ImportPreviewResponse> {
    const form = new FormData();
    form.append("file", file, file.name);
    if (opts?.encodingOverride) {
      form.append("encodingOverride", opts.encodingOverride);
    }
    if (opts?.splitPreset) {
      form.append("splitPreset", opts.splitPreset);
    }
    if (opts?.customRegex) {
      form.append("customRegex", opts.customRegex);
    }
    return request<ImportPreviewResponse>("/api/import/preview", {
      method: "POST",
      body: form,
    });
  },

  repreviewImport(body: {
    importToken: string;
    encodingOverride?: string | null;
    splitPreset?: TxtSplitPreset;
    customRegex?: string | null;
  }): Promise<ImportPreviewResponse> {
    return jsonRequest<ImportPreviewResponse>(
      "POST",
      "/api/import/preview",
      body,
    );
  },

  commitImport(req: ImportCommitRequest): Promise<BookSummaryDto> {
    return jsonRequest<BookSummaryDto>("POST", "/api/import/commit", req);
  },

  // -------------------------------------------------------------------------
  // Auth & Sync
  // -------------------------------------------------------------------------
  getAuthStatus(): Promise<AuthStatusDto> {
    return request<AuthStatusDto>("/api/auth/status");
  },

  reloadAuth(): Promise<AuthStatusDto> {
    return request<AuthStatusDto>("/api/auth/reload", { method: "POST" });
  },

  getSyncStatus(): Promise<SyncStateSnapshotDto> {
    return request<SyncStateSnapshotDto>("/api/sync/status");
  },

  getRemoteFolders(): Promise<RemoteFavoredFoldersResponse> {
    return request<RemoteFavoredFoldersResponse>("/api/sync/remote-folders");
  },

  triggerSync(req: SyncTriggerRequest): Promise<SyncTriggerResponse> {
    return jsonRequest<SyncTriggerResponse>("POST", "/api/sync/trigger", req);
  },

  pauseSync(lane?: SyncLane): Promise<{ ok: boolean }> {
    if (lane) {
      return jsonRequest<{ ok: boolean }>("POST", "/api/sync/pause", { lane });
    }
    return request<{ ok: boolean }>("/api/sync/pause", { method: "POST" });
  },

  resumeSync(lane?: SyncLane): Promise<{ ok: boolean }> {
    if (lane) {
      return jsonRequest<{ ok: boolean }>("POST", "/api/sync/resume", { lane });
    }
    return request<{ ok: boolean }>("/api/sync/resume", { method: "POST" });
  },

  cancelSync(lane?: SyncLane): Promise<{ ok: boolean }> {
    if (lane) {
      return jsonRequest<{ ok: boolean }>("POST", "/api/sync/cancel", { lane });
    }
    return request<{ ok: boolean }>("/api/sync/cancel", { method: "POST" });
  },

  retryManualSync(req?: SyncRetryRequest): Promise<SyncTriggerResponse> {
    return jsonRequest<SyncTriggerResponse>(
      "POST",
      "/api/sync/retry",
      req ?? {},
    );
  },

  dismissManualRetry(
    req?: SyncRetryDismissRequest,
  ): Promise<{ removed: number }> {
    return jsonRequest<{ removed: number }>(
      "POST",
      "/api/sync/retry/dismiss",
      req ?? {},
    );
  },

  // -------------------------------------------------------------------------
  // Preferences & Settings
  // -------------------------------------------------------------------------
  getPrefs(): Promise<PrefsGetResponse> {
    return request<PrefsGetResponse>("/api/prefs");
  },

  putPrefs(req: PrefsPutRequest): Promise<PrefsGetResponse> {
    return jsonRequest<PrefsGetResponse>("PUT", "/api/prefs", req);
  },

  getSettings(): Promise<SettingsResponse> {
    return request<SettingsResponse>("/api/settings");
  },

  putSettings(req: SettingsUpdateRequest): Promise<SettingsResponse> {
    return jsonRequest<SettingsResponse>("PUT", "/api/settings", req);
  },

  // -------------------------------------------------------------------------
  // Fonts
  // -------------------------------------------------------------------------
  listFonts(): Promise<FontsListResponse> {
    return request<FontsListResponse>("/api/fonts");
  },

  uploadFont(file: File): Promise<FontInfo> {
    const form = new FormData();
    form.append("file", file, file.name);
    return request<FontInfo>("/api/fonts", { method: "POST", body: form });
  },

  deleteFont(fontId: string): Promise<{ deleted: true; fontId: string }> {
    return request<{ deleted: true; fontId: string }>(
      `/api/fonts/${enc(fontId)}`,
      { method: "DELETE" },
    );
  },

  // -------------------------------------------------------------------------
  // System / Admin
  // -------------------------------------------------------------------------
  getSystemInfo(): Promise<SystemInfoDto> {
    return request<SystemInfoDto>("/api/system/info");
  },

  reconcile(): Promise<{ added: number; updated: number; removed: number }> {
    return request<{ added: number; updated: number; removed: number }>(
      "/api/admin/reconcile",
      { method: "POST" },
    );
  },

  rebuild(): Promise<{ started: true; rebuild: RebuildStateSnapshotDto }> {
    return request<{ started: true; rebuild: RebuildStateSnapshotDto }>(
      "/api/admin/rebuild",
      { method: "POST" },
    );
  },
};
