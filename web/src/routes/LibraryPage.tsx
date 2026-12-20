// Write.as library index page: quiet search/sort/view controls, hairline
// filter rows, and borderless list / grid book layouts.

import {
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  X,
} from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createSignal,
  onCleanup,
  onMount,
} from "solid-js";
import { api } from "../lib/api_client.ts";
import { bindHotkeys } from "../lib/hotkeys.ts";
import { useLibraryStore } from "../stores/library.ts";
import { useSyncStore } from "../stores/sync.ts";
import { BookRow } from "../components/book/BookRow.tsx";
import { BookCard } from "../components/book/BookCard.tsx";

const KIND_TABS = [
  { value: "", label: "全部" },
  { value: "web", label: "Web" },
  { value: "wenku", label: "文库" },
  { value: "local", label: "本地" },
] as const;

const TRANSLATION_CHIPS = [
  { value: "", label: "全部译文" },
  { value: "sakura", label: "含 Sakura" },
  { value: "gpt", label: "含 GPT" },
  { value: "any_zh", label: "有中文" },
  { value: "untranslated", label: "未翻译" },
] as const;

const SORT_OPTIONS = [
  { value: "last_read", label: "最近阅读" },
  { value: "updated", label: "最近更新" },
  { value: "added", label: "添加时间" },
  { value: "title", label: "书名" },
] as const;

let uiDefaultsApplied = false;

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

export function LibraryPage() {
  const library = useLibraryStore();
  const syncStore = useSyncStore();

  const [syncing, setSyncing] = createSignal(false);
  const [syncFeedback, setSyncFeedback] = createSignal<string | null>(null);
  const [syncError, setSyncError] = createSignal<string | null>(null);

  const [addingFolder, setAddingFolder] = createSignal(false);
  const [newFolderTitle, setNewFolderTitle] = createSignal("");
  const [creatingFolder, setCreatingFolder] = createSignal(false);
  const [folderError, setFolderError] = createSignal<string | null>(null);

  let searchInput: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;
  const [sentinelEl, setSentinelEl] = createSignal<HTMLDivElement | undefined>();
  let unbindHotkeys: (() => void) | null = null;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

  const selectedFolder = () => {
    const id = library.folderId();
    if (!id) return null;
    return library.folders().find((folder) => folder.id === id) ?? null;
  };

  const hasActiveFilters = () =>
    library.query().trim().length > 0 ||
    library.kind().length > 0 ||
    library.folderId() !== null ||
    library.translation().length > 0;

  function focusSearch(): void {
    if (!searchInput) return;
    searchInput.focus();
    searchInput.select();
  }

  function flashSyncFeedback(text: string): void {
    if (feedbackTimer !== null) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
    setSyncFeedback(text);
    feedbackTimer = setTimeout(() => {
      feedbackTimer = null;
      setSyncFeedback(null);
    }, 4000);
  }

  async function runQuickSync(scope: "full" | "folder", folderId?: string) {
    if (syncing()) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const result = folderId
        ? await syncStore.triggerSync({
          scope: "folder",
          folderId,
          mode: "delta",
        })
        : await syncStore.triggerSync({ scope: "full", mode: "delta" });
      const label = result.status === "started"
        ? "已开始同步"
        : result.status === "queued"
        ? "已加入同步队列"
        : "已有同步任务进行中";
      flashSyncFeedback(label);
    } catch (err) {
      setSyncError(errorMessage(err));
    } finally {
      setSyncing(false);
    }
  }

  async function submitNewFolder(event: Event): Promise<void> {
    event.preventDefault();
    if (creatingFolder()) return;
    const title = newFolderTitle().trim();
    if (!title) {
      setFolderError("请输入标签名称");
      return;
    }
    setCreatingFolder(true);
    setFolderError(null);
    try {
      await library.createFolder(title);
      setNewFolderTitle("");
      setAddingFolder(false);
    } catch (err) {
      setFolderError(errorMessage(err));
    } finally {
      setCreatingFolder(false);
    }
  }

  function handleFolderTitleClick(folderTitle: string): void {
    const title = (folderTitle ?? "").trim();
    if (!title) return;
    const match = library.folders().find((folder) => folder.title === title) ??
      library.folders().find((folder) => folder.title.trim() === title);
    if (match) {
      library.setFolderId(match.id);
    } else {
      library.setQuery(title);
    }
  }

  createEffect(() => {
    if (addingFolder() && folderInput) {
      folderInput.focus();
    }
  });

  function maybeLoadMore(): void {
    if (library.hasMore() && !library.loading() && !library.loadingMore()) {
      void library.loadMore();
    }
  }

  createEffect(() => {
    const count = library.items().length;
    const canLoadMore = library.hasMore() && !library.loading() &&
      !library.loadingMore();
    const node = sentinelEl();
    if (count === 0 || !canLoadMore || !node) return;

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            maybeLoadMore();
          }
        },
        { rootMargin: "320px 0px" },
      );
      observer.observe(node);
    }
    onCleanup(() => {
      observer?.disconnect();
    });

    queueMicrotask(() => {
      const current = sentinelEl();
      if (!current) return;
      if (!library.hasMore() || library.loading() || library.loadingMore()) {
        return;
      }
      try {
        if (current.getBoundingClientRect().top <= window.innerHeight + 320) {
          maybeLoadMore();
        }
      } catch {
        // Ignore measurement failures in non-layout environments.
      }
    });
  });

  onMount(() => {
    void (async () => {
      if (!uiDefaultsApplied) {
        uiDefaultsApplied = true;
        try {
          const settings = await api.getSettings();
          const ui = settings?.ui;
          if (ui) {
            if (ui.libraryView === "list" || ui.libraryView === "grid") {
              library.setViewMode(ui.libraryView);
            }
            if (
              ui.defaultSort === "last_read" ||
              ui.defaultSort === "updated" ||
              ui.defaultSort === "added" ||
              ui.defaultSort === "title"
            ) {
              library.setSort(ui.defaultSort);
            }
          }
        } catch {
          // Keep store defaults when settings cannot be loaded.
        }
      }
      await library.fetchBooks();
    })();

    unbindHotkeys = bindHotkeys({
      "/": (event) => {
        event.preventDefault();
        focusSearch();
      },
      "shift+/": (event) => {
        event.preventDefault();
        focusSearch();
      },
    });
  });

  onCleanup(() => {
    unbindHotkeys?.();
    unbindHotkeys = null;
    if (feedbackTimer !== null) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
  });

  const activeChipClass =
    "bg-[var(--ink-primary)] text-[var(--bg-canvas)]";
  const idleChipClass =
    "bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]";

  return (
    <div class="mx-auto max-w-[1080px] px-4 py-6 sm:px-6 sm:py-8">
      <div class="flex flex-col gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div class="flex flex-wrap items-center gap-2.5">
          <div class="relative min-w-0 flex-1 basis-[240px]">
            <Search
              size={14}
              strokeWidth={1.5}
              class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 shrink-0 text-[var(--ink-muted)]"
              aria-hidden="true"
            />
            <input
              ref={searchInput}
              type="text"
              value={library.query()}
              onInput={(event) => library.setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  if (library.query().length > 0) library.setQuery("");
                  event.currentTarget.blur();
                }
              }}
              placeholder="搜索书名、作者、标签…"
              aria-label="搜索书库"
              autocomplete="off"
              class="h-9 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] pl-8 pr-9 text-[13px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
            />
            <Show when={library.query().length > 0}>
              <button
                type="button"
                onClick={() => {
                  library.setQuery("");
                  searchInput?.focus();
                }}
                class="absolute right-1 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
                aria-label="清除搜索"
                title="清除搜索"
              >
                <X
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </button>
            </Show>
          </div>

          <label class="inline-flex items-center gap-1.5 text-[12px] text-[var(--ink-muted)]">
            <span>排序</span>
            <select
              value={library.sort()}
              onChange={(event) => library.setSort(event.currentTarget.value)}
              aria-label="排序方式"
              class="h-9 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[12px] leading-normal text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
            >
              <For each={SORT_OPTIONS}>
                {(option) => <option value={option.value}>{option.label}</option>}
              </For>
            </select>
          </label>

          <div
            class="inline-flex border border-[var(--border-hairline)]"
            role="group"
            aria-label="视图模式"
          >
            <button
              type="button"
              onClick={() => library.setViewMode("list")}
              aria-pressed={library.viewMode() === "list"}
              class={`inline-flex h-9 items-center justify-center gap-1.5 px-3 text-[12px] transition-colors ${
                library.viewMode() === "list"
                  ? activeChipClass
                  : idleChipClass
              }`}
            >
              <List
                size={14}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>列表</span>
            </button>
            <button
              type="button"
              onClick={() => library.setViewMode("grid")}
              aria-pressed={library.viewMode() === "grid"}
              class={`inline-flex h-9 items-center justify-center gap-1.5 border-l border-[var(--border-hairline)] px-3 text-[12px] transition-colors ${
                library.viewMode() === "grid"
                  ? activeChipClass
                  : idleChipClass
              }`}
            >
              <LayoutGrid
                size={14}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>封面</span>
            </button>
          </div>

          <div class="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void runQuickSync("full")}
              disabled={syncing()}
              class="inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap bg-[var(--ink-primary)] px-3 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
            >
              <RefreshCw
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>{syncing() ? "同步中…" : "立即同步"}</span>
            </button>
            <Show when={syncFeedback()}>
              {(message) => (
                <span class="text-[11px] text-[var(--ink-muted)]">
                  {message()}
                </span>
              )}
            </Show>
          </div>
        </div>

        <Show when={syncError()}>
          {(message) => (
            <div
              class="text-[12px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              {message()}
            </div>
          )}
        </Show>
      </div>

      <div class="flex flex-col gap-3 border-b border-[var(--border-hairline)] py-3.5">
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div
            class="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="书籍类型"
          >
            <For each={KIND_TABS}>
              {(tab) => (
                <button
                  type="button"
                  onClick={() => library.setKind(tab.value)}
                  aria-pressed={library.kind() === tab.value}
                  class={`px-2.5 py-1 text-[12px] transition-colors ${
                    library.kind() === tab.value
                      ? activeChipClass
                      : idleChipClass
                  }`}
                >
                  {tab.label}
                </button>
              )}
            </For>
          </div>

          <span
            class="hidden h-4 w-px bg-[var(--border-hairline)] sm:block"
            aria-hidden="true"
          />

          <div
            class="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="翻译状态"
          >
            <For each={TRANSLATION_CHIPS}>
              {(chip) => (
                <button
                  type="button"
                  onClick={() => library.setTranslation(chip.value)}
                  aria-pressed={library.translation() === chip.value}
                  class={`px-2.5 py-1 text-[12px] transition-colors ${
                    library.translation() === chip.value
                      ? activeChipClass
                      : idleChipClass
                  }`}
                >
                  {chip.label}
                </button>
              )}
            </For>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-1.5">
          <span class="mr-1 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
            标签
          </span>
          <button
            type="button"
            onClick={() => library.setFolderId(null)}
            aria-pressed={library.folderId() === null}
            class={`px-2.5 py-1 text-[12px] transition-colors ${
              library.folderId() === null
                ? activeChipClass
                : idleChipClass
            }`}
          >
            全部标签
          </button>
          <For each={library.folders()}>
            {(folder) => (
              <button
                type="button"
                onClick={() => library.setFolderId(folder.id)}
                aria-pressed={library.folderId() === folder.id}
                class={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[12px] transition-colors ${
                  library.folderId() === folder.id
                    ? activeChipClass
                    : idleChipClass
                }`}
              >
                <span>{folder.title}</span>
                <span class="tabular-nums text-[10px] opacity-70">
                  {folder.count ?? 0}
                </span>
              </button>
            )}
          </For>

          <Show when={selectedFolder()}>
            {(folder) => (
              <button
                type="button"
                onClick={() => void runQuickSync("folder", folder().id)}
                disabled={syncing()}
                class="px-2 py-1 text-[11px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)] disabled:opacity-50"
              >
                同步此标签
              </button>
            )}
          </Show>

          <Show
            when={addingFolder()}
            fallback={
              <button
                type="button"
                onClick={() => {
                  setAddingFolder(true);
                  setFolderError(null);
                }}
                class="px-2 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
              >
                + 新建标签
              </button>
            }
          >
            <form
              onSubmit={(event) => void submitNewFolder(event)}
              class="inline-flex items-center gap-1"
            >
              <input
                ref={folderInput}
                type="text"
                value={newFolderTitle()}
                onInput={(event) => {
                  setNewFolderTitle(event.currentTarget.value);
                  setFolderError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setAddingFolder(false);
                    setNewFolderTitle("");
                    setFolderError(null);
                  }
                }}
                placeholder="新标签名称"
                maxLength={40}
                disabled={creatingFolder()}
                aria-label="新标签名称"
                class="h-7 w-28 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
              />
              <button
                type="submit"
                disabled={creatingFolder() || !newFolderTitle().trim()}
                class="px-2 py-1 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-surface)] disabled:opacity-40"
              >
                {creatingFolder() ? "创建中…" : "添加"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddingFolder(false);
                  setNewFolderTitle("");
                  setFolderError(null);
                }}
                class="px-1.5 py-1 text-[12px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
              >
                取消
              </button>
            </form>
          </Show>
        </div>

        <Show when={folderError()}>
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

      <div class="flex items-center justify-between gap-3 pb-1 pt-4 text-[12px] text-[var(--ink-muted)]">
        <span class="tabular-nums">
          共 {library.total()} 本
          <Show
            when={library.items().length > 0 &&
              library.items().length < library.total()}
          >
            <span class="text-[11px] text-[var(--ink-muted)]">
              {" "}· 已加载 {library.items().length} 本
            </span>
          </Show>
        </span>
        <Show when={library.loading()}>
          <span class="text-[11px]">加载中…</span>
        </Show>
      </div>

      <Show when={library.error()}>
        {(message) => (
          <div
            role="alert"
            class="flex items-center justify-between gap-3 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
            style={{ color: "var(--ink-sakura)" }}
          >
            <span class="min-w-0 break-words">{message()}</span>
            <button
              type="button"
              onClick={() => void library.fetchBooks()}
              class="shrink-0 px-2 py-1 text-[12px] text-[var(--ink-primary)] underline underline-offset-4 transition-colors hover:bg-[var(--bg-subtle)]"
            >
              重试
            </button>
          </div>
        )}
      </Show>

      <Show when={library.loading() && library.items().length === 0}>
        <div class="py-16 text-center text-[13px] text-[var(--ink-muted)]">
          正在载入书库…
        </div>
      </Show>

      <Show when={!library.loading() && library.items().length === 0}>
        <div class="flex flex-col items-center gap-5 px-4 py-20 text-center">
          <div class="editorial-title text-[20px] font-medium text-[var(--ink-primary)]">
            {hasActiveFilters() ? "没有符合条件的书籍" : "书库还是空的"}
          </div>
          <p class="max-w-[420px] text-[13px] leading-relaxed text-[var(--ink-muted)]">
            从 Novelia 同步收藏夹，或导入本地 EPUB / TXT 开始阅读。
          </p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void runQuickSync("full")}
              disabled={syncing()}
              class="bg-[var(--ink-primary)] px-3.5 py-2 text-[13px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
            >
              {syncing() ? "同步中…" : "同步 Novelia 收藏"}
            </button>
            <button
              type="button"
              onClick={() => library.openImportModal()}
              class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-2 text-[13px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              + 导入本地书籍
            </button>
          </div>
        </div>
      </Show>

      <Show when={library.items().length > 0}>
        <Show
          when={library.viewMode() === "list"}
          fallback={
            <div class="grid grid-cols-2 gap-x-5 gap-y-8 pt-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              <For each={library.items()}>
                {(book) => <BookCard book={book} />}
              </For>
            </div>
          }
        >
          <div class="pt-1">
            <For each={library.items()}>
              {(book) => (
                <BookRow book={book} onFolderClick={handleFolderTitleClick} />
              )}
            </For>
          </div>
        </Show>

        <div ref={setSentinelEl} class="h-px w-full" aria-hidden="true" />

        <div class="flex flex-col items-center gap-2 py-6 text-center text-[12px] text-[var(--ink-muted)]">
          <Show when={library.loadingMore()}>
            <span class="tabular-nums">
              正在加载更多… ({library.items().length} / {library.total()})
            </span>
          </Show>
          <Show when={!library.loadingMore() && library.hasMore()}>
            <button
              type="button"
              onClick={() => void library.loadMore()}
              class="border-t border-[var(--border-hairline)] px-3 pt-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:text-[var(--ink-primary)]"
            >
              加载更多（剩余{" "}
              {Math.max(0, library.total() - library.items().length)} 本）
            </button>
          </Show>
          <Show
            when={!library.loadingMore() && !library.hasMore() &&
              library.total() > 48}
          >
            <span class="tabular-nums">
              已全部加载 · 共 {library.total()} 本
            </span>
          </Show>
        </div>
      </Show>
    </div>
  );
}

export default LibraryPage;
