// foliate-js Book adapter backed by on-demand chapter JSONL records.
// Two-layer memory lifecycle:
//   Layer 1: 20-chapter parsed JSON LRU cache + in-flight promise dedup +
//            idle prefetch around the active section (never mints blob URLs).
//   Layer 2: active blob: URL per loaded section; section.unload() revokes
//            only its own URL, destroy() revokes all and aborts fetches.

import type { ChapterManifestEntry, ReaderManifestDto } from "../../../shared/api.ts";
import type { ChapterJsonlRecord } from "../../../shared/jsonl.ts";
import type { ReadingProgress } from "../../../shared/models.ts";
import { buildChapterHtml } from "./sync_pair_dom.ts";

export interface ChapterBookTocItem {
  label: string;
  href: string;
  subitems?: ChapterBookTocItem[];
  sectionIndex?: number;
}

export interface ChapterBookSection {
  id: string;
  size: number;
  linear: "yes";
  load: () => Promise<string>;
  unload: () => void;
  createDocument: () => Promise<Document>;
}

export interface ChapterBookAdapter {
  dir: "ltr";
  metadata: {
    title: string;
    author: string[];
    language: string;
    identifier: string;
  };
  rendition: { layout: "reflowable" };
  toc: ChapterBookTocItem[];
  sections: ChapterBookSection[];
  splitTOCHref: (href: string) => [string, string | null];
  getTOCFragment: (doc: Document, id: string | null | undefined) => Element | null;
  resolveHref: (
    href: string,
  ) => { index: number; anchor: (doc: Document) => Element | Node | number | null } | null;
  isExternal: (href: string) => boolean;
  getCover: () => Promise<Blob | null>;
  prefetchAround: (index: number) => void;
  destroy: () => void;
}

const LRU_LIMIT = 20;
const CHAPTER_PREFIX = "ch:";
const MIN_SECTION_SIZE = 256;

type IdleScheduler = {
  requestIdleCallback?: (
    cb: (deadline: { didTimeout: boolean; timeRemaining: () => number }) => void,
    options?: { timeout?: number },
  ) => number;
  cancelIdleCallback?: (id: number) => void;
};

function scheduleIdle(cb: () => void): { kind: "idle" | "timeout"; id: number } {
  const g = globalThis as unknown as IdleScheduler;
  if (typeof g.requestIdleCallback === "function") {
    return { kind: "idle", id: g.requestIdleCallback(() => cb(), { timeout: 1000 }) };
  }
  const id = setTimeout(cb, 0) as unknown as number;
  return { kind: "timeout", id };
}

function cancelScheduledIdle(handle: { kind: "idle" | "timeout"; id: number } | null): void {
  if (!handle) return;
  const g = globalThis as unknown as IdleScheduler;
  if (handle.kind === "idle" && typeof g.cancelIdleCallback === "function") {
    g.cancelIdleCallback(handle.id);
  } else {
    clearTimeout(handle.id as unknown as ReturnType<typeof setTimeout>);
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: unknown; message?: unknown };
  return e.name === "AbortError" || e.message === "Aborted";
}

function titleOfEntry(entry: ChapterManifestEntry): string {
  const zh = typeof entry.titleZh === "string" ? entry.titleZh.trim() : "";
  const jp = typeof entry.titleJp === "string" ? entry.titleJp.trim() : "";
  return zh || jp || `第 ${entry.sectionIndex + 1} 节`;
}

function volumeGroupKeyOf(entry: ChapterManifestEntry): string {
  const key = typeof entry.volumeKey === "string" &&
      entry.volumeKey.trim().length > 0
    ? entry.volumeKey.trim()
    : "";
  if (key) return key;
  const zh = typeof entry.volumeTitleZh === "string" &&
      entry.volumeTitleZh.trim().length > 0
    ? entry.volumeTitleZh.trim()
    : "";
  if (zh) return zh;
  const title = typeof entry.volumeTitle === "string" &&
      entry.volumeTitle.trim().length > 0
    ? entry.volumeTitle.trim()
    : "";
  return title;
}

function volumeDisplayLabelOf(entry: ChapterManifestEntry): string {
  const zh = typeof entry.volumeTitleZh === "string" &&
      entry.volumeTitleZh.trim().length > 0
    ? entry.volumeTitleZh.trim()
    : "";
  if (zh) return zh;
  const title = typeof entry.volumeTitle === "string" &&
      entry.volumeTitle.trim().length > 0
    ? entry.volumeTitle.trim()
    : "";
  return title;
}

function buildToc(entries: ChapterManifestEntry[]): ChapterBookTocItem[] {
  const leaves: ChapterBookTocItem[] = entries.map((entry) => ({
    label: titleOfEntry(entry),
    href: `${CHAPTER_PREFIX}${entry.chapterId}`,
    sectionIndex: entry.sectionIndex,
  }));

  const hasAnyVolume = entries.some((entry) =>
    volumeGroupKeyOf(entry).length > 0
  );
  if (!hasAnyVolume) return leaves;

  const toc: ChapterBookTocItem[] = [];
  let i = 0;
  while (i < entries.length) {
    const groupKey = volumeGroupKeyOf(entries[i]);
    if (!groupKey) {
      toc.push(leaves[i]);
      i++;
      continue;
    }
    const subitems: ChapterBookTocItem[] = [];
    let label = volumeDisplayLabelOf(entries[i]);
    let j = i;
    while (j < entries.length && volumeGroupKeyOf(entries[j]) === groupKey) {
      if (!label) label = volumeDisplayLabelOf(entries[j]);
      subitems.push(leaves[j]);
      j++;
    }
    toc.push({
      label: label || groupKey,
      href: leaves[i].href,
      subitems,
    });
    i = j;
  }
  return toc;
}

/**
 * Create a foliate-js compatible Book object for chapter-based manifests.
 */
export function createChapterBookAdapter(
  manifest: ReaderManifestDto,
  fetchChapter: (
    sectionIndex: number,
    chapterId: string,
    signal?: AbortSignal,
  ) => Promise<ChapterJsonlRecord>,
  getCoverBlob: () => Promise<Blob | null>,
): ChapterBookAdapter {
  const entries = Array.isArray(manifest.sections) ? manifest.sections : [];
  const bookTitle = manifest.title ?? "";
  const baseMetadata = {
    title: bookTitle,
    author: Array.isArray(manifest.authors) ? [...manifest.authors] : [],
    language: manifest.language || "zh",
    identifier: manifest.bookKey ?? "",
  };

  // Layer 1 state.
  const recordCache = new Map<number, ChapterJsonlRecord>();
  const inFlight = new Map<number, Promise<ChapterJsonlRecord>>();

  // Layer 2 state.
  const activeBlobUrls = new Map<number, string>();

  // Lifecycle / prefetch state.
  let destroyed = false;
  const destroyAbort = new AbortController();
  let prefetchAbort: AbortController | null = null;
  let prefetchTargets: number[] = [];
  let pendingIdle: { kind: "idle" | "timeout"; id: number } | null = null;

  const cacheGet = (index: number): ChapterJsonlRecord | undefined => {
    const record = recordCache.get(index);
    if (record === undefined) return undefined;
    // Refresh LRU recency.
    recordCache.delete(index);
    recordCache.set(index, record);
    return record;
  };

  const cacheSet = (index: number, record: ChapterJsonlRecord): void => {
    recordCache.delete(index);
    recordCache.set(index, record);
    while (recordCache.size > LRU_LIMIT) {
      const oldest = recordCache.keys().next().value;
      if (oldest === undefined) break;
      recordCache.delete(oldest);
    }
  };

  const fetchRecord = (
    sectionIndex: number,
    chapterId: string,
    signal: AbortSignal,
  ): Promise<ChapterJsonlRecord> => {
    if (destroyed) {
      return Promise.reject(new Error("ChapterBookAdapter has been destroyed"));
    }
    const cached = cacheGet(sectionIndex);
    if (cached !== undefined) return Promise.resolve(cached);
    const existing = inFlight.get(sectionIndex);
    if (existing) return existing;

    if (signal.aborted) {
      const aborted = new Error("Prefetch aborted");
      aborted.name = "AbortError";
      return Promise.reject(aborted);
    }

    let request!: Promise<ChapterJsonlRecord>;
    request = Promise.resolve()
      .then(() => fetchChapter(sectionIndex, chapterId, signal))
      .then(
        (record) => {
          if (inFlight.get(sectionIndex) === request) {
            inFlight.delete(sectionIndex);
          }
          if (!destroyed) cacheSet(sectionIndex, record);
          return record;
        },
        (error) => {
          if (inFlight.get(sectionIndex) === request) {
            inFlight.delete(sectionIndex);
          }
          throw error;
        },
      );
    inFlight.set(sectionIndex, request);
    return request;
  };

  const loadRecord = async (
    sectionIndex: number,
    chapterId: string,
  ): Promise<ChapterJsonlRecord> => {
    try {
      return await fetchRecord(sectionIndex, chapterId, destroyAbort.signal);
    } catch (error) {
      // An in-flight idle prefetch may have been aborted by a jump; retry once
      // with the adapter's destroy signal when we are still alive.
      if (destroyed || !isAbortLike(error)) throw error;
      return fetchRecord(sectionIndex, chapterId, destroyAbort.signal);
    }
  };

  const abortPrefetch = (): void => {
    cancelScheduledIdle(pendingIdle);
    pendingIdle = null;
    if (prefetchAbort) {
      prefetchAbort.abort();
      prefetchAbort = null;
    }
    prefetchTargets = [];
  };

  const noteAccess = (index: number): void => {
    // Jumping outside the prefetched neighborhood cancels idle prefetching.
    if (
      prefetchAbort &&
      prefetchTargets.length > 0 &&
      !prefetchTargets.includes(index)
    ) {
      abortPrefetch();
    }
  };

  const sectionIndexById = new Map<string, number>();
  const sections: ChapterBookSection[] = entries.map((entry, arrayIndex) => {
    const sectionIndex = typeof entry.sectionIndex === "number"
      ? entry.sectionIndex
      : arrayIndex;
    const id = `${CHAPTER_PREFIX}${entry.chapterId}`;
    sectionIndexById.set(id, arrayIndex);
    const size = Math.max(
      MIN_SECTION_SIZE,
      typeof entry.size === "number" && Number.isFinite(entry.size)
        ? entry.size
        : MIN_SECTION_SIZE,
    );
    const volumeCoverUrl = entry.volumeCoverUrl ??
      (arrayIndex === 0 ? manifest.volumeCoverUrl ?? null : null);
    const showVolumeCover = !!volumeCoverUrl && (
      arrayIndex === 0 ||
      (entry.volumeKey != null &&
        entry.volumeKey !== entries[arrayIndex - 1]?.volumeKey) ||
      (!entry.volumeKey &&
        entry.volumeCoverUrl !== entries[arrayIndex - 1]?.volumeCoverUrl)
    );

    const unload = (): void => {
      const url = activeBlobUrls.get(sectionIndex);
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore revocation failures
        }
        activeBlobUrls.delete(sectionIndex);
      }
    };

    const loadSectionHtml = async (): Promise<string> => {
      noteAccess(sectionIndex);
      const record = await loadRecord(sectionIndex, entry.chapterId);
      if (destroyed) throw new Error("ChapterBookAdapter has been destroyed");
      const locOrigin = typeof globalThis.location?.origin === "string" &&
          /^https?:\/\//i.test(globalThis.location.origin)
        ? globalThis.location.origin
        : undefined;
      return buildChapterHtml(record, bookTitle, {
        bookKey: manifest.bookKey,
        showVolumeCover,
        volumeCoverUrl,
        assetBaseOrigin: locOrigin,
      });
    };

    return {
      id,
      size,
      linear: "yes",
      load: async (): Promise<string> => {
        const html = await loadSectionHtml();
        if (destroyed) throw new Error("ChapterBookAdapter has been destroyed");
        const blob = new Blob([html], { type: "text/html;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const previous = activeBlobUrls.get(sectionIndex);
        if (previous && previous !== url) {
          try {
            URL.revokeObjectURL(previous);
          } catch {
            // ignore
          }
        }
        activeBlobUrls.set(sectionIndex, url);
        return url;
      },
      unload,
      createDocument: async (): Promise<Document> => {
        const html = await loadSectionHtml();
        const parser = new DOMParser();
        return parser.parseFromString(html, "text/html");
      },
    };
  });

  const toc = buildToc(entries);

  const splitTOCHref = (href: string): [string, string | null] => {
    const raw = typeof href === "string" ? href : "";
    const hashIndex = raw.indexOf("#");
    if (hashIndex < 0) return [raw, null];
    return [raw.slice(0, hashIndex), raw.slice(hashIndex + 1)];
  };

  const getTOCFragment = (
    doc: Document,
    id: string | null | undefined,
  ): Element | null => {
    if (!doc || id === null || id === undefined) return null;
    const key = String(id);
    if (!key) return null;
    const byId = doc.getElementById?.(key);
    if (byId) return byId;
    const named = Array.from(doc.querySelectorAll?.("[name]") ?? []).find(
      (el) => el.getAttribute("name") === key,
    );
    if (named) return named;
    const decoded = safeDecode(key);
    if (decoded !== key) {
      const byDecoded = doc.getElementById?.(decoded);
      if (byDecoded) return byDecoded;
    }
    return null;
  };

  const resolveHref = (
    href: string,
  ): { index: number; anchor: (doc: Document) => Element | Node | number | null } | null => {
    if (typeof href !== "string" || !href) return null;
    let raw = href;
    let fragment: string | null = null;
    const hashIndex = raw.indexOf("#");
    if (hashIndex >= 0) {
      fragment = raw.slice(hashIndex + 1);
      raw = raw.slice(0, hashIndex);
    }

    let index: number | undefined;
    if (raw.startsWith(CHAPTER_PREFIX)) {
      index = sectionIndexById.get(raw);
      if (index === undefined) {
        const chapterId = safeDecode(raw.slice(CHAPTER_PREFIX.length));
        index = entries.findIndex((entry) => entry.chapterId === chapterId);
        if (index < 0) index = undefined;
      }
    } else if (raw.length > 0) {
      const chapterId = safeDecode(raw);
      index = entries.findIndex((entry) => entry.chapterId === chapterId);
      if (index < 0) {
        const numeric = Number(raw);
        if (Number.isInteger(numeric) && numeric >= 0 && numeric < sections.length) {
          index = numeric;
        } else {
          index = undefined;
        }
      }
    } else if (entries.length > 0 && hashIndex === 0) {
      index = 0;
    }

    if (index === undefined) return null;
    const fragmentId = fragment;
    const anchor = fragmentId
      ? (doc: Document) => getTOCFragment(doc, fragmentId) ?? doc.body ?? doc.documentElement
      : () => 0;
    return { index, anchor };
  };

  const isExternal = (href: string): boolean => {
    if (typeof href !== "string") return false;
    const trimmed = href.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("#") || trimmed.startsWith(CHAPTER_PREFIX)) return false;
    if (trimmed.startsWith("blob:")) return false;
    if (trimmed.startsWith("//")) return true;
    return /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  };

  const prefetchAround = (index: number): void => {
    if (destroyed) return;
    abortPrefetch();
    const numeric = Number.isFinite(index) ? Math.trunc(index) : 0;
    const candidates = [numeric + 1, numeric - 1, numeric + 2];
    const targets: number[] = [];
    for (const candidate of candidates) {
      if (
        candidate >= 0 && candidate < entries.length &&
        !targets.includes(candidate)
      ) {
        targets.push(candidate);
      }
    }
    if (targets.length === 0) return;

    const controller = new AbortController();
    prefetchAbort = controller;
    prefetchTargets = targets;

    const run = () => {
      pendingIdle = null;
      for (const target of targets) {
        if (destroyed || controller.signal.aborted) break;
        if (recordCache.has(target)) continue;
        const entry = entries[target];
        if (!entry) continue;
        const sectionIndex = typeof entry.sectionIndex === "number"
          ? entry.sectionIndex
          : target;
        // Start all neighbors in parallel; errors are best-effort.
        void fetchRecord(sectionIndex, entry.chapterId, controller.signal)
          .catch(() => {});
      }
    };

    pendingIdle = scheduleIdle(run);
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    abortPrefetch();
    try {
      destroyAbort.abort();
    } catch {
      // ignore
    }
    for (const url of activeBlobUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    activeBlobUrls.clear();
    inFlight.clear();
    recordCache.clear();
  };

  return {
    dir: "ltr",
    metadata: baseMetadata,
    rendition: { layout: "reflowable" },
    toc,
    sections,
    splitTOCHref,
    getTOCFragment,
    resolveHref,
    isExternal,
    getCover: async () => {
      if (destroyed) return null;
      const cover = await getCoverBlob();
      return cover ?? null;
    },
    prefetchAround,
    destroy,
  };
}

export type ChapterBookProgress = Pick<
  ReadingProgress,
  "sectionIndex" | "chapterId" | "pairIndex" | "cfi" | "fraction"
>;
