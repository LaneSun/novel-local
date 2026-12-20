// Full Write.as reading page: mounts the foliate-js ReaderEngineController
// inside a themed root, wires four isolated preference update lanes, persists
// reading progress with debounce + keepalive flushes, and coordinates the
// reader chrome, sheets, hotkeys, and ambient footer.

import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import type {
  BookDetailDto,
  ReaderManifestDto,
} from "@shared/api.ts";
import type { ReadingProgress, WenkuVolumeTocEntry } from "@shared/models.ts";
import {
  detectTranslationPreset,
  type TranslationPresetId,
} from "@shared/prefs.ts";
import { api } from "../lib/api_client.ts";
import { bindHotkeys } from "../lib/hotkeys.ts";
import { usePrefs } from "../stores/prefs.ts";
import {
  ReaderEngineController,
  type ReaderRelocateInfo,
  type TapZone,
} from "../reader/reader_controller.ts";
import {
  computeEpubRangeTicks,
  computeManifestRangeTicks,
  decimateRangeTicks,
} from "../reader/range_ticks.ts";
import {
  exitReaderFullscreen,
  getFullscreenElement,
  isFullscreenSupported,
  isStandalonePwa,
  requestReaderFullscreen,
  subscribeFullscreenChange,
} from "../reader/fullscreen.ts";
import ReaderTopBar from "../components/reader/ReaderTopBar.tsx";
import ReaderBottomBar, {
  type UndoJumpState,
} from "../components/reader/ReaderBottomBar.tsx";
import SettingsSheet from "../components/reader/SettingsSheet.tsx";
import TocSheet, { type TocItem } from "../components/reader/TocSheet.tsx";
import SearchSheet, {
  type SearchHitSelection,
} from "../components/reader/SearchSheet.tsx";
import ScrolledEndCard from "../components/reader/ScrolledEndCard.tsx";

const PRESET_CYCLE: Exclude<TranslationPresetId, "custom">[] = [
  "zh",
  "zh-jp",
  "dual-zh",
  "jp",
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.length > 0) return err;
  return "加载失败";
}

function paramString(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value.length > 0 && value[0].length > 0 ? value[0] : null;
  }
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Flatten a Wenku EPUB volume TOC into clickable section items. Entries that
 * share an href map to the same section index so parent/child nav points stay
 * anchored to the same chapter document.
 */
function flattenVolumeToc(
  entries: WenkuVolumeTocEntry[] | undefined,
): TocItem[] {
  const out: TocItem[] = [];
  const hrefToIndex = new Map<string, number>();
  let nextIndex = 0;

  const visit = (list: WenkuVolumeTocEntry[] | undefined, depth: number) => {
    for (const entry of list ?? []) {
      const href = typeof entry.href === "string" ? entry.href.trim() : "";
      let sectionIndex: number;
      if (href.length > 0) {
        const existing = hrefToIndex.get(href);
        if (existing !== undefined) {
          sectionIndex = existing;
        } else {
          sectionIndex = nextIndex++;
          hrefToIndex.set(href, sectionIndex);
        }
      } else if (entry.subitems && entry.subitems.length > 0) {
        visit(entry.subitems, depth + 1);
        continue;
      } else {
        sectionIndex = nextIndex++;
      }
      const title = (entry.title ?? "").trim() ||
        `第 ${sectionIndex + 1} 节`;
      out.push({ sectionIndex, title, depth });
      if (entry.subitems && entry.subitems.length > 0) {
        visit(entry.subitems, depth + 1);
      }
    }
  };

  visit(entries, 0);
  return out;
}

export function ReaderPage() {
  const params = useParams<{ bookKey?: string }>();
  const [searchParams] = useSearchParams<{
    volume?: string;
    section?: string;
    chapterId?: string;
    pair?: string;
  }>();
  const navigate = useNavigate();

  const prefsStore = usePrefs();
  const { prefs, effectivePrefs, fonts, updateTranslation } = prefsStore;

  const bookKey = () => {
    try {
      return decodeURIComponent(params.bookKey ?? "");
    } catch {
      return params.bookKey ?? "";
    }
  };

  const volumeParam = () => {
    const raw = paramString(searchParams.volume);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  };

  // -------------------------------------------------------------------------
  // Signals
  // -------------------------------------------------------------------------
  const [manifest, setManifest] = createSignal<ReaderManifestDto | null>(null);
  const [bookDetail, setBookDetail] = createSignal<BookDetailDto | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [bookReady, setBookReady] = createSignal(false);
  const [currentSectionIndex, setCurrentSectionIndex] = createSignal(0);
  const [currentChapterId, setCurrentChapterId] = createSignal<string | null>(
    null,
  );
  const [currentPairIndex, setCurrentPairIndex] = createSignal<number | null>(
    null,
  );
  const [currentFraction, setCurrentFraction] = createSignal(0);
  const [currentCfi, setCurrentCfi] = createSignal<string | null>(null);
  const [chromeVisible, setChromeVisible] = createSignal(false);
  const [activeSheet, setActiveSheet] = createSignal<
    null | "settings" | "toc" | "search"
  >(null);
  const [scrolledNearEnd, setScrolledNearEnd] = createSignal(false);
  const [undoJump, setUndoJump] = createSignal<UndoJumpState | null>(null);
  const [isFullscreen, setIsFullscreen] = createSignal(false);
  const [fullscreenNotice, setFullscreenNotice] = createSignal<string | null>(
    null,
  );

  // Non-reactive engine handles and timers.
  let viewportRef: HTMLDivElement | undefined;
  let controller: ReaderEngineController | null = null;
  let warmupTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  let fullscreenNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let progressDirty = false;
  let loadedBookKey: string | null = null;
  let openRunToken = 0;
  let detailToken = 0;
  let hasSearchHighlight = false;
  let pendingOpenError: unknown = null;
  let pendingOpen: { key: string; volume: string | null } | null = null;

  // -------------------------------------------------------------------------
  // Derived manifest / TOC state
  // -------------------------------------------------------------------------
  const currentVolumeTitle = createMemo(() => {
    const m = manifest();
    if (!m?.volumeKey) return "";
    const volumes = bookDetail()?.wenkuVolumes ?? [];
    const vol = volumes.find((item) => item.volumeKey === m.volumeKey);
    if (!vol) return "";
    return (vol.titleZh?.trim() || vol.title?.trim() || "");
  });

  const tocItems = createMemo<TocItem[]>(() => {
    const m = manifest();
    if (!m) return [];
    if (m.readerType === "chapter-jsonl") {
      const sections = m.sections ?? [];
      return sections.map((sec) => {
        const zh = typeof sec.titleZh === "string" ? sec.titleZh.trim() : "";
        const jp = typeof sec.titleJp === "string" ? sec.titleJp.trim() : "";
        return {
          sectionIndex: sec.sectionIndex,
          chapterId: sec.chapterId,
          title: zh || jp || `第 ${sec.sectionIndex + 1} 节`,
          titleJp: sec.titleJp ?? null,
          volumeTitle: sec.volumeTitle ?? null,
          volumeCoverUrl: sec.volumeCoverUrl ?? null,
          hasSakura: sec.hasSakura,
          hasGpt: sec.hasGpt,
          hasJp: sec.hasJp,
        };
      });
    }
    const detail = bookDetail();
    if (!detail) return [];
    if (m.kind === "wenku") {
      const volumes = detail.wenkuVolumes ?? [];
      const vol = volumes.find((item) => item.volumeKey === m.volumeKey);
      return flattenVolumeToc(vol?.toc);
    }
    const localToc = detail.localMeta?.toc ?? [];
    return localToc.map((entry) => ({
      sectionIndex: entry.sectionIndex,
      title: entry.title?.trim() || `第 ${entry.sectionIndex + 1} 节`,
      volumeTitle: entry.volumeTitle ?? null,
    }));
  });

  const currentTocItem = createMemo<TocItem | null>(() => {
    const items = tocItems();
    if (items.length === 0) return null;
    const index = currentSectionIndex();
    return items.find((item) => item.sectionIndex === index) ?? null;
  });

  const tocTitleMap = createMemo(() => {
    const map = new Map<number, string>();
    for (const item of tocItems()) {
      const title = typeof item.title === "string" ? item.title.trim() : "";
      if (title.length > 0 && !map.has(item.sectionIndex)) {
        map.set(item.sectionIndex, title);
      }
    }
    return map;
  });

  const rawRangeTicks = createMemo(() => {
    const m = manifest();
    if (!m) return [];
    if (m.readerType === "chapter-jsonl") {
      return computeManifestRangeTicks(m.sections ?? []);
    }
    if (m.readerType === "epub") {
      if (!bookReady()) return [];
      const fractions = controller?.getSectionFractions() ?? [];
      return computeEpubRangeTicks(fractions, tocTitleMap());
    }
    return [];
  });

  const rangeTicks = createMemo(() => decimateRangeTicks(rawRangeTicks()));

  const sectionCount = createMemo(() => {
    const m = manifest();
    if (!m) return 0;
    if (m.readerType === "chapter-jsonl") {
      const sections = m.sections ?? [];
      let max = -1;
      for (const sec of sections) {
        if (sec.sectionIndex > max) max = sec.sectionIndex;
      }
      return Math.max(sections.length, max + 1);
    }
    const items = tocItems();
    let max = -1;
    for (const item of items) {
      if (item.sectionIndex > max) max = item.sectionIndex;
    }
    return Math.max(items.length, max + 1);
  });

  const isMultiLang = () => {
    const m = manifest();
    return !!m && (m.kind === "web" || m.kind === "wenku");
  };

  const translationPreset = () =>
    detectTranslationPreset(prefs().translation);

  const chapterLabel = () => {
    const item = currentTocItem();
    if (item && item.title.trim().length > 0) return item.title.trim();
    const m = manifest();
    if (!m) return "";
    if (m.readerType === "epub") return currentVolumeTitle() || m.title;
    return `第 ${currentSectionIndex() + 1} 章`;
  };

  const ambientLabel = () => {
    const chapter = chapterLabel();
    const title = manifest()?.title?.trim() || "";
    if (chapter && title && chapter !== title) return `${title} · ${chapter}`;
    return chapter || title;
  };

  const hasPrevSection = () => currentSectionIndex() > 0;
  const hasNextSection = () => {
    const count = sectionCount();
    return count > 0 && currentSectionIndex() < count - 1;
  };

  const nextSectionTitle = () => {
    const nextIndex = currentSectionIndex() + 1;
    const item = tocItems().find((entry) => entry.sectionIndex === nextIndex);
    return item?.title ?? null;
  };

  const displayLabel = createMemo(() => {
    const pct = Math.round(clamp01(currentFraction()) * 100);
    const m = manifest();
    if (!m) return `${pct}%`;
    const item = currentTocItem();
    const title = item?.title?.trim() ?? "";
    if (title) return `${title} · ${pct}%`;
    const index = currentSectionIndex();
    const sectionTotal = (m.sections ?? []).length;
    if (sectionTotal > 0) {
      return `第 ${Math.min(sectionTotal, index + 1)} 章 · ${pct}%`;
    }
    const volumeTitle = currentVolumeTitle();
    if (volumeTitle) return `${volumeTitle} · ${pct}%`;
    if (m.kind === "wenku" || m.readerType === "epub") {
      return `${m.title} · ${pct}%`;
    }
    return `第 ${index + 1} 章 · ${pct}%`;
  });

  // Fetch book detail in the background for Wenku volume lists / EPUB TOCs.
  const detailKey = createMemo(() => {
    const m = manifest();
    if (!m) return null;
    if (m.kind !== "wenku" && m.readerType !== "epub") return null;
    return `${m.bookKey}|${m.kind}|${m.readerType}`;
  });

  // -------------------------------------------------------------------------
  // Progress persistence
  // -------------------------------------------------------------------------
  function clearProgressTimer(): void {
    if (progressTimer !== null) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
  }

  function clearWarmupTimer(): void {
    if (warmupTimer !== null) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
  }

  function clearUndoTimer(): void {
    if (undoTimer !== null) {
      clearTimeout(undoTimer);
      undoTimer = null;
    }
  }

  function clearUndoJump(): void {
    clearUndoTimer();
    setUndoJump(null);
  }

  function recordUndo(entry: UndoJumpState): void {
    clearUndoTimer();
    setUndoJump(entry);
    undoTimer = setTimeout(() => {
      undoTimer = null;
      setUndoJump(null);
    }, 12000);
  }

  function buildProgressPayload(): Partial<ReadingProgress> {
    const m = manifest();
    return {
      volumeKey: m?.volumeKey ?? null,
      volumeMergeRev: m?.mergeRev ?? null,
      sectionIndex: currentSectionIndex(),
      chapterId: currentChapterId(),
      pairIndex: currentPairIndex(),
      cfi: currentCfi(),
      fraction: clamp01(currentFraction()),
      displayLabel: displayLabel(),
      lastReadAt: new Date().toISOString(),
    };
  }

  function flushProgress(keepalive: boolean): void {
    clearProgressTimer();
    if (!bookReady() || !progressDirty) return;
    const key = loadedBookKey ?? manifest()?.bookKey ?? null;
    if (!key) return;
    progressDirty = false;
    const payload = buildProgressPayload();
    void api.saveProgress(
      key,
      payload,
      keepalive ? { keepalive: true } : undefined,
    ).catch(() => {});
  }

  function scheduleProgressSave(): void {
    clearProgressTimer();
    progressTimer = setTimeout(() => {
      progressTimer = null;
      flushProgress(false);
    }, 1500);
  }

  function computeInitialProgress(
    m: ReaderManifestDto,
  ): Partial<ReadingProgress> | null {
    const sectionRaw = paramString(searchParams.section);
    const chapterIdRaw = paramString(searchParams.chapterId);
    const chapterId = chapterIdRaw && chapterIdRaw.trim().length > 0
      ? chapterIdRaw.trim()
      : null;

    let sectionNumber: number | null = null;
    if (sectionRaw !== null) {
      const parsed = Number(sectionRaw);
      if (Number.isInteger(parsed) && parsed >= 0) {
        sectionNumber = parsed;
      }
    }

    if (sectionNumber !== null || chapterId !== null) {
      const pairRaw = paramString(searchParams.pair);
      let pairIndex: number | null = null;
      if (pairRaw !== null) {
        const pairNumber = Number(pairRaw);
        if (Number.isInteger(pairNumber) && pairNumber >= 0) {
          pairIndex = pairNumber;
        }
      }
      return {
        sectionIndex: sectionNumber ?? 0,
        chapterId,
        pairIndex,
      };
    }
    const progress = m.progress;
    if (!progress) return null;
    if (m.volumeKey && progress.volumeKey !== m.volumeKey) return null;
    return progress;
  }

  function resetProgressSignals(): void {
    setCurrentSectionIndex(0);
    setCurrentChapterId(null);
    setCurrentPairIndex(null);
    setCurrentFraction(0);
    setCurrentCfi(null);
  }

  function getViewportWidth(): number {
    const el = viewportRef;
    if (el) {
      try {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0) return rect.width;
      } catch {
        // ignore
      }
      if (el.clientWidth > 0) return el.clientWidth;
    }
    return typeof window !== "undefined" ? window.innerWidth : 0;
  }

  // -------------------------------------------------------------------------
  // Lane 1: openBook
  // -------------------------------------------------------------------------
  async function runOpenBook(key: string, vol: string | null): Promise<void> {
    const ctrl = controller;
    if (!ctrl) {
      pendingOpen = { key, volume: vol };
      return;
    }
    pendingOpen = null;
    const token = ++openRunToken;
    clearWarmupTimer();
    clearProgressTimer();
    clearUndoTimer();
    setUndoJump(null);
    setScrolledNearEnd(false);
    hasSearchHighlight = false;

    // Flush unsaved progress for the book/volume we are leaving.
    if (progressDirty && bookReady()) {
      flushProgress(true);
    }
    progressDirty = false;

    if (!key) {
      setError("缺少书籍标识");
      setLoading(false);
      setBookReady(false);
      setManifest(null);
      loadedBookKey = null;
      return;
    }

    const previousBookKey = manifest()?.bookKey ?? loadedBookKey;
    if (previousBookKey && previousBookKey !== key) {
      setActiveSheet(null);
      setChromeVisible(false);
    }
    if (manifest()?.bookKey !== key) {
      setManifest(null);
      setBookDetail(null);
    }

    pendingOpenError = null;
    setError(null);
    setLoading(true);
    setBookReady(false);
    resetProgressSignals();

    try {
      const m = await api.getReaderManifest(key, vol);
      if (token !== openRunToken) return;
      loadedBookKey = key;
      setManifest(m);
      const initialProgress = computeInitialProgress(m);
      await ctrl.openBook(m, effectivePrefs(), fonts(), initialProgress);
      if (token !== openRunToken) return;

      const host = viewportRef?.querySelector("foliate-view") as
        | (Element & { renderer?: unknown })
        | null;
      const viewAttached = !!host && !!host.renderer;
      if (pendingOpenError !== null && !viewAttached) {
        setError(errorMessage(pendingOpenError));
        setBookReady(false);
        setLoading(false);
        return;
      }
      pendingOpenError = null;
      setError(null);
      setBookReady(true);
      setLoading(false);

      if (
        pendingCrossVolumeHit &&
        pendingCrossVolumeHit.volumeKey === (m.volumeKey ?? null)
      ) {
        const hit = pendingCrossVolumeHit;
        pendingCrossVolumeHit = null;
        hasSearchHighlight = true;
        void ctrl.highlightSearchHit({
          sectionIndex: hit.sectionIndex,
          pairIndex: hit.pairIndex,
          lang: hit.lang,
          match: hit.match,
          occurrenceInScope: hit.occurrenceInScope,
        });
      }

      // Lazy background search-index warmup after 800ms idle.
      warmupTimer = setTimeout(() => {
        warmupTimer = null;
        if (token !== openRunToken) return;
        void api.warmupSearch(key).catch(() => {});
      }, 800);
    } catch (err) {
      if (token !== openRunToken) return;
      setError(errorMessage(err));
      setBookReady(false);
      setLoading(false);
      setManifest(null);
    }
  }

  // Background book detail fetch for Wenku volumes / local EPUB TOC.
  createEffect(
    on(detailKey, (key) => {
      const token = ++detailToken;
      if (!key) {
        setBookDetail(null);
        return;
      }
      const keyBook = bookKey();
      void api.getBook(keyBook).then((detail) => {
        if (token !== detailToken) return;
        setBookDetail(detail);
      }).catch(() => {
        // Detail/TOC fetch failure is non-fatal for reading.
      });
    }),
  );

  // -------------------------------------------------------------------------
  // Navigation / sheet helpers
  // -------------------------------------------------------------------------
  function toggleSheet(sheet: "settings" | "toc" | "search"): void {
    setActiveSheet((current) => (current === sheet ? null : sheet));
  }

  function cycleTranslation(): void {
    if (!isMultiLang()) return;
    const current = detectTranslationPreset(prefs().translation);
    const index = PRESET_CYCLE.findIndex((preset) => preset === current);
    const next = PRESET_CYCLE[(index + 1) % PRESET_CYCLE.length];
    updateTranslation(next);
  }

  function jumpToSection(
    sectionIndex: number,
    pairIndex: number | null = null,
  ): void {
    const ctrl = controller;
    if (!ctrl) return;
    const index = Math.trunc(sectionIndex);
    if (!Number.isFinite(index) || index < 0) return;
    const count = sectionCount();
    if (count > 0 && index >= count) return;
    recordUndo({
      sectionIndex: currentSectionIndex(),
      pairIndex: currentPairIndex(),
      fraction: currentFraction(),
      label: displayLabel(),
    });
    void ctrl.goToSection(index, pairIndex);
  }

  function goPrevSection(): void {
    if (!hasPrevSection()) return;
    jumpToSection(currentSectionIndex() - 1, null);
  }

  function goNextSection(): void {
    if (!hasNextSection()) return;
    jumpToSection(currentSectionIndex() + 1, null);
  }

  function handleSelectSection(sectionIndex: number): void {
    setActiveSheet(null);
    jumpToSection(sectionIndex, null);
  }

  function handleSelectVolume(volumeKey: string): void {
    setActiveSheet(null);
    if (!volumeKey) return;
    if (manifest()?.volumeKey === volumeKey) return;
    const key = bookKey();
    if (!key) return;
    navigate(
      `/read/${encodeURIComponent(key)}?volume=${encodeURIComponent(volumeKey)}`,
    );
  }

  function handleUndoJump(): void {
    const undo = undoJump();
    clearUndoJump();
    const ctrl = controller;
    if (!undo || !ctrl) return;
    if (undo.pairIndex !== null) {
      void ctrl.goToSection(undo.sectionIndex, undo.pairIndex);
    } else if (undo.fraction > 0) {
      void ctrl.goToFraction(undo.fraction);
    } else {
      void ctrl.goToSection(undo.sectionIndex, null);
    }
  }

  function handleScrubFraction(fraction: number): void {
    const ctrl = controller;
    if (!ctrl) return;
    recordUndo({
      sectionIndex: currentSectionIndex(),
      pairIndex: currentPairIndex(),
      fraction: currentFraction(),
      label: displayLabel(),
    });
    void ctrl.goToFraction(clamp01(fraction));
  }

  function flashFullscreenNotice(text: string): void {
    if (fullscreenNoticeTimer !== null) {
      clearTimeout(fullscreenNoticeTimer);
      fullscreenNoticeTimer = null;
    }
    setFullscreenNotice(text);
    fullscreenNoticeTimer = setTimeout(() => {
      fullscreenNoticeTimer = null;
      setFullscreenNotice(null);
    }, 4000);
  }

  async function handleToggleFullscreen(): Promise<void> {
    if (getFullscreenElement() !== null) {
      await exitReaderFullscreen();
      return;
    }
    if (isFullscreenSupported()) {
      const ok = await requestReaderFullscreen(document.documentElement);
      if (ok) {
        setChromeVisible(false);
        return;
      }
      setChromeVisible(false);
      try {
        window.scrollTo(0, 1);
      } catch {
        // Ignore scroll failures in constrained environments.
      }
      flashFullscreenNotice(
        "当前浏览器限制网页全屏，可「添加到主屏幕」以隐藏地址栏",
      );
      return;
    }
    setChromeVisible(false);
    try {
      window.scrollTo(0, 1);
    } catch {
      // Ignore scroll failures in constrained environments.
    }
    if (!isStandalonePwa()) {
      flashFullscreenNotice(
        "当前浏览器限制网页全屏，可「添加到主屏幕」以隐藏地址栏",
      );
    }
  }

  let pendingCrossVolumeHit: SearchHitSelection | null = null;

  function handleSelectSearchHit(hit: SearchHitSelection): void {
    setActiveSheet(null);
    const currentVol = manifest()?.volumeKey ?? null;
    if (hit.volumeKey && hit.volumeKey !== currentVol) {
      pendingCrossVolumeHit = hit;
      flushProgress(false);
      const query = new URLSearchParams({
        volume: hit.volumeKey,
        section: String(hit.sectionIndex),
      });
      if (hit.pairIndex !== null) {
        query.set("pair", String(hit.pairIndex));
      }
      navigate(`/read/${encodeURIComponent(bookKey())}?${query.toString()}`);
      return;
    }

    const ctrl = controller;
    if (!ctrl) return;
    recordUndo({
      sectionIndex: currentSectionIndex(),
      pairIndex: currentPairIndex(),
      fraction: currentFraction(),
      label: displayLabel(),
    });
    hasSearchHighlight = true;
    void ctrl.highlightSearchHit({
      sectionIndex: hit.sectionIndex,
      pairIndex: hit.pairIndex,
      lang: hit.lang,
      match: hit.match,
      occurrenceInScope: hit.occurrenceInScope,
    });
  }

  onMount(() => {
    setIsFullscreen(getFullscreenElement() !== null);
    const unsubscribe = subscribeFullscreenChange((active) => {
      setIsFullscreen(active);
    });
    onCleanup(unsubscribe);
  });

  onCleanup(() => {
    if (fullscreenNoticeTimer !== null) {
      clearTimeout(fullscreenNoticeTimer);
      fullscreenNoticeTimer = null;
    }
    if (getFullscreenElement() !== null) {
      void exitReaderFullscreen();
    }
  });

  // -------------------------------------------------------------------------
  // Mount engine + hotkeys + page lifecycle listeners
  // -------------------------------------------------------------------------
  onMount(() => {
    if (!viewportRef) return;

    controller = new ReaderEngineController({
      container: viewportRef,
      callbacks: {
        onRelocate: (info: ReaderRelocateInfo) => {
          if (info.sectionIndex !== currentSectionIndex()) {
            setScrolledNearEnd(false);
          }
          setCurrentSectionIndex(info.sectionIndex);
          setCurrentChapterId(info.chapterId ?? null);
          setCurrentPairIndex(info.pairIndex ?? null);
          setCurrentFraction(clamp01(info.fraction));
          setCurrentCfi(info.cfi ?? null);
          if (info.fraction < 0.85) setScrolledNearEnd(false);
          if (bookReady()) {
            progressDirty = true;
            scheduleProgressSave();
          }
        },
        onTapZone: (zone: TapZone) => {
          if (activeSheet() !== null) {
            setActiveSheet(null);
            return;
          }
          if (zone === "center") {
            setChromeVisible((visible) => !visible);
            return;
          }
          if (effectivePrefs().flow === "paginated") {
            if (chromeVisible()) setChromeVisible(false);
            const ctrl = controller;
            if (!ctrl) return;
            if (zone === "left") void ctrl.goLeft();
            else void ctrl.goRight();
          } else {
            setChromeVisible((visible) => !visible);
          }
        },
        onScrolledNearEnd: () => {
          if (effectivePrefs().flow === "scrolled") {
            setScrolledNearEnd(true);
          }
        },
        onError: (err) => {
          console.warn("[reader] error", err);
          if (!bookReady()) {
            pendingOpenError = err;
          }
        },
      },
    });

    const navAllowed = () => activeSheet() === null;

    const disposeHotkeys = bindHotkeys({
      "arrowleft": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.goLeft();
      },
      "h": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.goLeft();
      },
      "arrowright": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.goRight();
      },
      "l": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.goRight();
      },
      "space": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.goRight();
      },
      "shift+space": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        void controller?.prev();
      },
      "j": (e) => {
        if (!navAllowed()) return;
        if (effectivePrefs().flow !== "paginated") return;
        e.preventDefault();
        void controller?.next();
      },
      "k": (e) => {
        if (!navAllowed()) return;
        if (effectivePrefs().flow !== "paginated") return;
        e.preventDefault();
        void controller?.prev();
      },
      "[": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        goPrevSection();
      },
      "]": (e) => {
        if (!navAllowed()) return;
        e.preventDefault();
        goNextSection();
      },
      "t": () => toggleSheet("toc"),
      "f": () => setActiveSheet("search"),
      "/": () => setActiveSheet("search"),
      "s": () => toggleSheet("settings"),
      "1": () => {
        if (isMultiLang()) updateTranslation("zh");
      },
      "2": () => {
        if (isMultiLang()) updateTranslation("zh-jp");
      },
      "3": () => {
        if (isMultiLang()) updateTranslation("dual-zh");
      },
      "4": () => {
        if (isMultiLang()) updateTranslation("jp");
      },
      "escape": () => {
        if (activeSheet() !== null) {
          setActiveSheet(null);
          return;
        }
        if (hasSearchHighlight) {
          controller?.clearSearchHighlights();
          hasSearchHighlight = false;
          return;
        }
        if (chromeVisible()) setChromeVisible(false);
      },
    });
    onCleanup(disposeHotkeys);

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushProgress(true);
      }
    };
    const handlePageHide = () => {
      flushProgress(true);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    onCleanup(() => {
      document.removeEventListener(
        "visibilitychange",
        handleVisibilityChange,
      );
      window.removeEventListener("pagehide", handlePageHide);
    });

    onCleanup(() => {
      clearWarmupTimer();
      clearUndoTimer();
      detailToken++;
      openRunToken++;
      flushProgress(true);
      controller?.destroy();
      controller = null;
    });

    if (pendingOpen) {
      const pending = pendingOpen;
      pendingOpen = null;
      void runOpenBook(pending.key, pending.volume);
    }
  });

  // -------------------------------------------------------------------------
  // Lane 1 effect: opens only when bookKey or volume param changes
  // -------------------------------------------------------------------------
  const openKey = createMemo(() =>
    `${bookKey()}\u0000${volumeParam() ?? ""}`
  );
  createEffect(
    on(openKey, () => {
      void runOpenBook(bookKey(), volumeParam());
    }),
  );

  // -------------------------------------------------------------------------
  // Lane 2 effect: style preferences only (rAF-coalesced in controller)
  // -------------------------------------------------------------------------
  const stylePrefsKey = createMemo(() => {
    const p = effectivePrefs();
    const fontKey = fonts().map((f) =>
      `${f.id}:${f.familyName ?? ""}:${f.etag ?? ""}:${f.format ?? ""}`
    ).join(",");
    const t = p.translation;
    return [
      p.theme,
      p.fontSize,
      p.lineHeight,
      p.paragraphSpacing,
      p.pairSpacing,
      p.textIndent,
      p.maxWidth,
      p.primaryFont,
      p.jpFont,
      t.secondaryOpacity,
      t.secondaryScale,
      fontKey,
    ].join("|");
  });
  createEffect(
    on(
      stylePrefsKey,
      () => {
        const ctrl = controller;
        if (!ctrl) return;
        ctrl.applyStylePrefs(effectivePrefs(), fonts());
      },
      { defer: true },
    ),
  );

  // -------------------------------------------------------------------------
  // Lane 3 effect: translation display preferences only
  // -------------------------------------------------------------------------
  const translationPrefsKey = createMemo(() => {
    const t = effectivePrefs().translation;
    return [
      t.layerOrder.join(","),
      t.enabled.sakura ? "1" : "0",
      t.enabled.gpt ? "1" : "0",
      t.enabled.jp ? "1" : "0",
      t.primaryZhOnly ? "1" : "0",
      t.showSourceBadge ? "1" : "0",
      t.showFurigana ? "1" : "0",
    ].join("|");
  });
  createEffect(
    on(
      translationPrefsKey,
      () => {
        const ctrl = controller;
        if (!ctrl) return;
        void ctrl.applyTranslationPrefs(effectivePrefs(), fonts());
      },
      { defer: true },
    ),
  );

  // -------------------------------------------------------------------------
  // Lane 4 effect: layout flow / column count only
  // -------------------------------------------------------------------------
  const layoutPrefsKey = createMemo(() => {
    const p = effectivePrefs();
    return `${p.flow}|${p.columns}`;
  });
  createEffect(
    on(
      layoutPrefsKey,
      () => {
        const ctrl = controller;
        if (!ctrl) return;
        setScrolledNearEnd(false);
        void ctrl.applyLayoutPrefs(effectivePrefs(), getViewportWidth());
      },
      { defer: true },
    ),
  );

  return (
    <div
      data-theme={prefsStore.prefs().theme}
      class="fixed inset-0 flex flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--ink-primary)] select-none"
    >
      <div
        ref={viewportRef}
        class={`relative flex-1 overflow-hidden ${
          activeSheet() === "settings" ? "md:mr-[360px]" : ""
        }`}
      />

      <Show when={loading() && !error()}>
        <div class="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--bg-canvas)]">
          <span class="text-[11px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
            正在载入…
          </span>
        </div>
      </Show>

      <Show when={error()}>
        {(message) => (
          <div
            class="absolute inset-0 z-30 flex items-center justify-center bg-[var(--bg-canvas)] px-6"
            role="alert"
          >
            <div class="max-w-[420px] text-center">
              <div class="editorial-title text-[16px] font-medium text-[var(--ink-primary)]">
                无法打开这本书
              </div>
              <div class="mt-2 break-words text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                {message()}
              </div>
              <div class="mt-5 flex items-center justify-center gap-4 text-[12px]">
                <button
                  type="button"
                  onClick={() => void runOpenBook(bookKey(), volumeParam())}
                  class="px-2 py-1 text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                >
                  重试
                </button>
                <A
                  href={`/books/${encodeURIComponent(bookKey())}`}
                  class="px-2 py-1 text-[var(--ink-secondary)] underline-offset-4 transition-colors hover:text-[var(--ink-primary)] hover:underline"
                >
                  返回书籍详情
                </A>
              </div>
            </div>
          </div>
        )}
      </Show>

      <ReaderTopBar
        visible={chromeVisible()}
        insetRight={activeSheet() === "settings"}
        bookKey={bookKey()}
        title={manifest()?.title ?? ""}
        subtitle={chapterLabel()}
        isMultiLang={isMultiLang()}
        translationPreset={translationPreset()}
        isFullscreen={isFullscreen()}
        onCycleTranslation={cycleTranslation}
        onOpenToc={() => toggleSheet("toc")}
        onOpenSearch={() => setActiveSheet("search")}
        onOpenSettings={() => toggleSheet("settings")}
        onToggleFullscreen={() => void handleToggleFullscreen()}
      />

      <ReaderBottomBar
        visible={chromeVisible()}
        insetRight={activeSheet() === "settings"}
        sectionIndex={currentSectionIndex()}
        sectionCount={sectionCount()}
        fraction={currentFraction()}
        chapterLabel={chapterLabel()}
        hasPrevSection={hasPrevSection()}
        hasNextSection={hasNextSection()}
        adjacentVolumes={manifest()?.adjacentVolumes ?? null}
        undoJump={undoJump()}
        ticks={rangeTicks()}
        rawTicks={rawRangeTicks()}
        onPrevSection={goPrevSection}
        onNextSection={goNextSection}
        onScrubFraction={handleScrubFraction}
        onNavigateVolume={handleSelectVolume}
        onUndoJump={handleUndoJump}
      />

      <ScrolledEndCard
        visible={scrolledNearEnd() && effectivePrefs().flow === "scrolled" &&
          bookReady() && !chromeVisible() && activeSheet() === null}
        hasNextSection={hasNextSection()}
        nextSectionTitle={nextSectionTitle()}
        nextVolume={manifest()?.adjacentVolumes?.next ?? null}
        bookKey={bookKey()}
        onNextSection={goNextSection}
        onNextVolume={handleSelectVolume}
      />

      <Show
        when={prefs().showAmbientFooter && !chromeVisible() &&
          activeSheet() === null && bookReady() &&
          !(scrolledNearEnd() && effectivePrefs().flow === "scrolled")}
      >
        <div
          class="pointer-events-none fixed bottom-0 left-0 right-0 z-20 flex h-[26px] items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 text-[10px] text-[var(--ink-muted)] sm:px-4"
          aria-hidden="true"
        >
          <span class="min-w-0 truncate">{ambientLabel()}</span>
          <span class="shrink-0 tabular-nums">
            {Math.round(clamp01(currentFraction()) * 100)}%
          </span>
        </div>
      </Show>

      <Show when={fullscreenNotice()}>
        {(message) => (
          <div
            class="pointer-events-none fixed bottom-[calc(env(safe-area-inset-bottom)+18px)] left-1/2 z-50 max-w-[calc(100vw-32px)] -translate-x-1/2 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-center font-sans text-[12px] leading-snug text-[var(--ink-secondary)] shadow-[0_6px_18px_rgba(0,0,0,0.12)]"
            role="status"
            aria-live="polite"
          >
            {message()}
          </div>
        )}
      </Show>

      <SettingsSheet
        open={activeSheet() === "settings"}
        onClose={() => setActiveSheet(null)}
        isMultiLang={isMultiLang()}
      />
      <TocSheet
        open={activeSheet() === "toc"}
        onClose={() => setActiveSheet(null)}
        items={tocItems()}
        currentSectionIndex={currentSectionIndex()}
        volumes={bookDetail()?.wenkuVolumes}
        currentVolumeKey={manifest()?.volumeKey ?? null}
        onSelectSection={handleSelectSection}
        onSelectVolume={handleSelectVolume}
      />
      <SearchSheet
        open={activeSheet() === "search"}
        onClose={() => setActiveSheet(null)}
        bookKey={bookKey()}
        currentVolumeKey={manifest()?.volumeKey ?? null}
        isMultiLang={isMultiLang()}
        onSelectHit={handleSelectSearchHit}
      />
    </div>
  );
}

export default ReaderPage;
