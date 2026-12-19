// Write.as editorial book detail page: borderless hero, kind-specific TOC /
// volume / local metadata editors, and calm sync + local folder controls.

import { A, useNavigate, useParams } from "@solidjs/router";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Trash2,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import type {
  BookDetailDto,
  BookVolumeGroupDto,
  SyncMode,
  WebTocEntryDto,
  WenkuVolumeDto,
} from "@shared/api.ts";
import type {
  TxtSplitConfig,
  TxtSplitPreset,
  WenkuVolumeTocEntry,
} from "@shared/models.ts";
import { api } from "../lib/api_client.ts";
import { useLibraryStore } from "../stores/library.ts";
import { useSyncStore } from "../stores/sync.ts";
import { FolderTagEditor } from "../components/book/FolderTagEditor.tsx";
import { TypographicCover } from "../components/book/TypographicCover.tsx";

const SYNC_MODE_LABELS: Record<SyncMode, string> = {
  delta: "增量同步",
  check_retranslations: "检查重译",
  force_full: "强制全量",
};

const ENCODING_OPTIONS = [
  { value: "auto", label: "自动检测" },
  { value: "utf-8", label: "UTF-8" },
  { value: "utf-16le", label: "UTF-16 LE" },
  { value: "utf-16be", label: "UTF-16 BE" },
  { value: "gb18030", label: "GB18030" },
  { value: "gbk", label: "GBK" },
  { value: "big5", label: "Big5" },
  { value: "shift_jis", label: "Shift_JIS" },
  { value: "euc-jp", label: "EUC-JP" },
  { value: "iso-2022-jp", label: "ISO-2022-JP" },
  { value: "windows-1252", label: "Windows-1252" },
] as const;

type TocFilter = "all" | "downloaded" | "translated";

const TOC_FILTERS: ReadonlyArray<{ value: TocFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "downloaded", label: "已下载" },
  { value: "translated", label: "有译文" },
];

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

function authorsOf(d: BookDetailDto): string[] {
  return (d.authors ?? []).map((name) => (name ?? "").trim()).filter(Boolean);
}

function primaryTitle(d: BookDetailDto): string {
  return d.title || d.titleJp || d.titleZh || "";
}

function secondaryTitles(d: BookDetailDto): string[] {
  const primary = primaryTitle(d).trim();
  const out: string[] = [];
  for (const candidate of [d.titleJp, d.titleZh]) {
    const text = (candidate ?? "").trim();
    if (text && text !== primary && !out.includes(text)) out.push(text);
  }
  return out;
}

function kindMicroLabel(d: BookDetailDto): string {
  if (d.kind === "web") {
    return d.providerId ? `WEB · ${d.providerId}` : "WEB";
  }
  if (d.kind === "wenku") return "WENKU";
  const format = d.localFormat ?? d.localMeta?.format ?? null;
  return format ? `LOCAL · ${format.toUpperCase()}` : "LOCAL";
}

function statusLabel(d: BookDetailDto): string {
  if (d.kind === "web") {
    return [d.statusType, d.level].filter((part) =>
      typeof part === "string" && part.trim().length > 0
    ).join(" · ");
  }
  if (d.kind === "wenku") return (d.level ?? "").trim();
  const meta = d.localMeta;
  if (!meta) return "";
  return `${meta.format.toUpperCase()} · ${meta.language.toUpperCase()}`;
}

function progressLabelOf(d: BookDetailDto): string | null {
  const label = d.progress?.displayLabel || d.progressLabel || "";
  return label.trim().length > 0 ? label.trim() : null;
}

function hasReadProgress(d: BookDetailDto): boolean {
  return d.progress !== null || d.progressFraction > 0 ||
    progressLabelOf(d) !== null;
}

function currentChapterId(d: BookDetailDto): string | null {
  return d.progress?.chapterId ?? null;
}

function isCurrentChapter(d: BookDetailDto, entry: WebTocEntryDto): boolean {
  const progress = d.progress;
  if (!progress) return false;
  if (entry.chapterId && progress.chapterId) {
    return entry.chapterId === progress.chapterId;
  }
  if (entry.sectionIndex !== null && progress.sectionIndex !== null) {
    return entry.sectionIndex === progress.sectionIndex &&
      (!progress.chapterId || !entry.chapterId);
  }
  return false;
}

function splitAuthors(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[\/／\n,，、;；]+/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function splitTags(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，、\n;；]+/)) {
    const value = part.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Web TOC chapter rows & volume groups
// ---------------------------------------------------------------------------

function webChapterNumber(entry: WebTocEntryDto): string {
  const number = (entry.sectionIndex ?? entry.tocIndex) + 1;
  return String(number).padStart(3, "0");
}

function webChapterInner(entry: WebTocEntryDto) {
  return (
    <>
      <span class="w-10 shrink-0 text-right text-[11px] tabular-nums text-[var(--ink-muted)]">
        {webChapterNumber(entry)}
      </span>
      <span class="min-w-0 flex-1">
        <span class="block truncate text-[var(--ink-primary)]">
          {entry.titleZh || entry.titleJp ||
            `第 ${(entry.sectionIndex ?? entry.tocIndex) + 1} 节`}
        </span>
        <Show
          when={entry.titleZh && entry.titleJp &&
            entry.titleZh !== entry.titleJp}
        >
          <span class="block truncate text-[11px] text-[var(--ink-muted)]">
            {entry.titleJp}
          </span>
        </Show>
      </span>
      <span class="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
        <Show
          when={entry.downloaded}
          fallback={
            <span class="text-[var(--ink-muted)]">未下载</span>
          }
        >
          <Show when={entry.hasSakura}>
            <span
              style={{ color: "var(--ink-sakura)" }}
              title="含 Sakura 译文"
            >
              S
            </span>
          </Show>
          <Show when={entry.hasGpt}>
            <span style={{ color: "var(--ink-gpt)" }} title="含 GPT 译文">
              G
            </span>
          </Show>
          <Show when={entry.hasJp}>
            <span class="text-[var(--ink-muted)]" title="含日文原文">
              原
            </span>
          </Show>
        </Show>
      </span>
    </>
  );
}

function isWebEntryCurrent(
  entry: WebTocEntryDto,
  chapterId: string | null,
  sectionIndex: number | null,
): boolean {
  if (chapterId && entry.chapterId) {
    return entry.chapterId === chapterId;
  }
  if (entry.sectionIndex !== null && sectionIndex !== null) {
    return entry.sectionIndex === sectionIndex &&
      (!chapterId || !entry.chapterId);
  }
  return false;
}

function WebChapterRow(props: {
  entry: WebTocEntryDto;
  href: string | null;
  current: boolean;
}) {
  const rowClass = () =>
    `flex items-center gap-3 border-b border-l-2 border-[var(--border-hairline)] px-2 py-2.5 text-[12px] transition-colors ${
      props.current
        ? "border-l-[var(--ink-primary)] bg-[var(--bg-surface)]"
        : "border-l-transparent hover:bg-[var(--bg-surface)]"
    } ${props.entry.downloaded ? "" : "opacity-55"}`;

  return (
    <Show
      when={props.entry.downloaded && props.href}
      fallback={
        <div class={rowClass()}>{webChapterInner(props.entry)}</div>
      }
    >
      <A
        href={props.href ?? "#"}
        class={rowClass()}
        aria-current={props.current ? "true" : undefined}
      >
        {webChapterInner(props.entry)}
      </A>
    </Show>
  );
}

function WebVolumeGroup(props: {
  volume: BookVolumeGroupDto;
  chapters: WebTocEntryDto[];
  defaultOpen: boolean;
  currentChapterId: string | null;
  currentSectionIndex: number | null;
  readHref: (sectionIndex: number, chapterId?: string | null) => string;
}) {
  const [open, setOpen] = createSignal(props.defaultOpen);
  const [coverFailed, setCoverFailed] = createSignal(false);

  const volume = () => props.volume;
  const headline = () =>
    (volume().titleZh || "").trim() || volume().title || volume().volumeKey;
  const secondaryTitle = () => {
    const title = (volume().title ?? "").trim();
    return title && title !== headline() ? title : null;
  };
  const firstDownloaded = () =>
    props.chapters.find((entry) =>
      entry.downloaded && entry.sectionIndex !== null
    ) ?? null;
  const isCurrent = (entry: WebTocEntryDto) =>
    isWebEntryCurrent(
      entry,
      props.currentChapterId,
      props.currentSectionIndex,
    );

  return (
    <li class="border-b border-[var(--border-hairline)] last:border-b-0">
      <div class="flex items-start gap-3 py-3">
        <Show
          when={volume().hasCover && volume().coverUrl && !coverFailed()}
        >
          <div class="aspect-[2/3] h-[60px] w-[40px] shrink-0 overflow-hidden bg-[var(--bg-surface)]">
            <img
              src={volume().coverUrl ?? ""}
              alt=""
              loading="lazy"
              decoding="async"
              class="h-full w-full object-cover"
              onError={() => setCoverFailed(true)}
            />
          </div>
        </Show>

        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
            <div class="min-w-0">
              <h3 class="editorial-title text-[14px] font-medium text-[var(--ink-primary)]">
                {headline()}
              </h3>
              <Show when={secondaryTitle()}>
                {(title) => (
                  <p class="mt-0.5 text-[11px] text-[var(--ink-secondary)]">
                    {title()}
                  </p>
                )}
              </Show>
            </div>
            <button
              type="button"
              onClick={() => setOpen(!open())}
              aria-expanded={open()}
              class="inline-flex shrink-0 items-center gap-1 px-1.5 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
            >
              <span>{open() ? "收起" : "展开"}</span>
              <Show
                when={open()}
                fallback={
                  <ChevronDown
                    size={13}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                }
              >
                <ChevronUp
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </Show>
            </button>
          </div>

          <div class="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] tabular-nums text-[var(--ink-muted)]">
            <span>
              {volume().downloadedCount}/{volume().chapterCount} 章
            </span>
            <span style={{ color: "var(--ink-sakura)" }}>
              Sakura {volume().sakuraCount}
            </span>
            <span style={{ color: "var(--ink-gpt)" }}>
              GPT {volume().gptCount}
            </span>
          </div>

          <Show when={firstDownloaded()}>
            {(entry) => (
              <div class="mt-2">
                <A
                  href={props.readHref(
                    entry().sectionIndex ?? 0,
                    entry().chapterId,
                  )}
                  class="inline-flex items-center gap-1 bg-[var(--ink-primary)] px-2.5 py-1 text-[11px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85"
                >
                  <BookOpen
                    size={13}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                  <span>阅读此卷</span>
                </A>
              </div>
            )}
          </Show>
        </div>
      </div>

      <Show when={open()}>
        <div class="mb-2 border-l border-[var(--border-hairline)] pl-2 sm:ml-12 sm:pl-3">
          <Show
            when={props.chapters.length > 0}
            fallback={
              <p class="py-2 text-[11px] text-[var(--ink-muted)]">
                本卷暂无章节
              </p>
            }
          >
            <div class="flex flex-col">
              <For each={props.chapters}>
                {(entry) => (
                  <WebChapterRow
                    entry={entry}
                    current={isCurrent(entry)}
                    href={entry.downloaded && entry.sectionIndex !== null
                      ? props.readHref(entry.sectionIndex, entry.chapterId)
                      : null}
                  />
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Wenku volume rows (cover fallback + expandable TOC)
// ---------------------------------------------------------------------------

function WenkuTocTree(props: {
  entry: WenkuVolumeTocEntry;
  depth: number;
}) {
  return (
    <li>
      <div
        class="py-0.5 text-[12px] text-[var(--ink-secondary)]"
        style={{ "padding-left": `${props.depth * 12}px` }}
      >
        {props.entry.title}
      </div>
      <Show when={(props.entry.subitems ?? []).length > 0}>
        <ul>
          <For each={props.entry.subitems ?? []}>
            {(sub) => <WenkuTocTree entry={sub} depth={props.depth + 1} />}
          </For>
        </ul>
      </Show>
    </li>
  );
}

function WenkuVolumeRow(props: {
  bookKey: string;
  bookTitle: string;
  authors: string[];
  volume: WenkuVolumeDto;
}) {
  const [coverFailed, setCoverFailed] = createSignal(false);
  const [tocOpen, setTocOpen] = createSignal(false);
  const volume = () => props.volume;
  const headline = () =>
    (volume().titleZh || volume().title || "").trim() || volume().volumeKey;
  const secondaryTitle = () => {
    const title = (volume().title ?? "").trim();
    return title && title !== headline() ? title : null;
  };
  const chapterCount = () => {
    const raw = (volume() as WenkuVolumeDto & { chapterCount?: number })
      .chapterCount;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    return volume().totalCount;
  };
  const readHref = () =>
    `/read/${encodeURIComponent(props.bookKey)}?volume=${
      encodeURIComponent(volume().volumeKey)
    }`;

  return (
    <li class="flex flex-col gap-3 border-b border-[var(--border-hairline)] py-4 sm:flex-row sm:items-start sm:gap-4">
      <div class="aspect-[2/3] h-[84px] w-[56px] shrink-0 overflow-hidden bg-[var(--bg-surface)]">
        <Show
          when={volume().coverUrl && !coverFailed()}
          fallback={
            <TypographicCover
              bookKey={props.bookKey}
              title={volume().titleZh || volume().title || props.bookTitle}
              authors={props.authors}
              kind="wenku"
              compact
              decorative
            />
          }
        >
          <img
            src={volume().coverUrl ?? ""}
            alt=""
            loading="lazy"
            decoding="async"
            class="h-full w-full object-cover"
            onError={() => setCoverFailed(true)}
          />
        </Show>
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h3 class="editorial-title text-[15px] font-medium text-[var(--ink-primary)]">
            {headline()}
          </h3>
          <span class="bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
            {volume().format.toUpperCase()}
          </span>
        </div>
        <Show when={secondaryTitle()}>
          {(title) => (
            <p class="mt-0.5 text-[12px] text-[var(--ink-secondary)]">
              {title()}
            </p>
          )}
        </Show>
        <p class="mt-1.5 text-[11px] tabular-nums text-[var(--ink-muted)]">
          {chapterCount()} 章 · Sakura {volume().sakuraCount}/{volume().totalCount}
          {" · "}GPT {volume().gptCount}/{volume().totalCount}
          {" · "}rev {volume().mergeRev}
        </p>

        <div class="mt-2 flex flex-wrap items-center gap-2.5 text-[12px]">
          <Show when={volume().status === "ready"}>
            <A
              href={readHref()}
              class="inline-flex items-center gap-1 bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85"
            >
              <BookOpen
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>阅读此卷</span>
            </A>
            <button
              type="button"
              onClick={() => setTocOpen(!tocOpen())}
              aria-expanded={tocOpen()}
              class="inline-flex items-center gap-1 px-1.5 py-1 text-[12px] text-[var(--ink-secondary)] underline-offset-4 transition-colors hover:text-[var(--ink-primary)] hover:underline"
            >
              <Show
                when={tocOpen()}
                fallback={
                  <ChevronDown
                    size={13}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                }
              >
                <ChevronUp
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </Show>
              <span>目录 ({volume().toc.length})</span>
            </button>
          </Show>
          <Show when={volume().status === "untranslated_remote_only"}>
            <span class="text-[12px] text-[var(--ink-muted)]">
              远端暂无 GPT / Sakura 译文（未下载）
            </span>
          </Show>
          <Show when={volume().status === "pending"}>
            <span class="text-[12px] text-[var(--ink-muted)]">等待同步</span>
          </Show>
        </div>

        <Show when={volume().status === "ready" && tocOpen()}>
          <div class="mt-3 border-l border-[var(--border-hairline)] pl-3">
            <Show
              when={volume().toc.length > 0}
              fallback={
                <p class="text-[11px] text-[var(--ink-muted)]">
                  本卷暂无目录条目
                </p>
              }
            >
              <ul class="flex flex-col gap-1">
                <For each={volume().toc}>
                  {(entry) => <WenkuTocTree entry={entry} depth={0} />}
                </For>
              </ul>
            </Show>
          </div>
        </Show>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// BookDetailPage
// ---------------------------------------------------------------------------

export function BookDetailPage() {
  const params = useParams();
  const navigate = useNavigate();
  const library = useLibraryStore();
  const syncStore = useSyncStore();

  const bookKey = () => {
    try {
      return decodeURIComponent(params.bookKey ?? "");
    } catch {
      return params.bookKey ?? "";
    }
  };

  const [detail, setDetail] = createSignal<BookDetailDto | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [coverFailed, setCoverFailed] = createSignal(false);

  const [syncMode, setSyncMode] = createSignal<SyncMode>("delta");
  const [bookSyncing, setBookSyncing] = createSignal(false);
  const [bookSyncFeedback, setBookSyncFeedback] = createSignal<string | null>(
    null,
  );
  const [bookSyncError, setBookSyncError] = createSignal<string | null>(null);
  const [autoSyncBusy, setAutoSyncBusy] = createSignal(false);
  const [autoSyncError, setAutoSyncError] = createSignal<string | null>(null);

  const [confirmDelete, setConfirmDelete] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);

  const [jpIntroOverride, setJpIntroOverride] = createSignal<boolean | null>(
    null,
  );

  const [tocQuery, setTocQuery] = createSignal("");
  const [tocFilter, setTocFilter] = createSignal<TocFilter>("all");
  const [tocDesc, setTocDesc] = createSignal(false);

  const [editOpen, setEditOpen] = createSignal(false);
  const [editTitle, setEditTitle] = createSignal("");
  const [editAuthors, setEditAuthors] = createSignal("");
  const [editIntro, setEditIntro] = createSignal("");
  const [editTags, setEditTags] = createSignal("");
  const [editSaving, setEditSaving] = createSignal(false);
  const [editMessage, setEditMessage] = createSignal<string | null>(null);
  const [editError, setEditError] = createSignal<string | null>(null);

  const [resplitOpen, setResplitOpen] = createSignal(false);
  const [encodingChoice, setEncodingChoice] = createSignal("auto");
  const [splitPreset, setSplitPreset] = createSignal<TxtSplitPreset>("auto");
  const [customRegex, setCustomRegex] = createSignal("");
  const [resplitBusy, setResplitBusy] = createSignal(false);
  const [resplitMessage, setResplitMessage] = createSignal<string | null>(null);
  const [resplitError, setResplitError] = createSignal<string | null>(null);

  let detailSeq = 0;
  let unsubscribeBookUpdates: (() => void) | null = null;

  const webToc = () => detail()?.webToc ?? [];
  const wenkuVolumes = () => detail()?.wenkuVolumes ?? [];
  const localMeta = () => detail()?.localMeta ?? null;
  const downloadedWebCount = () =>
    webToc().filter((entry) => !entry.isHeading && entry.downloaded).length;
  const webChapterCount = () =>
    webToc().filter((entry) => !entry.isHeading).length;
  const readyWenkuCount = () =>
    wenkuVolumes().filter((volume) => volume.status === "ready").length;

  const canRead = () => {
    const d = detail();
    if (!d) return false;
    if (d.kind === "wenku") return readyWenkuCount() > 0;
    if (d.kind === "web") return downloadedWebCount() > 0;
    return true;
  };

  const readHref = (d: BookDetailDto) =>
    `/read/${encodeURIComponent(d.bookKey)}`;

  const readSectionHref = (
    sectionIndex: number,
    chapterId?: string | null,
  ) => {
    const params = new URLSearchParams({ section: String(sectionIndex) });
    if (chapterId && chapterId.trim().length > 0) {
      params.set("chapterId", chapterId);
    }
    return `/read/${encodeURIComponent(bookKey())}?${params.toString()}`;
  };

  function statsText(d: BookDetailDto): string {
    if (d.kind === "web") {
      const total = d.remoteTotalCount > 0
        ? d.remoteTotalCount
        : d.localUnitCount;
      return `Sakura ${d.localSakuraCount}/${total} · GPT ${d.localGptCount}/${total}`;
    }
    if (d.kind === "wenku") {
      const total = wenkuVolumes().length || d.remoteTotalCount ||
        d.localUnitCount;
      return `就绪卷 ${readyWenkuCount()}/${total}`;
    }
    const meta = d.localMeta;
    const format = meta?.format ?? d.localFormat ?? "txt";
    if (format === "epub") {
      const chapters = meta?.chapterCount ?? d.localUnitCount;
      return chapters > 0 ? `EPUB · ${chapters} 章` : "EPUB";
    }
    const chapters = meta?.chapterCount ?? d.localUnitCount ??
      d.remoteTotalCount;
    return `${chapters} 章`;
  }

  async function loadDetail(key: string, silent: boolean): Promise<void> {
    const seq = ++detailSeq;
    if (!silent) setLoading(true);
    try {
      const res = await api.getBook(key);
      if (seq !== detailSeq || key !== bookKey()) return;
      setDetail(res);
      setError(null);
    } catch (err) {
      if (seq !== detailSeq || key !== bookKey()) return;
      setError(errorMessage(err));
      if (!silent) setDetail(null);
    } finally {
      if (seq === detailSeq && !silent) setLoading(false);
    }
  }

  async function refreshDetail(): Promise<void> {
    await loadDetail(bookKey(), true);
  }

  async function handleBookSync(d: BookDetailDto): Promise<void> {
    if (bookSyncing()) return;
    setBookSyncing(true);
    setBookSyncError(null);
    setBookSyncFeedback(null);
    try {
      const result = await syncStore.triggerSync({
        scope: "book",
        bookKey: d.bookKey,
        mode: syncMode(),
      });
      setBookSyncFeedback(
        result.status === "started"
          ? "已开始同步"
          : result.status === "queued"
          ? "已加入同步队列"
          : "已有相同同步任务",
      );
    } catch (err) {
      setBookSyncError(errorMessage(err));
    } finally {
      setBookSyncing(false);
    }
  }

  async function handleAutoSyncToggle(checked: boolean): Promise<void> {
    if (autoSyncBusy()) return;
    setAutoSyncBusy(true);
    setAutoSyncError(null);
    try {
      const updated = await api.patchBook(bookKey(), {
        autoSyncEnabled: checked,
      });
      setDetail((prev) =>
        prev ? { ...prev, autoSyncEnabled: updated.autoSyncEnabled } : prev
      );
    } catch (err) {
      setAutoSyncError(errorMessage(err));
      // Re-sync the controlled checkbox with the unchanged server state.
      setDetail((prev) => (prev ? { ...prev } : prev));
    } finally {
      setAutoSyncBusy(false);
    }
  }

  async function handleDelete(d: BookDetailDto): Promise<void> {
    if (deleting()) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await library.deleteBook(d.bookKey);
      setDeleting(false);
      navigate("/");
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeleting(false);
    }
  }

  function filteredWebToc(): WebTocEntryDto[] {
    const query = tocQuery().trim().toLowerCase();
    const filter = tocFilter();
    const filtering = query.length > 0 || filter !== "all";
    let list = webToc().filter((entry) => {
      if (entry.isHeading) return !filtering;
      if (query.length > 0) {
        const haystack =
          `${entry.titleZh ?? ""} ${entry.titleJp ?? ""} ${
            entry.chapterId ?? ""
          }`.toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      if (filter === "downloaded" && !entry.downloaded) return false;
      if (filter === "translated" && !(entry.hasGpt || entry.hasSakura)) {
        return false;
      }
      return true;
    });
    if (tocDesc()) list = [...list].reverse();
    return list;
  }

  const webVolumes = () => detail()?.webVolumes ?? [];

  function webVolumeChapters(volume: BookVolumeGroupDto): WebTocEntryDto[] {
    return webToc().filter((entry) =>
      !entry.isHeading &&
      entry.tocIndex >= volume.startTocIndex &&
      entry.tocIndex <= volume.endTocIndex
    );
  }

  function ungroupedWebChapters(): WebTocEntryDto[] {
    const volumes = webVolumes();
    if (volumes.length === 0) return [];
    return webToc().filter((entry) => {
      if (entry.isHeading) return false;
      return !volumes.some((volume) =>
        entry.tocIndex >= volume.startTocIndex &&
        entry.tocIndex <= volume.endTocIndex
      );
    });
  }

  function volumeHasCurrentProgress(volume: BookVolumeGroupDto): boolean {
    const d = detail();
    if (!d) return false;
    return webToc().some((entry) =>
      !entry.isHeading &&
      entry.tocIndex >= volume.startTocIndex &&
      entry.tocIndex <= volume.endTocIndex &&
      isCurrentChapter(d, entry)
    );
  }

  function isWebVolumeOpenByDefault(
    volume: BookVolumeGroupDto,
    index: number,
  ): boolean {
    if (webVolumes().length <= 6) return true;
    if (index < 3) return true;
    return volumeHasCurrentProgress(volume);
  }

  async function saveLocalEdit(event: Event): Promise<void> {
    event.preventDefault();
    const d = detail();
    if (!d || editSaving()) return;
    const title = editTitle().trim();
    if (!title) {
      setEditError("书名不能为空");
      setEditMessage(null);
      return;
    }
    setEditSaving(true);
    setEditError(null);
    setEditMessage(null);
    try {
      await api.patchBook(d.bookKey, {
        title,
        authors: splitAuthors(editAuthors()),
        introduction: editIntro(),
        tags: splitTags(editTags()),
      });
      await refreshDetail();
      setEditMessage("已保存");
    } catch (err) {
      setEditError(errorMessage(err));
    } finally {
      setEditSaving(false);
    }
  }

  async function applyResplit(): Promise<void> {
    const d = detail();
    if (!d || resplitBusy()) return;
    if (splitPreset() === "custom" && !customRegex().trim()) {
      setResplitError("请填写自定义章节正则表达式");
      setResplitMessage(null);
      return;
    }
    setResplitBusy(true);
    setResplitError(null);
    setResplitMessage(null);
    try {
      const existingFallback = d.localMeta?.txtSplitConfig?.fallbackChars ??
        12000;
      const splitConfig: TxtSplitConfig = {
        preset: splitPreset(),
        customRegex: splitPreset() === "custom"
          ? (customRegex().trim() || null)
          : null,
        fallbackChars: existingFallback,
      };
      await api.patchBook(d.bookKey, {
        encodingOverride: encodingChoice() === "auto"
          ? null
          : encodingChoice(),
        txtSplitConfig: splitConfig,
      });
      await refreshDetail();
      setResplitMessage("已应用并重建章节");
    } catch (err) {
      setResplitError(errorMessage(err));
    } finally {
      setResplitBusy(false);
    }
  }

  // Reactively fetch whenever the route bookKey changes.
  createEffect(
    on(bookKey, (key) => {
      detailSeq++;
      setDetail(null);
      setError(null);
      setCoverFailed(false);
      setLoading(true);
      void loadDetail(key, false);
    }),
  );

  createEffect(
    on(
      () => detail()?.coverEtag ?? "",
      () => {
        setCoverFailed(false);
      },
    ),
  );

  // Reset per-book UI state and hydrate local edit forms when detail arrives.
  createEffect(
    on(
      () => detail()?.bookKey ?? "",
      () => {
        const d = detail();
        setSyncMode("delta");
        setBookSyncFeedback(null);
        setBookSyncError(null);
        setAutoSyncError(null);
        setConfirmDelete(false);
        setDeleteError(null);
        setJpIntroOverride(null);
        setTocQuery("");
        setTocFilter("all");
        setTocDesc(false);
        setEditOpen(false);
        setEditMessage(null);
        setEditError(null);
        setResplitOpen(false);
        setResplitMessage(null);
        setResplitError(null);
        if (d) {
          setEditTitle(d.title ?? "");
          setEditAuthors(authorsOf(d).join(" / "));
          setEditIntro(d.introduction ?? "");
          setEditTags((d.keywords ?? []).join(", "));
          const meta = d.localMeta;
          setEncodingChoice(meta?.encodingOverride ?? "auto");
          setSplitPreset(meta?.txtSplitConfig?.preset ?? "auto");
          setCustomRegex(meta?.txtSplitConfig?.customRegex ?? "");
        }
      },
    ),
  );

  onMount(() => {
    unsubscribeBookUpdates = syncStore.onBookUpdated((event) => {
      if (event.type === "sync.book_updated") {
        if (event.bookKey === bookKey()) {
          void loadDetail(bookKey(), true);
        }
      } else if (event.type === "rebuild.completed") {
        void loadDetail(bookKey(), true);
      }
    });
  });

  onCleanup(() => {
    detailSeq++;
    unsubscribeBookUpdates?.();
    unsubscribeBookUpdates = null;
  });

  return (
    <div class="mx-auto max-w-[1080px] px-4 py-6 sm:px-6 sm:py-8">
      <div class="pb-5">
        <A
          href="/"
          class="inline-flex items-center gap-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
        >
          <ArrowLeft
            size={13}
            strokeWidth={1.5}
            class="shrink-0"
            aria-hidden="true"
          />
          <span>返回书库</span>
        </A>
      </div>

      <Show when={loading() && !detail()}>
        <div class="py-20 text-center text-[13px] text-[var(--ink-muted)]">
          正在载入书籍…
        </div>
      </Show>

      <Show when={!loading() && error() && !detail()}>
        {(message) => (
          <div class="flex flex-col items-center gap-4 py-20 text-center">
            <div class="editorial-title text-[20px] font-medium text-[var(--ink-primary)]">
              无法载入书籍
            </div>
            <p
              class="max-w-[420px] text-[13px] leading-relaxed text-[var(--ink-muted)]"
              role="alert"
            >
              {message()}
            </p>
            <div class="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setLoading(true);
                  void loadDetail(bookKey(), false);
                }}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>重试</span>
              </button>
              <A
                href="/"
                class="px-3.5 py-2 text-[12px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
              >
                返回书库
              </A>
            </div>
          </div>
        )}
      </Show>

      <Show when={detail()}>
        {(d) => {
          const jpIntro = () => (d().introductionJp ?? "").trim();
          const mainIntro = () => (d().introduction ?? "").trim();
          const showJpIntro = () =>
            jpIntroOverride() ?? (d().kind === "web" && mainIntro().length === 0);
          const keywords = () =>
            (d().keywords ?? []).map((k) => (k ?? "").trim()).filter(Boolean);
          const attentions = () =>
            (d().attentions ?? []).map((a) => (a ?? "").trim()).filter(Boolean);
          const localToc = () => localMeta()?.toc ?? [];

          return (
            <>
              <Show when={error()}>
                {(message) => (
                  <div
                    class="mb-4 flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
                    style={{ color: "var(--ink-sakura)" }}
                    role="alert"
                  >
                    <span class="min-w-0 break-words">刷新失败：{message()}</span>
                    <button
                      type="button"
                      onClick={() => void refreshDetail()}
                      class="inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[12px] text-[var(--ink-primary)] underline underline-offset-4"
                    >
                      <RefreshCw
                        size={12}
                        strokeWidth={1.5}
                        class="shrink-0"
                        aria-hidden="true"
                      />
                      <span>重试</span>
                    </button>
                  </div>
                )}
              </Show>

              <div class="flex flex-col gap-6 border-b border-[var(--border-hairline)] pb-8 sm:flex-row sm:items-start sm:gap-8">
                <div class="aspect-[2/3] w-[132px] shrink-0 self-start overflow-hidden bg-[var(--bg-surface)] sm:w-[172px]">
                  <Show
                    when={d().hasCover && !coverFailed()}
                    fallback={
                      <TypographicCover
                        bookKey={d().bookKey}
                        title={d().title || primaryTitle(d())}
                        authors={authorsOf(d())}
                        kind={d().kind}
                        localFormat={d().localFormat}
                        decorative
                      />
                    }
                  >
                    <img
                      src={api.coverUrl(d().bookKey, { etag: d().coverEtag })}
                      alt={`${primaryTitle(d())} 封面`}
                      class="h-full w-full object-cover"
                      onError={() => setCoverFailed(true)}
                    />
                  </Show>
                </div>

                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] uppercase tracking-[0.14em] text-[var(--ink-muted)]">
                    <span>{kindMicroLabel(d())}</span>
                    <Show when={statusLabel(d()).length > 0}>
                      <span aria-hidden="true">·</span>
                      <span class="text-[11px] normal-case tracking-normal text-[var(--ink-secondary)]">
                        {statusLabel(d())}
                      </span>
                    </Show>
                    <Show when={d().kind !== "local" && d().autoSyncEnabled}>
                      <span aria-hidden="true">·</span>
                      <span class="text-[11px] normal-case tracking-normal text-[var(--ink-muted)]">
                        自动追更中
                      </span>
                    </Show>
                  </div>

                  <h1 class="editorial-title mt-2 text-[24px] font-medium text-[var(--ink-primary)] sm:text-[30px]">
                    {primaryTitle(d())}
                  </h1>
                  <For each={secondaryTitles(d())}>
                    {(subtitle) => (
                      <p class="editorial-title mt-1 text-[14px] text-[var(--ink-secondary)] sm:text-[15px]">
                        {subtitle}
                      </p>
                    )}
                  </For>

                  <div class="mt-3 flex flex-col gap-1 text-[12px] text-[var(--ink-secondary)]">
                    <Show when={authorsOf(d()).length > 0}>
                      <p>{authorsOf(d()).join(" / ")}</p>
                    </Show>
                    <Show
                      when={d().kind === "wenku" &&
                        (d().artists ?? []).length > 0}
                    >
                      <p class="text-[var(--ink-muted)]">
                        画师：{(d().artists ?? []).join(" / ")}
                      </p>
                    </Show>
                    <Show
                      when={d().kind === "wenku" &&
                        (d().publisher || d().imprint)}
                    >
                      <p class="text-[var(--ink-muted)]">
                        {[d().publisher, d().imprint].filter(Boolean).join(
                          " · ",
                        )}
                      </p>
                    </Show>
                  </div>

                  <div class="mt-3 text-[12px] tabular-nums text-[var(--ink-secondary)]">
                    {statsText(d())}
                  </div>

                  <div class="mt-5 flex flex-wrap items-center gap-2.5">
                    <Show
                      when={canRead()}
                      fallback={
                        <button
                          type="button"
                          disabled
                          class="inline-flex items-center gap-1.5 bg-[var(--ink-primary)] px-4 py-2 text-[13px] text-[var(--bg-canvas)] opacity-40"
                        >
                          <BookOpen
                            size={14}
                            strokeWidth={1.5}
                            class="shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            {hasReadProgress(d()) ? "继续阅读" : "开始阅读"}
                          </span>
                        </button>
                      }
                    >
                      <A
                        href={readHref(d())}
                        class="inline-flex items-center gap-1.5 bg-[var(--ink-primary)] px-4 py-2 text-[13px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85"
                      >
                        <BookOpen
                          size={14}
                          strokeWidth={1.5}
                          class="shrink-0"
                          aria-hidden="true"
                        />
                        <span>
                          {hasReadProgress(d()) ? "继续阅读" : "开始阅读"}
                        </span>
                      </A>
                    </Show>
                    <Show when={progressLabelOf(d())}>
                      {(label) => (
                        <span class="text-[12px] tabular-nums text-[var(--ink-muted)]">
                          {label()}
                        </span>
                      )}
                    </Show>
                    <Show when={!canRead()}>
                      <span class="text-[12px] text-[var(--ink-muted)]">
                        {d().kind === "wenku"
                          ? "尚无已就绪文库卷，请先同步"
                          : "尚无已下载章节，请先同步"}
                      </span>
                    </Show>
                  </div>

                  <Show when={d().kind === "web" || d().kind === "wenku"}>
                    <div class="mt-5 flex flex-col gap-3 border-t border-[var(--border-hairline)] pt-4">
                      <div class="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleBookSync(d())}
                          disabled={bookSyncing()}
                          class="inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                        >
                          <RefreshCw
                            size={13}
                            strokeWidth={1.5}
                            class="shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            {bookSyncing()
                              ? "同步中…"
                              : SYNC_MODE_LABELS[syncMode()]}
                          </span>
                        </button>
                        <select
                          value={syncMode()}
                          onChange={(event) =>
                            setSyncMode(event.currentTarget.value as SyncMode)}
                          aria-label="同步模式"
                          class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                        >
                          <option value="delta">增量同步</option>
                          <option value="check_retranslations">检查重译</option>
                          <option value="force_full">强制全量</option>
                        </select>
                        <Show when={bookSyncFeedback()}>
                          {(message) => (
                            <span class="text-[11px] text-[var(--ink-muted)]">
                              {message()}
                            </span>
                          )}
                        </Show>
                      </div>
                      <Show when={bookSyncError()}>
                        {(message) => (
                          <div
                            class="text-[11px]"
                            style={{ color: "var(--ink-sakura)" }}
                            role="alert"
                          >
                            {message()}
                          </div>
                        )}
                      </Show>

                      <div class="flex flex-col gap-1">
                        <label class="inline-flex items-center gap-2 text-[12px] text-[var(--ink-primary)]">
                          <input
                            type="checkbox"
                            checked={d().autoSyncEnabled}
                            disabled={autoSyncBusy()}
                            onChange={(event) =>
                              void handleAutoSyncToggle(
                                event.currentTarget.checked,
                              )}
                            style={{ "accent-color": "var(--ink-primary)" }}
                          />
                          <span>自动追更</span>
                          <Show when={autoSyncBusy()}>
                            <span class="text-[11px] text-[var(--ink-muted)]">
                              保存中…
                            </span>
                          </Show>
                        </label>
                        <p class="text-[11px] leading-relaxed text-[var(--ink-muted)]">
                          即使取消远端收藏，也会持续同步新章节与译文
                        </p>
                        <Show when={autoSyncError()}>
                          {(message) => (
                            <span
                              class="text-[11px]"
                              style={{ color: "var(--ink-sakura)" }}
                              role="alert"
                            >
                              {message()}
                            </span>
                          )}
                        </Show>
                      </div>
                    </div>
                  </Show>

                  <div class="mt-4 flex flex-wrap items-center gap-2 text-[12px]">
                    <Show
                      when={confirmDelete()}
                      fallback={
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmDelete(true);
                            setDeleteError(null);
                          }}
                          class="inline-flex items-center gap-1 text-[12px] text-[var(--ink-muted)] underline-offset-4 transition-colors hover:text-[var(--ink-sakura)] hover:underline"
                        >
                          <Trash2
                            size={13}
                            strokeWidth={1.5}
                            class="shrink-0"
                            aria-hidden="true"
                          />
                          <span>删除书籍</span>
                        </button>
                      }
                    >
                      <span class="text-[var(--ink-secondary)]">
                        确认删除本地文件？
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDelete(d())}
                        disabled={deleting()}
                        class="bg-[var(--ink-primary)] px-2.5 py-1 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
                      >
                        {deleting() ? "删除中…" : "确认删除"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDelete(false);
                          setDeleteError(null);
                        }}
                        disabled={deleting()}
                        class="px-2 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                      >
                        取消
                      </button>
                    </Show>
                    <Show when={deleteError()}>
                      {(message) => (
                        <span
                          class="text-[11px]"
                          style={{ color: "var(--ink-sakura)" }}
                          role="alert"
                        >
                          {message()}
                        </span>
                      )}
                    </Show>
                  </div>

                  <div class="mt-5 border-t border-[var(--border-hairline)] pt-4">
                    <div class="mb-2 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                      本地收藏标签
                    </div>
                    <FolderTagEditor
                      bookKey={d().bookKey}
                      selected={d().folders}
                      onSave={async (folders) => {
                        await library.patchBook(d().bookKey, { folders });
                        await refreshDetail();
                      }}
                    />
                    <p class="mt-2 text-[11px] leading-relaxed text-[var(--ink-muted)]">
                      仅首次入库同步线上收藏夹，此后由本地独立管理
                    </p>
                  </div>
                </div>
              </div>

              <Show
                when={mainIntro().length > 0 || jpIntro().length > 0 ||
                  keywords().length > 0 || attentions().length > 0}
              >
                <section class="border-b border-[var(--border-hairline)] py-6">
                  <Show when={mainIntro().length > 0}>
                    <div class="max-w-[720px]">
                      <h2 class="editorial-title mb-3 text-[16px] font-medium text-[var(--ink-primary)]">
                        简介
                      </h2>
                      <p class="whitespace-pre-wrap text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                        {mainIntro()}
                      </p>
                    </div>
                  </Show>

                  <Show when={d().kind === "web" && jpIntro().length > 0}>
                    <div class={mainIntro().length > 0 ? "mt-4 max-w-[720px]" : "max-w-[720px]"}>
                      <Show
                        when={jpIntro() !== mainIntro()}
                        fallback={
                          <Show when={mainIntro().length === 0}>
                            <p class="whitespace-pre-wrap text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                              {jpIntro()}
                            </p>
                          </Show>
                        }
                      >
                        <button
                          type="button"
                          onClick={() => setJpIntroOverride(!showJpIntro())}
                          aria-expanded={showJpIntro()}
                          class="inline-flex items-center gap-1.5 text-[12px] text-[var(--ink-secondary)] underline-offset-4 transition-colors hover:text-[var(--ink-primary)] hover:underline"
                        >
                          <span>
                            {showJpIntro() ? "收起日文原简介" : "日文原简介"}
                          </span>
                          <Show
                            when={showJpIntro()}
                            fallback={
                              <ChevronDown
                                size={13}
                                strokeWidth={1.5}
                                class="shrink-0"
                                aria-hidden="true"
                              />
                            }
                          >
                            <ChevronUp
                              size={13}
                              strokeWidth={1.5}
                              class="shrink-0"
                              aria-hidden="true"
                            />
                          </Show>
                        </button>
                        <Show when={showJpIntro()}>
                          <p class="mt-3 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                            {jpIntro()}
                          </p>
                        </Show>
                      </Show>
                    </div>
                  </Show>

                  <Show when={keywords().length > 0}>
                    <div class="mt-4 flex flex-wrap items-center gap-1.5">
                      <span class="mr-1 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                        关键词
                      </span>
                      <For each={keywords()}>
                        {(keyword) => (
                          <span class="bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                            {keyword}
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>

                  <Show when={attentions().length > 0}>
                    <div class="mt-3 flex flex-wrap items-center gap-1.5">
                      <span class="mr-1 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                        注意
                      </span>
                      <For each={attentions()}>
                        {(attention) => (
                          <span class="bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                            {attention}
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>
                </section>
              </Show>

              <Show when={d().kind === "web"}>
                <section class="border-b border-[var(--border-hairline)] py-6">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
                      目录
                    </h2>
                    <span class="tabular-nums text-[12px] text-[var(--ink-muted)]">
                      {downloadedWebCount()} / {webChapterCount()} 章已下载
                    </span>
                  </div>

                  <div class="mt-3 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={tocQuery()}
                      onInput={(event) =>
                        setTocQuery(event.currentTarget.value)}
                      placeholder="筛选章节…"
                      aria-label="筛选章节"
                      class="h-8 min-w-[180px] flex-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
                    />
                    <div
                      class="inline-flex border border-[var(--border-hairline)]"
                      role="group"
                      aria-label="章节筛选"
                    >
                      <For each={TOC_FILTERS}>
                        {(filter) => (
                          <button
                            type="button"
                            onClick={() => setTocFilter(filter.value)}
                            aria-pressed={tocFilter() === filter.value}
                            class={`h-8 px-2.5 text-[12px] transition-colors ${
                              tocFilter() === filter.value
                                ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                                : "bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                            }`}
                          >
                            {filter.label}
                          </button>
                        )}
                      </For>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTocDesc(!tocDesc())}
                      aria-pressed={tocDesc()}
                      class="inline-flex h-8 items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                    >
                      <span>{tocDesc() ? "倒序" : "正序"}</span>
                      <Show
                        when={tocDesc()}
                        fallback={
                          <ArrowUp
                            size={12}
                            strokeWidth={1.5}
                            class="shrink-0"
                            aria-hidden="true"
                          />
                        }
                      >
                        <ArrowDown
                          size={12}
                          strokeWidth={1.5}
                          class="shrink-0"
                          aria-hidden="true"
                        />
                      </Show>
                    </button>
                  </div>

                  <div class="mt-3">
                    <Show
                      when={webVolumes().length > 0 &&
                        tocQuery().trim().length === 0 &&
                        tocFilter() === "all" &&
                        !tocDesc()}
                      fallback={
                        <Show
                          when={filteredWebToc().length > 0}
                          fallback={
                            <div class="py-8 text-center text-[12px] text-[var(--ink-muted)]">
                              没有匹配的章节
                            </div>
                          }
                        >
                          <For each={filteredWebToc()}>
                            {(entry) => {
                              if (entry.isHeading) {
                                return (
                                  <div class="flex items-baseline gap-2 px-2 pb-1.5 pt-4">
                                    <span class="editorial-title text-[13px] font-medium text-[var(--ink-primary)]">
                                      {entry.titleZh || entry.titleJp || "目录"}
                                    </span>
                                    <span
                                      class="h-px flex-1 bg-[var(--border-hairline)]"
                                      aria-hidden="true"
                                    />
                                    <Show
                                      when={entry.titleZh && entry.titleJp &&
                                        entry.titleZh !== entry.titleJp}
                                    >
                                      <span class="shrink-0 text-[11px] text-[var(--ink-muted)]">
                                        {entry.titleJp}
                                      </span>
                                    </Show>
                                  </div>
                                );
                              }

                              const current = () =>
                                isCurrentChapter(d(), entry) ||
                                (currentChapterId(d()) !== null &&
                                  currentChapterId(d()) === entry.chapterId);

                              return (
                                <WebChapterRow
                                  entry={entry}
                                  current={current()}
                                  href={entry.downloaded &&
                                      entry.sectionIndex !== null
                                    ? readSectionHref(
                                      entry.sectionIndex,
                                      entry.chapterId,
                                    )
                                    : null}
                                />
                              );
                            }}
                          </For>
                        </Show>
                      }
                    >
                      <div class="mb-1 flex items-center gap-2 text-[11px] text-[var(--ink-muted)]">
                        <span>按卷归并目录</span>
                        <span
                          class="h-px flex-1 bg-[var(--border-hairline)]"
                          aria-hidden="true"
                        />
                        <span class="tabular-nums">
                          {webVolumes().length} 卷
                        </span>
                      </div>
                      <ul>
                        <For each={webVolumes()}>
                          {(volume, index) => (
                            <WebVolumeGroup
                              volume={volume}
                              chapters={webVolumeChapters(volume)}
                              defaultOpen={isWebVolumeOpenByDefault(
                                volume,
                                index(),
                              )}
                              currentChapterId={currentChapterId(d())}
                              currentSectionIndex={d().progress?.sectionIndex ??
                                null}
                              readHref={readSectionHref}
                            />
                          )}
                        </For>
                      </ul>
                      <Show when={ungroupedWebChapters().length > 0}>
                        <div class="mt-3">
                          <div class="flex items-center gap-2 px-1 py-2 text-[11px] text-[var(--ink-muted)]">
                            <span>未归卷章节</span>
                            <span
                              class="h-px flex-1 bg-[var(--border-hairline)]"
                              aria-hidden="true"
                            />
                            <span class="tabular-nums">
                              {ungroupedWebChapters().length} 章
                            </span>
                          </div>
                          <div class="flex flex-col border-l border-[var(--border-hairline)] pl-2">
                            <For each={ungroupedWebChapters()}>
                              {(entry) => (
                                <WebChapterRow
                                  entry={entry}
                                  current={isCurrentChapter(d(), entry) ||
                                    (currentChapterId(d()) !== null &&
                                      currentChapterId(d()) ===
                                        entry.chapterId)}
                                  href={entry.downloaded &&
                                      entry.sectionIndex !== null
                                    ? readSectionHref(
                                      entry.sectionIndex,
                                      entry.chapterId,
                                    )
                                    : null}
                                />
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>
                    </Show>
                  </div>
                </section>
              </Show>

              <Show when={d().kind === "wenku"}>
                <section class="border-b border-[var(--border-hairline)] py-6">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
                      文库卷
                    </h2>
                    <span class="tabular-nums text-[12px] text-[var(--ink-muted)]">
                      就绪 {readyWenkuCount()} / {wenkuVolumes().length}
                    </span>
                  </div>
                  <Show
                    when={wenkuVolumes().length > 0}
                    fallback={
                      <div class="py-8 text-center text-[12px] text-[var(--ink-muted)]">
                        暂无文库卷信息
                      </div>
                    }
                  >
                    <ul class="mt-2">
                      <For each={wenkuVolumes()}>
                        {(volume) => (
                          <WenkuVolumeRow
                            bookKey={d().bookKey}
                            bookTitle={d().title}
                            authors={authorsOf(d())}
                            volume={volume}
                          />
                        )}
                      </For>
                    </ul>
                  </Show>
                </section>
              </Show>

              <Show when={d().kind === "local"}>
                <section class="py-6">
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
                      本地书籍
                    </h2>
                    <span class="tabular-nums text-[12px] text-[var(--ink-muted)]">
                      {localMeta()?.format === "epub"
                        ? "EPUB"
                        : `${localMeta()?.chapterCount ?? d().localUnitCount} 章`}
                      {" · "}
                      {localMeta()?.originalFilename || "本地文件"}
                    </span>
                  </div>

                  <div class="mt-3 flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => setEditOpen(!editOpen())}
                      aria-expanded={editOpen()}
                      class="w-fit px-1 py-1 text-[12px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)]"
                    >
                      编辑书籍信息
                    </button>
                    <Show when={editOpen()}>
                      <form
                        onSubmit={(event) => void saveLocalEdit(event)}
                        class="flex flex-col gap-3 border-l border-[var(--border-hairline)] pl-4"
                      >
                        <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                          <span>书名</span>
                          <input
                            type="text"
                            value={editTitle()}
                            onInput={(event) =>
                              setEditTitle(event.currentTarget.value)}
                            class="h-8 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                          />
                        </label>
                        <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                          <span>作者（用 / 或逗号分隔）</span>
                          <input
                            type="text"
                            value={editAuthors()}
                            onInput={(event) =>
                              setEditAuthors(event.currentTarget.value)}
                            class="h-8 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                          />
                        </label>
                        <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                          <span>简介</span>
                          <textarea
                            rows={4}
                            value={editIntro()}
                            onInput={(event) =>
                              setEditIntro(event.currentTarget.value)}
                            class="w-full resize-y border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] leading-relaxed text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                          />
                        </label>
                        <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                          <span>标签（逗号分隔）</span>
                          <input
                            type="text"
                            value={editTags()}
                            onInput={(event) =>
                              setEditTags(event.currentTarget.value)}
                            class="h-8 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                          />
                        </label>
                        <div class="flex flex-wrap items-center gap-2">
                          <button
                            type="submit"
                            disabled={editSaving()}
                            class="bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
                          >
                            {editSaving() ? "保存中…" : "保存书籍信息"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditOpen(false)}
                            class="px-2 py-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
                          >
                            收起
                          </button>
                          <Show when={editMessage()}>
                            {(message) => (
                              <span class="text-[11px] text-[var(--ink-secondary)]">
                                {message()}
                              </span>
                            )}
                          </Show>
                        </div>
                        <Show when={editError()}>
                          {(message) => (
                            <div
                              class="text-[11px]"
                              style={{ color: "var(--ink-sakura)" }}
                              role="alert"
                            >
                              {message()}
                            </div>
                          )}
                        </Show>
                      </form>
                    </Show>

                    <Show when={localMeta()?.format === "txt"}>
                      <button
                        type="button"
                        onClick={() => setResplitOpen(!resplitOpen())}
                        aria-expanded={resplitOpen()}
                        class="w-fit px-1 py-1 text-[12px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)]"
                      >
                        重新解码 / 重新分章（无损）
                      </button>
                      <Show when={resplitOpen()}>
                        <div class="flex flex-col gap-3 border-l border-[var(--border-hairline)] pl-4">
                          <p class="text-[11px] text-[var(--ink-muted)]">
                            检测编码：{localMeta()?.detectedEncoding ?? "—"}
                            {" · "}
                            当前覆盖：{localMeta()?.encodingOverride ?? "自动"}
                          </p>
                          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                              <span>文本编码</span>
                              <select
                                value={encodingChoice()}
                                onChange={(event) =>
                                  setEncodingChoice(event.currentTarget.value)}
                                class="h-8 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                              >
                                <For each={ENCODING_OPTIONS}>
                                  {(option) => (
                                    <option value={option.value}>
                                      {option.label}
                                    </option>
                                  )}
                                </For>
                              </select>
                            </label>
                            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                              <span>分章规则</span>
                              <select
                                value={splitPreset()}
                                onChange={(event) =>
                                  setSplitPreset(
                                    event.currentTarget.value as TxtSplitPreset,
                                  )}
                                class="h-8 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                              >
                                <option value="auto">自动</option>
                                <option value="zh-standard">中文标准</option>
                                <option value="jp-standard">日文标准</option>
                                <option value="en-standard">英文标准</option>
                                <option value="chunk-only">仅按长度分块</option>
                                <option value="custom">自定义正则</option>
                              </select>
                            </label>
                          </div>
                          <Show when={splitPreset() === "custom"}>
                            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
                              <span>自定义章节正则</span>
                              <input
                                type="text"
                                value={customRegex()}
                                onInput={(event) =>
                                  setCustomRegex(event.currentTarget.value)}
                                placeholder="例：^第[0-9]+[章回节].*"
                                class="h-8 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
                              />
                            </label>
                          </Show>
                          <div class="flex flex-wrap items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => void applyResplit()}
                              disabled={resplitBusy()}
                              class="bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
                            >
                              {resplitBusy() ? "重建中…" : "应用并重建章节"}
                            </button>
                            <span class="text-[11px] text-[var(--ink-muted)]">
                              原始 original.txt 保持不变
                            </span>
                            <Show when={resplitMessage()}>
                              {(message) => (
                                <span class="text-[11px] text-[var(--ink-secondary)]">
                                  {message()}
                                </span>
                              )}
                            </Show>
                          </div>
                          <Show when={resplitError()}>
                            {(message) => (
                              <div
                                class="text-[11px]"
                                style={{ color: "var(--ink-sakura)" }}
                                role="alert"
                              >
                                {message()}
                              </div>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </Show>
                  </div>

                  <div class="mt-5">
                    <div class="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 class="editorial-title text-[15px] font-medium text-[var(--ink-primary)]">
                        章节
                      </h3>
                      <span class="tabular-nums text-[11px] text-[var(--ink-muted)]">
                        {localToc().length} 条目录
                      </span>
                    </div>
                    <Show
                      when={localToc().length > 0}
                      fallback={
                        <div class="py-8 text-center text-[12px] text-[var(--ink-muted)]">
                          暂无目录信息
                        </div>
                      }
                    >
                      <ul class="mt-2">
                        <For each={localToc()}>
                          {(item) => (
                            <li class="border-b border-[var(--border-hairline)]">
                              <A
                                href={readSectionHref(item.sectionIndex)}
                                class="flex items-center gap-3 px-2 py-2.5 text-[12px] transition-colors hover:bg-[var(--bg-surface)]"
                              >
                                <span class="w-10 shrink-0 text-right text-[11px] tabular-nums text-[var(--ink-muted)]">
                                  {String(item.sectionIndex + 1).padStart(
                                    3,
                                    "0",
                                  )}
                                </span>
                                <span class="min-w-0 flex-1">
                                  <span class="block truncate text-[var(--ink-primary)]">
                                    {item.title}
                                  </span>
                                  <Show when={item.volumeTitle}>
                                    <span class="block truncate text-[11px] text-[var(--ink-muted)]">
                                      {item.volumeTitle}
                                    </span>
                                  </Show>
                                </span>
                              </A>
                            </li>
                          )}
                        </For>
                      </ul>
                    </Show>
                  </div>
                </section>
              </Show>
            </>
          );
        }}
      </Show>
    </div>
  );
}

export default BookDetailPage;
