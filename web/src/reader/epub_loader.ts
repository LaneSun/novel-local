// Hardened EPUB loader for foliate-js:
// - zip.js with HTTP range loading (fallback to full BlobReader fetch)
// - pure-JS SHA-1 for IDPF font deobfuscation over plain LAN HTTP
// - Layer-1 XSS sanitizer on `book.transformTarget` 'data' events.

import { sha1Async } from "./sha1.ts";

// @ts-ignore -- vendored foliate-js has no TypeScript declarations.
import { EPUB } from "../../vendor/foliate-js/epub.js";
// @ts-ignore -- vendored zip.js is a minified ESM bundle without types.
import { BlobReader, BlobWriter, TextWriter, ZipReader, configure } from "../../vendor/foliate-js/vendor/zip.js";

const HTML_MIME_TYPES = new Set([
  "application/xhtml+xml",
  "text/html",
  "image/svg+xml",
]);

function isSanitizableEntry(type: string, name: string): boolean {
  const mime = String(type ?? "").toLowerCase().split(";")[0].trim();
  if (HTML_MIME_TYPES.has(mime)) return true;
  const lowerName = String(name ?? "").toLowerCase().split(/[?#]/)[0];
  if (
    (!mime || mime === "application/octet-stream") &&
    /\.(?:xhtml|html?|svg)$/.test(lowerName)
  ) {
    return true;
  }
  return false;
}

/**
 * Layer-1 XSS sanitizer: strips `<script>` elements (paired, self-closing and
 * unclosed) and inline `on*=` event handler attributes from markup.
 */
export function sanitizeEpubMarkup(markup: string): string {
  if (typeof markup !== "string" || markup.length === 0) return markup;
  let out = markup;
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  out = out.replace(/<script\b[^>]*\/\s*>/gi, "");
  out = out.replace(/<script\b[^>]*>[\s\S]*$/gi, "");
  out = out.replace(
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi,
    "",
  );
  return out;
}

/** Attach the `transformTarget` 'data' listener to a foliate-js book. */
export function attachEpubSanitizer(book: {
  transformTarget?: EventTarget;
}): void {
  const target = book?.transformTarget;
  if (!target || typeof target.addEventListener !== "function") return;
  target.addEventListener("data", (event: Event) => {
    const custom = event as CustomEvent<
      { data?: unknown; type?: unknown; name?: unknown }
    >;
    const detail = custom.detail;
    if (!detail) return;
    const type = typeof detail.type === "string" ? detail.type : "";
    const name = typeof detail.name === "string" ? detail.name : "";
    if (!isSanitizableEntry(type, name)) return;
    const current = detail.data;
    if (typeof current === "string") {
      detail.data = sanitizeEpubMarkup(current);
    } else if (current && typeof (current as Promise<unknown>).then === "function") {
      detail.data = Promise.resolve(current).then((resolved) => {
        return typeof resolved === "string"
          ? sanitizeEpubMarkup(resolved)
          : resolved;
      });
    }
  });
}

interface RangeResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  headers?: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type RangeFetch = (
  input: string,
  init?: RequestInit,
) => Promise<RangeResponseLike>;

export interface HttpRangeReaderOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Minimal zip.js Reader implementation using HTTP Range requests.
 * zip.js only requires `size` and `readUint8Array(offset, length)`.
 */
export class HttpRangeReader {
  readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly signal?: AbortSignal;
  size = 0;
  initialized = false;
  private firstByte: Uint8Array | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(url: string, options?: HttpRangeReaderOptions) {
    this.url = url;
    this.fetchImpl = options?.fetchImpl ?? fetch.bind(globalThis);
    this.signal = options?.signal;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.probe();
    }
    return this.initPromise;
  }

  private async probe(): Promise<void> {
    const response = await this.fetchImpl(this.url, {
      headers: { Range: "bytes=0-0" },
      signal: this.signal,
    });
    if (!response || !response.ok || response.status !== 206) {
      throw new Error(
        `Range requests unsupported (status ${response?.status ?? "unknown"})`,
      );
    }
    const contentRange = response.headers?.get("Content-Range") ??
      response.headers?.get("content-range") ?? "";
    const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(contentRange.trim());
    if (!match) {
      throw new Error(`Invalid Content-Range: ${contentRange}`);
    }
    const total = Number(match[1]);
    if (!Number.isFinite(total) || total <= 0) {
      throw new Error(`Invalid range size: ${contentRange}`);
    }
    this.size = total;
    const bytes = new Uint8Array(await response.arrayBuffer());
    this.firstByte = bytes.length > 0 ? bytes.slice(0, 1) : new Uint8Array(0);
    this.initialized = true;
  }

  async readUint8Array(
    index: number,
    length: number,
    _diskNumberStart = 0,
  ): Promise<Uint8Array> {
    await this.init();
    const start = Math.max(0, Math.trunc(index));
    const requested = Math.max(0, Math.trunc(length));
    if (requested === 0 || start >= this.size) return new Uint8Array(0);
    const end = Math.min(this.size - 1, start + requested - 1);
    if (end < start) return new Uint8Array(0);

    if (start === 0 && this.firstByte && requested <= this.firstByte.length) {
      return this.firstByte.slice(0, requested);
    }

    const response = await this.fetchImpl(this.url, {
      headers: { Range: `bytes=${start}-${end}` },
      signal: this.signal,
    });
    if (!response || !response.ok) {
      throw new Error(
        `Range fetch failed: ${response?.status ?? "unknown"} ${
          response?.statusText ?? ""
        }`.trim(),
      );
    }
    const buffer = await response.arrayBuffer();
    let bytes = new Uint8Array(buffer);
    if (response.status === 200 && bytes.length > end) {
      bytes = bytes.slice(start, end + 1);
    }
    const expected = end - start + 1;
    if (bytes.length > expected) bytes = bytes.slice(0, expected);
    return bytes;
  }

  /**
   * zip.js entry.getData() consumes a fresh `readable` stream per request and
   * annotates it with `{ offset, size, diskNumberStart }` before pulling.
   */
  get readable(): ReadableStream<Uint8Array> {
    const reader = this;
    const chunkSize = 512 * 1024;
    const state = { chunkOffset: 0 };
    let stream!: ReadableStream<Uint8Array>;
    stream = new ReadableStream<Uint8Array>({
      start() {
        state.chunkOffset = 0;
      },
      async pull(controller) {
        const meta = stream as unknown as {
          offset?: number;
          size?: number;
          diskNumberStart?: number;
        };
        const offset = typeof meta.offset === "number" ? meta.offset : 0;
        const size = typeof meta.size === "number" ? meta.size : undefined;
        const diskNumber = typeof meta.diskNumberStart === "number"
          ? meta.diskNumberStart
          : 0;
        if (size !== undefined && state.chunkOffset >= size) {
          controller.close();
          return;
        }
        const remaining = size !== undefined
          ? size - state.chunkOffset
          : chunkSize;
        const length = Math.min(chunkSize, remaining);
        if (length <= 0) {
          controller.close();
          return;
        }
        try {
          const data = await reader.readUint8Array(
            offset + state.chunkOffset,
            length,
            diskNumber,
          );
          if (data.length === 0) {
            controller.close();
            return;
          }
          controller.enqueue(data);
          state.chunkOffset += data.length;
          if (size !== undefined && state.chunkOffset >= size) {
            controller.close();
          }
        } catch (error) {
          controller.error(error);
        }
      },
    });
    return stream;
  }

  async close(): Promise<void> {
    // No persistent connection to close; kept for zip.js Reader compatibility.
  }
}

interface ZipJsEntry {
  filename: string;
  uncompressedSize?: number;
  getData: (writer: unknown) => Promise<unknown>;
}

interface FoliateLoader {
  entries: ZipJsEntry[];
  loadText: (name: string) => Promise<string | null>;
  loadBlob: (name: string, type?: string) => Promise<Blob | null>;
  getSize: (name: string) => number;
}

export interface HardenedEpubOptions {
  signal?: AbortSignal;
}

export interface FoliateEpubBook {
  dir?: string;
  metadata?: Record<string, unknown>;
  rendition?: { layout?: string } & Record<string, unknown>;
  toc?: unknown[];
  sections?: unknown[];
  transformTarget?: EventTarget;
  resolveHref?: (href: string) => unknown;
  resolveCFI?: (cfi: string) => unknown;
  splitTOCHref?: (href: string) => [string, string?];
  getTOCFragment?: (doc: Document, id: string) => Node | null;
  isExternal?: (href: string) => boolean;
  getCover?: () => Promise<Blob | null>;
  destroy?: () => void;
  [key: string]: unknown;
}

async function openZipArchive(
  epubUrl: string,
  options?: HardenedEpubOptions,
): Promise<ZipJsEntry[]> {
  configure({ useWebWorkers: false });

  // First attempt: HTTP range random access (keeps large EPUBs streaming).
  try {
    const rangeReader = new HttpRangeReader(epubUrl, {
      signal: options?.signal,
    });
    await rangeReader.init();
    const zipReader = new ZipReader(rangeReader);
    const entries = await zipReader.getEntries();
    return entries as ZipJsEntry[];
  } catch (rangeError) {
    if (options?.signal?.aborted) throw rangeError;
    // Fallback: download the complete EPUB blob and use BlobReader.
    const response = await fetch(epubUrl, { signal: options?.signal });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch EPUB (${response.status} ${response.statusText})`,
        { cause: rangeError },
      );
    }
    const blob = await response.blob();
    const zipReader = new ZipReader(new BlobReader(blob));
    const entries = await zipReader.getEntries();
    return entries as ZipJsEntry[];
  }
}

function makeLoader(entries: ZipJsEntry[]): FoliateLoader {
  const map = new Map<string, ZipJsEntry>();
  for (const entry of entries) {
    if (entry && typeof entry.filename === "string") {
      map.set(entry.filename, entry);
    }
  }

  const loadText = async (name: string): Promise<string | null> => {
    const entry = map.get(name);
    if (!entry) return null;
    const result = await entry.getData(new TextWriter());
    return typeof result === "string" ? result : null;
  };

  const loadBlob = async (
    name: string,
    type?: string,
  ): Promise<Blob | null> => {
    const entry = map.get(name);
    if (!entry) return null;
    const result = await entry.getData(
      type ? new BlobWriter(type) : new BlobWriter(),
    );
    return result instanceof Blob ? result : (result as Blob | null);
  };

  const getSize = (name: string): number => {
    const entry = map.get(name);
    const size = entry?.uncompressedSize;
    return typeof size === "number" && Number.isFinite(size) && size > 0
      ? size
      : 0;
  };

  return { entries, loadText, loadBlob, getSize };
}

/**
 * Load an EPUB via range-capable zip.js and return an initialized foliate-js
 * EPUB book with the Layer-1 XSS sanitizer attached.
 */
export async function loadHardenedEpub(
  epubUrl: string,
  options?: HardenedEpubOptions,
): Promise<FoliateEpubBook> {
  const entries = await openZipArchive(epubUrl, options);
  const loader = makeLoader(entries);
  if (options?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const book = new EPUB({ ...loader, sha1: sha1Async });
  await book.init();
  if (options?.signal?.aborted) {
    try {
      book.destroy?.();
    } catch {
      // ignore
    }
    throw new DOMException("Aborted", "AbortError");
  }
  attachEpubSanitizer(book);
  return book as unknown as FoliateEpubBook;
}
