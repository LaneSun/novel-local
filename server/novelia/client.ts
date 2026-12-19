// Novelia REST API client (n.novelia.cc/api).
// DTOs mirror auto-novel/auto-novel upstream shapes.

import {
  classify401Response,
  type NoveliaAuthManager,
} from "./auth.ts";
import { TokenBucketLimiter } from "./rate_limiter.ts";
import type { SyncSettings } from "@shared/prefs.ts";

export interface RemoteFavoredList {
  favoredWeb: { id: string; title: string }[];
  favoredWenku: { id: string; title: string }[];
}

export interface RemotePage<T> {
  items: T[];
  pageNumber: number;
}

export interface RemoteWebNovelOutline {
  providerId: string;
  novelId: string;
  titleJp: string;
  titleZh?: string;
  type: string;
  attentions: string[];
  keywords: string[];
  favored?: string;
  lastReadAt?: number;
  total: number;
  jp: number;
  youdao: number;
  gpt: number;
  sakura: number;
  updateAt?: number;
}

export interface RemoteWenkuNovelOutline {
  id: string;
  title: string;
  titleZh: string;
  cover: string;
  favored?: string;
}

export interface RemoteWebNovelDto {
  wenkuId?: string;
  titleJp: string;
  titleZh?: string;
  authors: { name: string; link?: string }[];
  type: string;
  attentions: string[];
  keywords: string[];
  introductionJp: string;
  introductionZh?: string;
  glossary: Record<string, string>;
  toc: {
    titleJp: string;
    titleZh?: string;
    chapterId?: string;
    createAt?: number;
  }[];
  visited: number;
  syncAt: number;
  favored?: string;
  lastReadChapterId?: string;
  jp: number;
  youdao: number;
  gpt: number;
  sakura: number;
}

export interface RemoteWebChapterDto {
  titleJp: string;
  titleZh?: string;
  prevId?: string;
  nextId?: string;
  paragraphs: string[];
  gptParagraphs?: string[];
  sakuraParagraphs?: string[];
}

export interface RemoteWebTranslateTaskDto {
  glossaryUuid?: string;
  toc: {
    chapterId?: string;
    titleJp: string;
    titleZh?: string;
    glossaryUuid?: string | null;
  }[];
}

export interface RemoteWenkuNovelDto {
  title: string;
  titleZh: string;
  cover?: string;
  authors: string[];
  artists: string[];
  keywords: string[];
  publisher?: string;
  imprint?: string;
  latestPublishAt?: number;
  level: string;
  introduction: string;
  webIds: string[];
  volumes: {
    asin: string;
    title: string;
    titleZh?: string;
    cover: string;
    coverHires?: string;
    publisher?: string;
    imprint?: string;
    publishAt?: number;
  }[];
  glossary: Record<string, string>;
  visited: number;
  favored?: string;
  volumeZh: string[];
  volumeJp: {
    volumeId: string;
    total: number;
    youdao: number;
    gpt: number;
    sakura: number;
  }[];
}

export interface RemoteWenkuTranslateTaskDto {
  glossaryUuid?: string;
  toc: {
    chapterId: string;
    glossaryId?: string | null;
    glossaryUuid?: string | null;
  }[];
}

export type NoveliaApiErrorCode =
  | "TOKEN_INVALID"
  | "NSFW_AGE_RESTRICTED"
  | "ACCESS_DENIED"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "UPSTREAM_5XX"
  | "NETWORK"
  | "BAD_RESPONSE";

export class NoveliaApiError extends Error {
  readonly status: number;
  readonly code: NoveliaApiErrorCode;

  constructor(message: string, status: number, code: NoveliaApiErrorCode) {
    super(message);
    this.name = "NoveliaApiError";
    this.status = status;
    this.code = code;
  }
}

export interface NoveliaClientOptions {
  auth: NoveliaAuthManager;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  jsonLimiter?: TokenBucketLimiter;
  wenkuFileLimiter?: TokenBucketLimiter;
  retryDelaysMs?: number[];
}

const DEFAULT_BASE_URL = "https://n.novelia.cc";
const DEFAULT_RETRY_DELAYS_MS = [2000, 5000, 12000, 30000];
export const ALL_NOVELIA_WEB_PROVIDERS =
  "kakuyomu,syosetu,novelup,hameln,pixiv,alphapolis";

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError";
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

function sanitizeWebChapter(raw: unknown): RemoteWebChapterDto {
  if (typeof raw !== "object" || raw === null) {
    throw new NoveliaApiError("Invalid chapter response", 200, "BAD_RESPONSE");
  }
  const src = raw as Record<string, unknown>;
  const out: RemoteWebChapterDto = {
    titleJp: typeof src.titleJp === "string" ? src.titleJp : "",
    paragraphs: Array.isArray(src.paragraphs)
      ? (src.paragraphs as unknown[]).filter((v): v is string => typeof v === "string")
      : [],
  };
  if (typeof src.titleZh === "string") out.titleZh = src.titleZh;
  if (typeof src.prevId === "string") out.prevId = src.prevId;
  if (typeof src.nextId === "string") out.nextId = src.nextId;
  if (Array.isArray(src.gptParagraphs)) {
    out.gptParagraphs = (src.gptParagraphs as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  if (Array.isArray(src.sakuraParagraphs)) {
    out.sakuraParagraphs = (src.sakuraParagraphs as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  // Deliberately never copy youdaoParagraphs / baiduParagraphs.
  return out;
}

interface SendOptions {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
  signal?: AbortSignal;
  limiter: TokenBucketLimiter;
  nullOnStatuses?: readonly number[];
  auth?: boolean;
  maxRedirects?: number;
}

interface JsonRequestOptions {
  signal?: AbortSignal;
  nullOnStatuses?: readonly number[];
  limiter?: TokenBucketLimiter;
}

export class NoveliaClient {
  private readonly auth: NoveliaAuthManager;
  private readonly baseUrl: string;
  private readonly baseUrlWithSlash: string;
  private readonly baseUrlOrigin: string;
  private readonly fetchFn: typeof fetch;
  private jsonLimiter: TokenBucketLimiter;
  private wenkuFileLimiter: TokenBucketLimiter;
  private readonly retryDelaysMs: number[];

  constructor(options: NoveliaClientOptions) {
    this.auth = options.auth;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.baseUrlWithSlash = `${this.baseUrl}/`;
    this.baseUrlOrigin = new URL(this.baseUrlWithSlash).origin;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.jsonLimiter = options.jsonLimiter ??
      new TokenBucketLimiter({
        maxConcurrency: 2,
        rps: 2,
        minJitterMs: 100,
        maxJitterMs: 350,
      });
    this.wenkuFileLimiter = options.wenkuFileLimiter ??
      new TokenBucketLimiter({
        maxConcurrency: 1,
        rps: 1,
        minIntervalMs: 1500,
        minJitterMs: 0,
        maxJitterMs: 750,
      });
    this.retryDelaysMs = options.retryDelaysMs
      ? [...options.retryDelaysMs]
      : [...DEFAULT_RETRY_DELAYS_MS];
  }

  /** Hot-update polite rate limiters when the user edits sync settings. */
  updateRateLimits(
    sync: Pick<SyncSettings, "jsonConcurrency" | "jsonRps" | "wenkuCooldownMs">,
  ): void {
    const concRaw = Number(sync.jsonConcurrency);
    const jsonConcurrency = Number.isFinite(concRaw)
      ? Math.max(1, Math.min(8, Math.trunc(concRaw)))
      : 2;
    const rpsRaw = Number(sync.jsonRps);
    const jsonRps = Number.isFinite(rpsRaw)
      ? Math.max(0.2, Math.min(16, rpsRaw))
      : 2;
    const cooldownRaw = Number(sync.wenkuCooldownMs);
    const wenkuCooldownMs = Number.isFinite(cooldownRaw)
      ? Math.max(500, Math.min(10_000, Math.trunc(cooldownRaw)))
      : 1500;
    const highThroughput = jsonConcurrency >= 4 || jsonRps > 4;
    this.jsonLimiter = new TokenBucketLimiter({
      maxConcurrency: jsonConcurrency,
      rps: jsonRps,
      minJitterMs: highThroughput ? 20 : 100,
      maxJitterMs: highThroughput ? 80 : 350,
    });
    this.wenkuFileLimiter = new TokenBucketLimiter({
      maxConcurrency: 1,
      rps: 1,
      minIntervalMs: wenkuCooldownMs,
      minJitterMs: 0,
      maxJitterMs: 750,
    });
  }

  private buildUrl(path: string): string {
    return new URL(path, this.baseUrlWithSlash).toString();
  }

  private isSameOrigin(url: string): boolean {
    try {
      return new URL(url, this.baseUrlWithSlash).origin === this.baseUrlOrigin;
    } catch {
      return false;
    }
  }

  private async send(url: string, opts: SendOptions): Promise<Response | null> {
    const shouldAuth = opts.auth !== false;
    const maxRedirects = opts.maxRedirects ?? 5;

    let token = "";
    let generation = 0;
    if (shouldAuth) {
      const authToken = await this.auth.getAccessToken();
      token = authToken.token;
      generation = authToken.generation;
    }

    let currentUrl = url;
    let redirectCount = 0;
    let authRetried = false;
    let retryIndex = 0;

    for (;;) {
      const headers = new Headers(opts.headers);
      if (shouldAuth && this.isSameOrigin(currentUrl)) {
        headers.set("Authorization", `Bearer ${token}`);
      }

      let res: Response;
      try {
        res = await opts.limiter.schedule(
          (limiterSignal) =>
            this.fetchFn(currentUrl, {
              method: opts.method ?? "GET",
              headers,
              body: opts.body,
              redirect: "manual",
              signal: limiterSignal ?? opts.signal,
            }),
          opts.signal,
        );
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw new NoveliaApiError("Network request failed", 0, "NETWORK");
      }

      const status = res.status;

      if (
        status === 301 || status === 302 || status === 303 ||
        status === 307 || status === 308
      ) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (location) {
          if (redirectCount >= maxRedirects) {
            throw new NoveliaApiError("Too many redirects", status, "BAD_RESPONSE");
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, currentUrl).toString();
          } catch {
            throw new NoveliaApiError("Invalid redirect location", status, "BAD_RESPONSE");
          }
          currentUrl = nextUrl;
          redirectCount += 1;
          continue;
        }
      }

      if (status === 401) {
        let bodyText = "";
        try {
          bodyText = await res.text();
        } catch {
          bodyText = "";
        }
        const classification = classify401Response(res, bodyText);
        if (
          classification === "NSFW_AGE_RESTRICTED" ||
          classification === "ACCESS_DENIED"
        ) {
          throw new NoveliaApiError(
            classification === "NSFW_AGE_RESTRICTED"
              ? "NSFW age restriction"
              : "Access denied",
            status,
            classification,
          );
        }
        if (!shouldAuth || authRetried) {
          throw new NoveliaApiError("Token invalid", status, "TOKEN_INVALID");
        }
        authRetried = true;
        const refreshed = await this.auth.getAccessToken({
          forceRefresh: true,
          failedGeneration: generation,
        });
        token = refreshed.token;
        generation = refreshed.generation;
        continue;
      }

      if (
        status === 429 || status === 503 ||
        status === 500 || status === 502 || status === 504
      ) {
        if (status === 429 || status === 503) {
          opts.limiter.penalizeBackoff(60_000);
        }
        const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => {});
        if (retryIndex < this.retryDelaysMs.length) {
          const fallbackDelay = this.retryDelaysMs[
            Math.min(retryIndex, this.retryDelaysMs.length - 1)
          ] ?? 0;
          const delayMs = retryAfter ?? fallbackDelay;
          retryIndex += 1;
          await sleepAbortable(delayMs, opts.signal);
          continue;
        }
        if (status === 429) {
          throw new NoveliaApiError("Rate limited", status, "RATE_LIMITED");
        }
        throw new NoveliaApiError(
          `Upstream error ${status}`,
          status,
          "UPSTREAM_5XX",
        );
      }

      if (opts.nullOnStatuses?.includes(status)) {
        await res.body?.cancel().catch(() => {});
        return null;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (status === 403) {
          throw new NoveliaApiError("Access denied", status, "ACCESS_DENIED");
        }
        if (status === 404) {
          throw new NoveliaApiError("Not found", status, "NOT_FOUND");
        }
        throw new NoveliaApiError(
          `Unexpected response status ${status}`,
          status,
          "BAD_RESPONSE",
        );
      }

      return res;
    }
  }

  private async requestJson<T>(
    path: string,
    opts: JsonRequestOptions = {},
  ): Promise<T | null> {
    const res = await this.send(this.buildUrl(path), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: opts.signal,
      limiter: opts.limiter ?? this.jsonLimiter,
      nullOnStatuses: opts.nullOnStatuses,
    });
    if (res === null) return null;

    let text: string;
    try {
      text = await res.text();
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new NoveliaApiError(
        "Failed to read response body",
        res.status,
        "BAD_RESPONSE",
      );
    }
    if (!text.trim()) {
      throw new NoveliaApiError("Empty response body", res.status, "BAD_RESPONSE");
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new NoveliaApiError("Invalid JSON response", res.status, "BAD_RESPONSE");
    }
  }

  private async readBytes(res: Response): Promise<Uint8Array> {
    try {
      const buffer = await res.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new NoveliaApiError(
        "Failed to read response body",
        res.status,
        "BAD_RESPONSE",
      );
    }
  }

  async listFavored(signal?: AbortSignal): Promise<RemoteFavoredList> {
    const data = await this.requestJson<RemoteFavoredList>("/api/user/favored", {
      signal,
    });
    if (data === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    return data;
  }

  async listAllFavoredWeb(
    favoredId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWebNovelOutline[]> {
    const results: RemoteWebNovelOutline[] = [];
    let page = 0;
    const maxPages = 10_000;
    while (page < maxPages) {
      const path = `/api/user/favored-web/${encodeURIComponent(favoredId)}` +
        `?page=${page}&pageSize=100&query=&provider=${ALL_NOVELIA_WEB_PROVIDERS}&type=0&level=0&translate=0&sort=update`;
      const data = await this.requestJson<RemotePage<RemoteWebNovelOutline>>(path, {
        signal,
      });
      if (!data) break;
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) break;
      results.push(...items);
      const totalPages = typeof data.pageNumber === "number" ? data.pageNumber : page + 1;
      if (page >= totalPages - 1) break;
      page += 1;
    }
    return results;
  }

  async listAllFavoredWenku(
    favoredId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWenkuNovelOutline[]> {
    const results: RemoteWenkuNovelOutline[] = [];
    let page = 0;
    const maxPages = 10_000;
    while (page < maxPages) {
      const path = `/api/user/favored-wenku/${encodeURIComponent(favoredId)}` +
        `?page=${page}&pageSize=100&sort=update`;
      const data = await this.requestJson<RemotePage<RemoteWenkuNovelOutline>>(path, {
        signal,
      });
      if (!data) break;
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) break;
      results.push(...items);
      const totalPages = typeof data.pageNumber === "number" ? data.pageNumber : page + 1;
      if (page >= totalPages - 1) break;
      page += 1;
    }
    return results;
  }

  async getWebNovel(
    providerId: string,
    novelId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWebNovelDto> {
    const path = `/api/novel/${encodeURIComponent(providerId)}/${encodeURIComponent(novelId)}`;
    const data = await this.requestJson<RemoteWebNovelDto>(path, { signal });
    if (data === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    return data;
  }

  async getWebChapter(
    providerId: string,
    novelId: string,
    chapterId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWebChapterDto> {
    const path = `/api/novel/${encodeURIComponent(providerId)}/${encodeURIComponent(novelId)}` +
      `/chapter/${encodeURIComponent(chapterId)}`;
    const data = await this.requestJson<unknown>(path, { signal });
    if (data === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    return sanitizeWebChapter(data);
  }

  async getWebTranslateOutline(
    providerId: string,
    novelId: string,
    translator: "gpt" | "sakura",
    signal?: AbortSignal,
  ): Promise<RemoteWebTranslateTaskDto | null> {
    const path = `/api/novel/${encodeURIComponent(providerId)}/${encodeURIComponent(novelId)}` +
      `/translate-v2/${translator}`;
    return await this.requestJson<RemoteWebTranslateTaskDto>(path, {
      signal,
      nullOnStatuses: [403, 404],
    });
  }

  async getWenkuNovel(
    novelId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWenkuNovelDto> {
    const path = `/api/wenku/${encodeURIComponent(novelId)}`;
    const data = await this.requestJson<RemoteWenkuNovelDto>(path, { signal });
    if (data === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    return data;
  }

  async getWenkuTranslateOutline(
    novelId: string,
    volumeId: string,
    translator: "gpt" | "sakura",
    signal?: AbortSignal,
  ): Promise<RemoteWenkuTranslateTaskDto | null> {
    const path = `/api/wenku/${encodeURIComponent(novelId)}` +
      `/translate-v2/${translator}/${encodeURIComponent(volumeId)}`;
    return await this.requestJson<RemoteWenkuTranslateTaskDto>(path, {
      signal,
      nullOnStatuses: [403, 404],
    });
  }

  async downloadWenkuVolumeStream(
    novelId: string,
    volumeId: string,
    translator: "gpt" | "sakura",
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const filename = `jp-zh.Y${translator[0]}.${volumeId}`;
    const path = `/api/wenku/${encodeURIComponent(novelId)}` +
      `/file/${encodeURIComponent(volumeId)}` +
      `?mode=jp-zh&translationsMode=priority&translations=${translator}` +
      `&filename=${encodeURIComponent(filename)}`;
    const res = await this.send(this.buildUrl(path), {
      method: "GET",
      headers: { Accept: "*/*" },
      signal,
      limiter: this.wenkuFileLimiter,
    });
    if (res === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    return await this.readBytes(res);
  }

  async downloadCover(
    url: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    const resolved = new URL(url, this.baseUrlWithSlash).toString();
    const sameOrigin = this.isSameOrigin(resolved);
    const res = await this.send(resolved, {
      method: "GET",
      headers: { Accept: "image/*,*/*;q=0.8" },
      signal,
      limiter: this.jsonLimiter,
      auth: sameOrigin,
    });
    if (res === null) {
      throw new NoveliaApiError("Empty response", 200, "BAD_RESPONSE");
    }
    const contentType = res.headers.get("content-type") ?? "application/octet-stream";
    const bytes = await this.readBytes(res);
    return { bytes, contentType };
  }
}
