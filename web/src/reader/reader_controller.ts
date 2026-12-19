// Imperative controller wrapping foliate-js <foliate-view> for SolidJS mounting
// without reactive thrashing. Four update lanes:
//   1. openBook       — token-guarded book open + initial styles/layout/progress
//   2. applyStylePrefs — rAF-coalesced renderer.setStyles
//   3. applyTranslationPrefs — Semantic Paragraph Anchor Protocol
//   4. applyLayoutPrefs — effective column count + flow switch anchor capture

import type { ReaderManifestDto } from "../../../shared/api.ts";
import type { ChapterJsonlRecord } from "../../../shared/jsonl.ts";
import type { FontInfo, ReadingProgress } from "../../../shared/models.ts";
import { DEFAULT_READER_PREFS, THEME_PALETTES, type ReaderPreferences } from "../../../shared/prefs.ts";
import { createChapterBookAdapter } from "./chapter_book.ts";
import { loadHardenedEpub } from "./epub_loader.ts";
import { buildReaderIframeCss } from "./reader_styles.ts";
import { findFirstVisibleChild, syncPairDOM } from "./sync_pair_dom.ts";

// @ts-ignore -- side-effect registration of <foliate-view> (vendored JS).
import "../../vendor/foliate-js/view.js";
// @ts-ignore -- vendored foliate-js has no TypeScript declarations.
import { Overlayer } from "../../vendor/foliate-js/overlayer.js";

export type TapZone = "left" | "center" | "right";

export interface ReaderRelocateInfo {
  [key: string]: unknown;
  index: number;
  sectionIndex: number;
  chapterId: string | null;
  pairIndex: number | null;
  fraction: number;
  cfi: string | null;
  range?: Range | null;
}

export interface ReaderSectionLoadInfo {
  doc: Document;
  index: number;
  chapterId: string | null;
}

export interface TapZoneDetail {
  source: "touch" | "mouse";
  x: number;
  y: number;
  width: number;
}

export interface ScrolledNearEndInfo {
  index: number;
  fraction: number;
  chapterId: string | null;
}

export interface ReaderEngineCallbacks {
  onRelocate?: (info: ReaderRelocateInfo) => void;
  onSectionLoad?: (info: ReaderSectionLoadInfo) => void;
  onTapZone?: (zone: TapZone, detail: TapZoneDetail) => void;
  onScrolledNearEnd?: (info: ScrolledNearEndInfo) => void;
  onError?: (error: unknown) => void;
}

export interface ReaderEngineControllerOptions {
  container: HTMLElement;
  callbacks: ReaderEngineCallbacks;
}

export interface HighlightSearchHit {
  sectionIndex: number;
  pairIndex: number | null;
  lang: string;
  match: string;
  occurrenceInScope: number;
}

const SEARCH_HIGHLIGHT_KEY = "nl-reader-search-hit";
const IGNORED_TEXT_TAGS = new Set(["RT", "RP", "SCRIPT", "STYLE", "NOSCRIPT"]);

function scheduleFrame(callback: () => void): number {
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(() => callback());
  }
  return setTimeout(callback, 16) as unknown as number;
}

function cancelFrame(id: number): void {
  if (typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(id);
    return;
  }
  clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    scheduleFrame(() => resolve());
  });
}

function currentOrigin(): string {
  try {
    if (typeof location !== "undefined" && location.origin &&
      location.origin !== "null") {
      return location.origin;
    }
  } catch {
    // ignore
  }
  return "";
}

function hasClassToken(el: Element, token: string): boolean {
  const cls = el.getAttribute?.("class") ?? "";
  return cls.split(/\s+/u).includes(token);
}

function parsePairIndex(el: Element | null): number | null {
  if (!el) return null;
  const raw = el.getAttribute?.("data-p");
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function findPairByIndex(doc: Document, pairIndex: number): Element | null {
  const byId = doc.getElementById?.(`nl-p-${pairIndex}`);
  if (byId) return byId;
  const pairs = Array.from(doc.querySelectorAll?.(".nl-pair[data-p]") ?? []);
  for (const pair of pairs) {
    if (parsePairIndex(pair) === pairIndex) return pair;
  }
  return null;
}

function resolvePairAnchor(doc: Document, pairIndex: number): Element | null {
  const pair = findPairByIndex(doc, pairIndex);
  if (!pair) return null;
  return findFirstVisibleChild(pair) ?? pair;
}

function findLineByLang(pair: Element, lang: string): Element | null {
  const direct = Array.from(pair.children ?? []);
  for (const child of direct) {
    if (hasClassToken(child, "nl-line") && child.getAttribute("data-lang") === lang) {
      return child;
    }
  }
  const all = Array.from(pair.querySelectorAll?.(".nl-line") ?? []);
  for (const line of all) {
    if (line.getAttribute("data-lang") === lang) return line;
  }
  return null;
}

function elementFromEventTarget(target: EventTarget | null): Element | null {
  if (!target) return null;
  const anyTarget = target as unknown as {
    nodeType?: number;
    parentElement?: Element | null;
  };
  if (anyTarget.nodeType === 1) return target as unknown as Element;
  if (anyTarget.parentElement) return anyTarget.parentElement;
  return null;
}

function collectTextNodes(root: Node, out: Text[]): void {
  if (root.nodeType === 3) {
    out.push(root as Text);
    return;
  }
  if (root.nodeType === 1) {
    const tag = ((root as Element).tagName ?? "").toUpperCase();
    if (IGNORED_TEXT_TAGS.has(tag)) return;
  }
  for (let child = root.firstChild; child; child = child.nextSibling) {
    collectTextNodes(child, out);
  }
}

function asciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i];
  }
  return out;
}

// Custom walker that ignores <rt>/<rp> furigana annotations (plus scripts/styles).
function findTextRangeOccurrence(
  scope: Element,
  match: string,
  occurrenceInScope: number,
): Range | null {
  if (!scope || typeof match !== "string" || match.length === 0) return null;
  const nodes: Text[] = [];
  collectTextNodes(scope, nodes);
  if (nodes.length === 0) return null;

  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let combined = "";
  for (const node of nodes) {
    const text = node.data ?? node.nodeValue ?? "";
    if (text.length === 0) continue;
    const start = combined.length;
    combined += text;
    segments.push({ node, start, end: combined.length });
  }
  if (segments.length === 0) return null;

  const wanted = Number.isFinite(occurrenceInScope)
    ? Math.max(0, Math.trunc(occurrenceInScope))
    : 0;
  const lowerCombined = asciiLower(combined);
  const lowerMatch = asciiLower(match);
  let foundIndex = -1;
  let from = 0;
  let seen = 0;
  while (from <= lowerCombined.length - lowerMatch.length) {
    const idx = lowerCombined.indexOf(lowerMatch, from);
    if (idx < 0) break;
    if (seen === wanted) {
      foundIndex = idx;
      break;
    }
    seen++;
    from = idx + Math.max(1, lowerMatch.length);
  }
  if (foundIndex < 0) return null;

  const startPos = foundIndex;
  const endPos = foundIndex + match.length;

  let startNode: Text | null = null;
  let startOffset = 0;
  for (const seg of segments) {
    if (startPos >= seg.start && startPos < seg.end) {
      startNode = seg.node;
      startOffset = startPos - seg.start;
      break;
    }
  }
  if (!startNode) {
    const last = segments[segments.length - 1];
    if (last && startPos === combined.length) {
      startNode = last.node;
      startOffset = last.node.data?.length ?? last.node.nodeValue?.length ?? 0;
    }
  }
  if (!startNode) return null;

  let endNode: Text | null = null;
  let endOffset = 0;
  for (const seg of segments) {
    if (endPos > seg.start && endPos <= seg.end) {
      endNode = seg.node;
      endOffset = endPos - seg.start;
      break;
    }
  }
  if (!endNode) return null;

  const doc = scope.ownerDocument ??
    (scope as unknown as { document?: Document }).document;
  if (!doc) return null;
  try {
    const range = doc.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  } catch {
    return null;
  }
}

async function defaultFetchChapter(
  manifest: ReaderManifestDto,
  sectionIndex: number,
  chapterId: string,
  signal?: AbortSignal,
): Promise<ChapterJsonlRecord> {
  const params = new URLSearchParams();
  params.set("sectionIndex", String(sectionIndex));
  params.set("chapterId", chapterId);
  if (manifest.volumeKey) params.set("volumeKey", manifest.volumeKey);
  if (manifest.mergeRev !== null && manifest.mergeRev !== undefined) {
    params.set("mergeRev", String(manifest.mergeRev));
  }
  const encodedKey = encodeURIComponent(manifest.bookKey);
  const response = await fetch(
    `/api/books/${encodedKey}/chapter?${params.toString()}`,
    {
      signal,
      headers: { Accept: "application/json" },
    },
  );
  if (!response.ok) {
    throw new Error(
      `Failed to fetch chapter (${response.status} ${response.statusText})`,
    );
  }
  return await response.json() as ChapterJsonlRecord;
}

async function defaultGetCoverBlob(
  manifest: ReaderManifestDto,
): Promise<Blob | null> {
  if (!manifest.hasCover) return null;
  const params = new URLSearchParams();
  if (manifest.volumeKey) params.set("volumeKey", manifest.volumeKey);
  const qs = params.toString();
  const encodedKey = encodeURIComponent(manifest.bookKey);
  const response = await fetch(
    `/api/books/${encodedKey}/cover${qs ? `?${qs}` : ""}`,
  );
  if (!response.ok) return null;
  return await response.blob();
}

export class ReaderEngineController {
  private readonly container: HTMLElement;
  private callbacks: ReaderEngineCallbacks;
  private view: any = null;
  private book: any = null;
  private manifest: ReaderManifestDto | null = null;
  private prefs: ReaderPreferences | null = null;
  private activeFonts: FontInfo[] = [];

  private openToken = 0;
  private openAbort: AbortController | null = null;
  private destroyed = false;

  private styleRaf: number | null = null;
  private currentCss = "";
  private currentIndex = 0;
  private lastRelocateInfo: ReaderRelocateInfo | null = null;
  private viewListeners: Array<{
    target: EventTarget;
    type: string;
    listener: EventListener;
  }> = [];

  private readonly tapBoundDocs = new WeakSet<Document>();
  private readonly revealedElements = new Set<Element>();
  private highlightOverlayer: any = null;
  private scrolledNearEndNotified = false;

  constructor(options: ReaderEngineControllerOptions) {
    this.container = options.container;
    this.callbacks = options.callbacks ?? {};
  }

  private get renderer(): any {
    return this.view?.renderer ?? null;
  }

  private reportError(error: unknown): void {
    try {
      this.callbacks.onError?.(error);
    } catch {
      // never let callback failures break the reader
    }
  }

  private isStale(token: number): boolean {
    return this.destroyed || token !== this.openToken;
  }

  private getContainerWidth(): number {
    try {
      const rect = this.container.getBoundingClientRect?.();
      if (rect && rect.width > 0) return rect.width;
    } catch {
      // ignore
    }
    const clientWidth = Number(this.container.clientWidth ?? 0);
    if (clientWidth > 0) return clientWidth;
    return typeof globalThis.innerWidth === "number" ? globalThis.innerWidth : 0;
  }

  private getChapterIdForIndex(index: number): string | null {
    const sections = this.manifest?.sections;
    if (!Array.isArray(sections)) return null;
    const direct = sections[index];
    if (direct && typeof direct.chapterId === "string") return direct.chapterId;
    const found = sections.find((entry) =>
      typeof entry.sectionIndex === "number" && entry.sectionIndex === index
    );
    return found?.chapterId ?? null;
  }

  private getContents(): Array<{
    index: number;
    doc: Document | null;
    overlayer: any;
  }> {
    const renderer = this.renderer;
    if (!renderer || typeof renderer.getContents !== "function") return [];
    try {
      const contents = renderer.getContents();
      return Array.isArray(contents) ? contents : [];
    } catch {
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Lane 1: openBook
  // -------------------------------------------------------------------------

  async openBook(
    manifest: ReaderManifestDto,
    prefs: ReaderPreferences,
    activeFonts: FontInfo[],
    initialProgress?: Partial<ReadingProgress> | null,
  ): Promise<void> {
    if (this.destroyed) return;
    const token = ++this.openToken;
    try {
      this.openAbort?.abort();
    } catch {
      // ignore
    }
    const abort = new AbortController();
    this.openAbort = abort;

    this.prefs = prefs;
    this.activeFonts = Array.isArray(activeFonts) ? activeFonts : [];
    this.manifest = manifest;

    // Tear down the previous view immediately so stale content never lingers.
    this.teardownView();

    try {
      let book: any;
      if (manifest.readerType === "epub" || manifest.epubUrl) {
        if (!manifest.epubUrl) throw new Error("EPUB manifest is missing epubUrl");
        book = await loadHardenedEpub(manifest.epubUrl, { signal: abort.signal });
      } else {
        book = createChapterBookAdapter(
          manifest,
          (sectionIndex, chapterId, signal) =>
            defaultFetchChapter(
              manifest,
              sectionIndex,
              chapterId,
              signal ?? abort.signal,
            ),
          () => defaultGetCoverBlob(manifest),
        );
      }

      if (this.isStale(token)) {
        try {
          book?.destroy?.();
        } catch {
          // ignore
        }
        return;
      }

      const view = document.createElement("foliate-view") as any;
      view.style.display = "block";
      view.style.width = "100%";
      view.style.height = "100%";
      this.view = view;
      this.book = book;
      this.currentIndex = 0;
      this.lastRelocateInfo = null;
      this.container.replaceChildren(view);

      this.attachViewListeners(view, token);
      await view.open(book);
      if (this.isStale(token) || this.view !== view) {
        try {
          view.close?.();
        } catch {
          // ignore
        }
        try {
          book?.destroy?.();
        } catch {
          // ignore
        }
        try {
          view.remove?.();
        } catch {
          // ignore
        }
        if (this.view === view) {
          this.view = null;
          this.book = null;
        }
        return;
      }

      this.attachRendererListeners(view, token);

      // Initial layout attributes + stylesheet MUST be in place before init().
      this.applyLayoutAttributes(prefs, this.getContainerWidth());
      this.applyCssImmediately();

      await this.restoreProgress(view, book, manifest, initialProgress, token);
    } catch (error) {
      if (!this.isStale(token)) this.reportError(error);
    }
  }

  private attachViewListeners(view: any, token: number): void {
    const add = (type: string, listener: EventListener) => {
      view.addEventListener(type, listener);
      this.viewListeners.push({ target: view, type, listener });
    };
    const guard = () => !this.isStale(token) && this.view === view;

    const onRelocate: EventListener = (event) => {
      if (!guard()) return;
      this.handleViewRelocate(event);
    };
    const onLoad: EventListener = (event) => {
      if (!guard()) return;
      this.handleViewLoad(event);
    };
    const onError: EventListener = (event) => {
      if (!guard()) return;
      const detail = (event as CustomEvent).detail ?? event;
      this.reportError(detail);
    };

    add("relocate", onRelocate);
    add("load", onLoad);
    add("error", onError);
  }

  private attachRendererListeners(view: any, token: number): void {
    const renderer = view?.renderer;
    if (!renderer || typeof renderer.addEventListener !== "function") return;
    const onScroll: EventListener = () => {
      if (this.isStale(token) || this.view !== view) return;
      this.checkScrolledNearEnd();
    };
    try {
      renderer.addEventListener("scroll", onScroll);
      this.viewListeners.push({ target: renderer, type: "scroll", listener: onScroll });
    } catch {
      // ignore
    }
  }

  private handleViewLoad(event: Event): void {
    const detail = ((event as CustomEvent).detail ?? {}) as {
      doc?: Document;
      index?: number;
    };
    const doc = detail.doc;
    if (!doc) return;
    const index = typeof detail.index === "number"
      ? detail.index
      : this.currentIndex;
    this.currentIndex = index;
    this.scrolledNearEndNotified = false;

    const prefs = this.prefs ?? DEFAULT_READER_PREFS;
    try {
      syncPairDOM(doc, prefs.translation);
    } catch (error) {
      this.reportError(error);
    }

    this.attachTapDetector(doc);

    try {
      this.book?.prefetchAround?.(index);
    } catch {
      // best effort
    }

    this.callbacks.onSectionLoad?.({
      doc,
      index,
      chapterId: this.getChapterIdForIndex(index),
    });
  }

  private handleViewRelocate(event: Event): void {
    const raw = ((event as CustomEvent).detail ?? {}) as Record<string, unknown>;
    const section = raw.section as { current?: unknown } | undefined;
    const rawIndex = typeof section?.current === "number"
      ? section.current
      : typeof raw.index === "number"
      ? raw.index
      : this.currentIndex;
    const index = Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : 0;
    this.currentIndex = index;

    const rawRange = raw.range as Range | null | undefined;
    const range = rawRange && typeof rawRange === "object" &&
        typeof (rawRange as Range).getBoundingClientRect === "function" &&
        (rawRange as Range).startContainer !== undefined
      ? rawRange as Range
      : null;
    const contents = this.getContents();
    const doc = contents.find((c) => c.index === index)?.doc ??
      contents[0]?.doc ?? null;

    let pairIndex: number | null = null;
    if (doc && range) {
      pairIndex = this.findPairIndexFromRange(doc, range);
    }

    let cfi = typeof raw.cfi === "string" ? raw.cfi : null;
    if (!cfi) {
      try {
        cfi = this.view?.getCFI?.(index, range ?? undefined) ?? null;
      } catch {
        cfi = null;
      }
    }

    const fraction = typeof raw.fraction === "number" &&
        Number.isFinite(raw.fraction)
      ? raw.fraction
      : 0;

    const info: ReaderRelocateInfo = {
      ...raw,
      index,
      sectionIndex: index,
      chapterId: this.getChapterIdForIndex(index),
      pairIndex,
      fraction,
      cfi,
      range,
    };
    this.lastRelocateInfo = info;
    this.callbacks.onRelocate?.(info);
    this.checkScrolledNearEnd(info);
  }

  private async restoreProgress(
    view: any,
    book: any,
    manifest: ReaderManifestDto,
    progress: Partial<ReadingProgress> | null | undefined,
    token: number,
  ): Promise<void> {
    const sectionCount = Array.isArray(book?.sections) ? book.sections.length : 0;
    const clampIndex = (value: unknown): number => {
      const num = Number(value);
      if (!Number.isFinite(num) || sectionCount <= 0) return 0;
      return Math.min(sectionCount - 1, Math.max(0, Math.trunc(num)));
    };
    let resolvedIndex: number | null = null;
    if (
      typeof progress?.chapterId === "string" &&
      progress.chapterId.length > 0 &&
      Array.isArray(manifest.sections)
    ) {
      const found = manifest.sections.findIndex(
        (sec) => sec.chapterId === progress.chapterId,
      );
      if (found >= 0) resolvedIndex = found;
    }
    const sectionIndex = clampIndex(resolvedIndex ?? progress?.sectionIndex ?? 0);
    this.currentIndex = sectionIndex;

    const rawPair = progress?.pairIndex;
    const pairIndex = rawPair !== null && rawPair !== undefined &&
        Number.isFinite(Number(rawPair))
      ? Math.trunc(Number(rawPair))
      : null;
    const rawCfi = typeof progress?.cfi === "string" ? progress.cfi.trim() : "";
    const cfi = rawCfi.length > 0 && /^epubcfi\(/i.test(rawCfi)
      ? rawCfi
      : null;
    const fraction = typeof progress?.fraction === "number" &&
        Number.isFinite(progress.fraction)
      ? progress.fraction
      : null;

    if (pairIndex !== null) {
      await view.init({ lastLocation: sectionIndex, showTextStart: false });
      if (this.isStale(token)) return;
      this.currentIndex = sectionIndex;
      await this.goToSection(sectionIndex, pairIndex);
      return;
    }
    if (cfi) {
      await view.init({ lastLocation: cfi, showTextStart: false });
      return;
    }
    if (fraction !== null && fraction > 0 && fraction <= 1) {
      await view.init({ lastLocation: sectionIndex, showTextStart: false });
      if (this.isStale(token)) return;
      try {
        await view.goToFraction(fraction);
      } catch (error) {
        this.reportError(error);
      }
      return;
    }
    await view.init({ lastLocation: sectionIndex, showTextStart: false });
  }

  // -------------------------------------------------------------------------
  // Lane 2: style preferences (rAF-coalesced)
  // -------------------------------------------------------------------------

  applyStylePrefs(prefs: ReaderPreferences, activeFonts: FontInfo[]): void {
    if (this.destroyed) return;
    this.prefs = prefs;
    this.activeFonts = Array.isArray(activeFonts) ? activeFonts : [];
    if (this.styleRaf !== null) return;
    this.styleRaf = scheduleFrame(() => {
      this.styleRaf = null;
      if (this.destroyed) return;
      this.applyCssImmediately();
    });
  }

  private applyCssImmediately(): void {
    const prefs = this.prefs;
    if (!prefs) return;
    const css = buildReaderIframeCss(
      prefs,
      this.activeFonts,
      currentOrigin(),
      { isScrolled: prefs.flow === "scrolled" },
    );
    this.currentCss = css;
    try {
      this.renderer?.setStyles?.(css);
    } catch (error) {
      this.reportError(error);
    }
  }

  // -------------------------------------------------------------------------
  // Lane 3: translation preferences (Semantic Paragraph Anchor Protocol)
  // -------------------------------------------------------------------------

  async applyTranslationPrefs(
    prefs: ReaderPreferences,
    activeFonts: FontInfo[],
  ): Promise<void> {
    if (this.destroyed) return;
    this.prefs = prefs;
    this.activeFonts = Array.isArray(activeFonts) ? activeFonts : [];

    const contents = this.getContents();
    if (contents.length === 0) {
      this.applyCssImmediately();
      return;
    }

    const anchors: Array<{ doc: Document; pair: Element | null }> = [];
    for (const content of contents) {
      if (!content.doc) continue;
      anchors.push({
        doc: content.doc,
        pair: this.captureTopVisiblePair(content.doc),
      });
    }

    for (const content of contents) {
      if (!content.doc) continue;
      try {
        syncPairDOM(content.doc, prefs.translation);
      } catch (error) {
        this.reportError(error);
      }
    }

    this.applyCssImmediately();
    await nextFrame();
    if (this.destroyed) return;

    const renderer = this.renderer;
    if (!renderer || typeof renderer.scrollToAnchor !== "function") return;
    for (const anchor of anchors) {
      if (!anchor.pair) continue;
      let target: Element | null = null;
      try {
        if (anchor.doc.contains?.(anchor.pair) !== false) {
          target = findFirstVisibleChild(anchor.pair) ?? anchor.pair;
        }
      } catch {
        target = findFirstVisibleChild(anchor.pair) ?? anchor.pair;
      }
      if (!target) continue;
      try {
        await renderer.scrollToAnchor(target);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private captureTopVisiblePair(doc: Document): Element | null {
    const range = this.lastRelocateInfo?.range ?? null;
    if (range) {
      const pair = this.pairElementForRange(doc, range);
      if (pair) return pair;
    }
    const lastPairIndex = this.lastRelocateInfo?.pairIndex;
    if (typeof lastPairIndex === "number") {
      const pair = findPairByIndex(doc, lastPairIndex);
      if (pair) return pair;
    }
    const pairs = Array.from(doc.querySelectorAll?.(".nl-pair[data-p]") ?? []);
    for (const pair of pairs) {
      try {
        const rect = pair.getBoundingClientRect();
        const viewportHeight = doc.defaultView?.innerHeight ?? 0;
        if (rect.bottom > 0 && (viewportHeight <= 0 || rect.top < viewportHeight)) {
          return pair;
        }
      } catch {
        // ignore geometry failures (e.g. linkedom)
      }
    }
    return pairs[0] ?? null;
  }

  private pairElementForRange(doc: Document, range: Range): Element | null {
    try {
      const node = range.startContainer;
      if (!node) return null;
      const root = node.getRootNode?.() ?? node.ownerDocument ?? doc;
      if (root !== doc && node.ownerDocument !== doc) return null;
      let el: Element | null = node.nodeType === 1
        ? (node as Element)
        : (node.parentElement ?? (node.parentNode as Element | null));
      while (el) {
        if (hasClassToken(el, "nl-pair") && parsePairIndex(el) !== null) {
          return el;
        }
        if (el === doc.documentElement) break;
        el = el.parentElement;
      }
      const pairs = Array.from(doc.querySelectorAll?.(".nl-pair[data-p]") ?? []);
      for (const pair of pairs) {
        try {
          if (typeof range.intersectsNode === "function" && range.intersectsNode(pair)) {
            return pair;
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private findPairIndexFromRange(doc: Document, range: Range): number | null {
    const pair = this.pairElementForRange(doc, range);
    return parsePairIndex(pair);
  }

  // -------------------------------------------------------------------------
  // Lane 4: layout preferences
  // -------------------------------------------------------------------------

  async applyLayoutPrefs(
    prefs: ReaderPreferences,
    containerWidth: number,
  ): Promise<void> {
    if (this.destroyed) return;
    this.prefs = prefs;
    const renderer = this.renderer;
    if (!renderer) return;

    const width = Number.isFinite(containerWidth)
      ? containerWidth
      : this.getContainerWidth();
    const anchor = this.captureCurrentReadingAnchor();
    this.applyLayoutAttributes(prefs, width);
    this.applyCssImmediately();

    if (!anchor) return;
    await nextFrame();
    if (this.destroyed) return;
    await this.restoreReadingAnchor(anchor);
  }

  private applyLayoutAttributes(
    prefs: ReaderPreferences,
    containerWidth: number,
  ): void {
    const renderer = this.renderer;
    if (!renderer || typeof renderer.setAttribute !== "function") return;
    const effectiveMaxCols =
      (prefs.columns === "auto-dual" && containerWidth >= 960) ? 2 : 1;

    this.setRendererAttribute(renderer, "margin", "48px");
    this.setRendererAttribute(renderer, "gap", "7%");
    this.setRendererAttribute(
      renderer,
      "max-column-count",
      String(effectiveMaxCols),
    );
    this.setRendererAttribute(renderer, "max-inline-size", `${prefs.maxWidth}px`);
    this.setRendererAttribute(renderer, "flow", prefs.flow);
  }

  private setRendererAttribute(
    renderer: any,
    name: string,
    value: string,
  ): void {
    try {
      if (renderer.getAttribute?.(name) === value) return;
      renderer.setAttribute(name, value);
    } catch (error) {
      this.reportError(error);
    }
  }

  private captureCurrentReadingAnchor(): {
    doc: Document;
    pair: Element | null;
    element: Element | null;
  } | null {
    const contents = this.getContents();
    if (contents.length === 0) return null;
    const content = contents.find((c) => c.index === this.currentIndex) ??
      contents[0];
    if (!content?.doc) return null;
    const pair = this.captureTopVisiblePair(content.doc);
    const element = pair ? (findFirstVisibleChild(pair) ?? pair) : null;
    return { doc: content.doc, pair, element };
  }

  private async restoreReadingAnchor(
    anchor: { doc: Document; pair: Element | null; element: Element | null },
  ): Promise<void> {
    const renderer = this.renderer;
    if (!renderer || typeof renderer.scrollToAnchor !== "function") return;
    let target: Element | null = anchor.element;
    try {
      if (target && anchor.doc.contains && !anchor.doc.contains(target)) {
        target = null;
      }
    } catch {
      // ignore
    }
    if (!target && anchor.pair) {
      target = findFirstVisibleChild(anchor.pair) ?? anchor.pair;
    }
    if (!target) return;
    try {
      await renderer.scrollToAnchor(target);
    } catch (error) {
      this.reportError(error);
    }
  }

  // -------------------------------------------------------------------------
  // Navigation helpers
  // -------------------------------------------------------------------------

  async goLeft(): Promise<void> {
    try {
      await this.view?.goLeft?.();
    } catch (error) {
      this.reportError(error);
    }
  }

  async goRight(): Promise<void> {
    try {
      await this.view?.goRight?.();
    } catch (error) {
      this.reportError(error);
    }
  }

  async prev(): Promise<void> {
    try {
      await this.view?.prev?.();
    } catch (error) {
      this.reportError(error);
    }
  }

  async next(): Promise<void> {
    try {
      await this.view?.next?.();
    } catch (error) {
      this.reportError(error);
    }
  }

  async goTo(target: unknown): Promise<void> {
    try {
      await this.view?.goTo?.(target);
    } catch (error) {
      this.reportError(error);
    }
  }

  async goToSection(
    sectionIndex: number,
    pairIndex?: number | null,
  ): Promise<void> {
    const view = this.view;
    if (!view) return;
    try {
      if (
        pairIndex === null || pairIndex === undefined ||
        !Number.isFinite(Number(pairIndex))
      ) {
        await view.goTo?.(sectionIndex);
        return;
      }
      const pair = Math.trunc(Number(pairIndex));
      const renderer = this.renderer;
      if (!renderer || typeof renderer.goTo !== "function") {
        await view.goTo?.(sectionIndex);
        return;
      }
      await renderer.goTo({
        index: sectionIndex,
        anchor: (doc: Document) => resolvePairAnchor(doc, pair) ?? 0,
      });
      try {
        view.history?.pushState?.(sectionIndex);
      } catch {
        // ignore history failures
      }
    } catch (error) {
      this.reportError(error);
    }
  }

  async goToFraction(frac: number): Promise<void> {
    try {
      await this.view?.goToFraction?.(frac);
    } catch (error) {
      this.reportError(error);
    }
  }

  getSectionFractions(): number[] {
    try {
      const raw = this.view?.getSectionFractions?.();
      if (!Array.isArray(raw)) return [];
      return raw.filter((value: unknown): value is number =>
        typeof value === "number" && Number.isFinite(value)
      );
    } catch {
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Search highlight helper
  // -------------------------------------------------------------------------

  async highlightSearchHit(hit: HighlightSearchHit): Promise<void> {
    if (!this.view || this.destroyed) return;
    this.clearSearchHighlights();

    await this.goToSection(hit.sectionIndex, hit.pairIndex);
    if (!this.view || this.destroyed) return;
    await nextFrame();
    if (!this.view || this.destroyed) return;

    const contents = this.getContents();
    const content = contents.find((c) => c.index === hit.sectionIndex) ??
      contents[0];
    if (!content?.doc) return;
    const doc = content.doc;

    const pair = hit.pairIndex !== null && hit.pairIndex !== undefined
      ? findPairByIndex(doc, hit.pairIndex)
      : null;
    let line: Element | null = null;
    let scope: Element = doc.body ?? doc.documentElement;
    if (pair) {
      line = findLineByLang(pair, hit.lang);
      scope = line ?? pair;
    }

    if (line && line.getAttribute("data-slot") === "hidden") {
      line.setAttribute("data-search-reveal", "true");
      this.revealedElements.add(line);
      await nextFrame();
      if (!this.view || this.destroyed) return;
    }

    const range = findTextRangeOccurrence(
      scope,
      hit.match,
      hit.occurrenceInScope,
    );
    if (!range) return;

    const overlayer = content.overlayer;
    if (overlayer && typeof overlayer.add === "function") {
      try {
        const palette = THEME_PALETTES[this.prefs?.theme ?? "cool-white"] ??
          THEME_PALETTES["cool-white"];
        overlayer.add(
          SEARCH_HIGHLIGHT_KEY,
          range,
          Overlayer?.highlight ?? (() => doc.createElementNS(
            "http://www.w3.org/2000/svg",
            "g",
          )),
          { color: palette.selectionBg },
        );
        this.highlightOverlayer = overlayer;
      } catch (error) {
        this.reportError(error);
      }
    }

    const renderer = this.renderer;
    if (renderer && typeof renderer.scrollToAnchor === "function") {
      try {
        await renderer.scrollToAnchor(range);
      } catch {
        try {
          await renderer.scrollToAnchor(line ?? pair ?? scope);
        } catch (error) {
          this.reportError(error);
        }
      }
    }
  }

  clearSearchHighlights(): void {
    try {
      this.highlightOverlayer?.remove?.(SEARCH_HIGHLIGHT_KEY);
    } catch {
      // ignore
    }
    this.highlightOverlayer = null;
    for (const content of this.getContents()) {
      try {
        content.overlayer?.remove?.(SEARCH_HIGHLIGHT_KEY);
      } catch {
        // ignore
      }
    }
    for (const el of this.revealedElements) {
      try {
        el.removeAttribute("data-search-reveal");
      } catch {
        // ignore
      }
    }
    this.revealedElements.clear();
  }

  // -------------------------------------------------------------------------
  // Tap zones + scrolled end-of-chapter detection
  // -------------------------------------------------------------------------

  private attachTapDetector(doc: Document): void {
    if (this.tapBoundDocs.has(doc)) return;
    this.tapBoundDocs.add(doc);

    let touchStart: {
      x: number;
      y: number;
      t: number;
      target: Element | null;
    } | null = null;
    let lastTouchTapStamp = -Infinity;

    const selectionActive = (): boolean => {
      try {
        const selection = doc.defaultView?.getSelection?.() ??
          (doc as unknown as { getSelection?: () => Selection | null })
            .getSelection?.();
        if (!selection) return false;
        if (selection.rangeCount > 0 && !selection.isCollapsed) return true;
        return String(selection.toString?.() ?? "").length > 0;
      } catch {
        return false;
      }
    };

    const isInteractiveTarget = (target: Element | null): boolean => {
      if (!target) return false;
      try {
        if (target.closest?.("a")) return true;
        if (
          target.closest?.(
            "input, textarea, select, button, [contenteditable='true']",
          )
        ) {
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    };

    const dispatchTap = (
      x: number,
      y: number,
      source: "touch" | "mouse",
      target: Element | null,
    ): void => {
      if (this.destroyed) return;
      if (isInteractiveTarget(target)) return;
      if (selectionActive()) return;

      const win = doc.defaultView;
      const frame = (win?.frameElement ?? null) as HTMLElement | null;
      let frameRect: DOMRect | null = null;
      let hostRect: DOMRect | null = null;
      try {
        frameRect = frame?.getBoundingClientRect?.() ?? null;
      } catch {
        frameRect = null;
      }
      try {
        hostRect = this.container.getBoundingClientRect?.() ?? null;
      } catch {
        hostRect = null;
      }
      const width = hostRect && hostRect.width > 0
        ? hostRect.width
        : (win?.innerWidth ?? this.container.clientWidth ?? 0);
      if (!(width > 0)) return;

      let relativeX = x;
      if (frameRect && hostRect && hostRect.width > 0) {
        relativeX = frameRect.left + x - hostRect.left;
      } else if (hostRect && !frameRect) {
        relativeX = x - hostRect.left;
      }

      // Ignore 24px edge bezel regions and out-of-view taps.
      if (relativeX < 24 || relativeX > width - 24) return;
      if (relativeX < 0 || relativeX >= width) return;
      const zone: TapZone = relativeX < width / 3
        ? "left"
        : relativeX > (width * 2) / 3
        ? "right"
        : "center";
      this.callbacks.onTapZone?.(zone, { source, x: relativeX, y, width });
    };

    const onTouchStart: EventListener = (event) => {
      const e = event as TouchEvent;
      touchStart = null;
      if (e.touches && e.touches.length > 1) return;
      const touch = (e.changedTouches && e.changedTouches[0]) ??
        (e.touches && e.touches[0]);
      if (!touch) return;
      touchStart = {
        x: touch.clientX,
        y: touch.clientY,
        t: typeof e.timeStamp === "number" ? e.timeStamp : Date.now(),
        target: elementFromEventTarget(e.target),
      };
    };

    const onTouchEnd: EventListener = (event) => {
      const e = event as TouchEvent;
      const start = touchStart;
      touchStart = null;
      if (!start) return;
      const touch = (e.changedTouches && e.changedTouches[0]) ??
        (e.touches && e.touches[0]);
      if (!touch) return;
      const now = typeof e.timeStamp === "number" ? e.timeStamp : Date.now();
      if (Math.abs(touch.clientX - start.x) >= 10) return;
      if (Math.abs(touch.clientY - start.y) >= 10) return;
      if (Math.abs(now - start.t) >= 300) return;
      const endTarget = elementFromEventTarget(e.target);
      if (isInteractiveTarget(start.target) || isInteractiveTarget(endTarget)) {
        return;
      }
      if (selectionActive()) return;
      lastTouchTapStamp = now;
      dispatchTap(touch.clientX, touch.clientY, "touch", endTarget);
    };

    const onClick: EventListener = (event) => {
      const e = event as MouseEvent;
      if (typeof e.button === "number" && e.button !== 0) return;
      if (e.defaultPrevented) return;
      const now = typeof e.timeStamp === "number" ? e.timeStamp : Date.now();
      if (Math.abs(now - lastTouchTapStamp) < 450) return;
      if (selectionActive()) return;
      const target = elementFromEventTarget(e.target);
      if (isInteractiveTarget(target)) return;
      dispatchTap(e.clientX, e.clientY, "mouse", target);
    };

    try {
      doc.addEventListener("touchstart", onTouchStart, { passive: true });
      doc.addEventListener("touchend", onTouchEnd, { passive: true });
      doc.addEventListener("click", onClick);
    } catch {
      // ignore
    }
  }

  private checkScrolledNearEnd(info?: ReaderRelocateInfo): void {
    const renderer = this.renderer;
    if (!renderer || !renderer.scrolled) {
      this.scrolledNearEndNotified = false;
      return;
    }
    const viewSize = Number(renderer.viewSize);
    const end = Number(renderer.end);
    if (!Number.isFinite(viewSize) || !Number.isFinite(end)) return;
    if (viewSize - end <= 100) {
      if (this.scrolledNearEndNotified) return;
      this.scrolledNearEndNotified = true;
      this.callbacks.onScrolledNearEnd?.({
        index: this.currentIndex,
        fraction: info?.fraction ?? this.lastRelocateInfo?.fraction ?? 0,
        chapterId: this.getChapterIdForIndex(this.currentIndex),
      });
    } else {
      this.scrolledNearEndNotified = false;
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private teardownView(): void {
    this.clearSearchHighlights();
    for (const record of this.viewListeners) {
      try {
        record.target.removeEventListener(record.type, record.listener);
      } catch {
        // ignore
      }
    }
    this.viewListeners = [];

    const view = this.view;
    const book = this.book;
    this.view = null;
    this.book = null;
    this.lastRelocateInfo = null;
    this.currentCss = "";
    this.scrolledNearEndNotified = false;

    if (view) {
      try {
        view.close?.();
      } catch {
        // ignore
      }
      try {
        view.remove?.();
      } catch {
        // ignore
      }
    }
    if (book) {
      try {
        book.destroy?.();
      } catch {
        // ignore
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.openToken++;
    try {
      this.openAbort?.abort();
    } catch {
      // ignore
    }
    this.openAbort = null;
    if (this.styleRaf !== null) {
      cancelFrame(this.styleRaf);
      this.styleRaf = null;
    }
    this.teardownView();
  }
}

export default ReaderEngineController;
