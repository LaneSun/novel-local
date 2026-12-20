// Reactive library state: book list, local folders/tags, filter state,
// import-modal coordination, and throttled refresh on SSE book updates.

import { createSignal } from "solid-js";
import type {
  BookPatchRequest,
  BookSummaryDto,
} from "@shared/api.ts";
import type { FolderDefinition } from "@shared/models.ts";
import type { UiSettings } from "@shared/prefs.ts";
import { api, ApiClientError } from "../lib/api_client.ts";
import {
  readLocalUiSettings,
  UI_STORAGE_KEY,
  writeLocalUiSettings,
} from "../lib/prefs_sync.ts";
import { useSyncStore } from "./sync.ts";

export type LibraryViewMode = "list" | "grid";
export type FolderWithCount = FolderDefinition & { count: number };

const QUERY_DEBOUNCE_MS = 200;
const SYNC_REFRESH_THROTTLE_MS = 1500;
const LIBRARY_PAGE_SIZE = 48;

const [items, setItems] = createSignal<BookSummaryDto[]>([]);
const [total, setTotal] = createSignal<number>(0);
const [folders, setFolders] = createSignal<FolderWithCount[]>([]);
const [loading, setLoading] = createSignal<boolean>(false);
const [loadingMore, setLoadingMore] = createSignal<boolean>(false);
const [hasMore, setHasMore] = createSignal<boolean>(false);
const [error, setError] = createSignal<string | null>(null);

const [query, setQuerySignal] = createSignal<string>("");
const [kind, setKindSignal] = createSignal<string>("");
const [folderId, setFolderIdSignal] = createSignal<string | null>(null);
const [translation, setTranslationSignal] = createSignal<string>("");
const initialUi = readLocalUiSettings();
const [sort, setSortSignal] = createSignal<string>(initialUi.defaultSort);
const [viewMode, setViewModeSignal] = createSignal<LibraryViewMode>(
  initialUi.libraryView,
);

const [importModalOpen, setImportModalOpen] = createSignal<boolean>(false);
const [pendingImportFile, setPendingImportFile] = createSignal<File | null>(
  null,
);

let searchTimer: ReturnType<typeof setTimeout> | null = null;
let fetchSeq = 0;
let loadingMoreInFlight = false;

function errorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

function clearSearchTimer(): void {
  if (searchTimer !== null) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}

function buildListParams(): {
  q?: string;
  kind?: string;
  folderId?: string;
  translation?: string;
  sort?: string;
} {
  const params: {
    q?: string;
    kind?: string;
    folderId?: string;
    translation?: string;
    sort?: string;
  } = {};
  const q = query().trim();
  if (q) params.q = q;
  const k = kind();
  if (k && k !== "all") params.kind = k;
  const fid = folderId();
  if (fid) params.folderId = fid;
  const tr = translation();
  if (tr && tr !== "all") params.translation = tr;
  const s = sort();
  if (s) params.sort = s;
  return params;
}

async function fetchBooks(
  options?: { preserveLoadedCount?: boolean; silent?: boolean },
): Promise<void> {
  clearSearchTimer();
  const seq = ++fetchSeq;
  const preserveLoadedCount = options?.preserveLoadedCount === true;
  const silent = options?.silent === true;
  const limit = preserveLoadedCount
    ? Math.min(200, Math.max(LIBRARY_PAGE_SIZE, items().length))
    : LIBRARY_PAGE_SIZE;
  if (!silent) setLoading(true);
  try {
    const res = await api.listBooks({
      ...buildListParams(),
      limit,
      offset: 0,
    });
    if (seq !== fetchSeq) return;
    const list = Array.isArray(res.items) ? res.items : [];
    const totalVal =
      typeof res.total === "number" && Number.isFinite(res.total)
        ? res.total
        : list.length;
    setItems(list);
    setTotal(totalVal);
    setHasMore(
      typeof res.hasMore === "boolean" ? res.hasMore : list.length < totalVal,
    );
    if (Array.isArray(res.folders)) setFolders(res.folders);
    setError(null);
  } catch (err) {
    if (seq !== fetchSeq) return;
    setError(errorMessage(err));
  } finally {
    if (seq === fetchSeq) setLoading(false);
  }
}

async function loadMore(): Promise<void> {
  if (loading() || loadingMore() || loadingMoreInFlight || !hasMore()) return;
  loadingMoreInFlight = true;
  const seq = fetchSeq;
  const offset = items().length;
  setLoadingMore(true);
  try {
    const res = await api.listBooks({
      ...buildListParams(),
      limit: LIBRARY_PAGE_SIZE,
      offset,
    });
    if (seq !== fetchSeq) return;
    const incoming = Array.isArray(res.items) ? res.items : [];
    const existing = items();
    const seen = new Set(existing.map((item) => item.bookKey));
    const nextItems = existing.slice();
    for (const item of incoming) {
      if (!seen.has(item.bookKey)) {
        seen.add(item.bookKey);
        nextItems.push(item);
      }
    }
    const totalVal =
      typeof res.total === "number" && Number.isFinite(res.total)
        ? res.total
        : nextItems.length;
    setItems(nextItems);
    setTotal(totalVal);
    if (Array.isArray(res.folders)) setFolders(res.folders);
    setHasMore(
      incoming.length === 0
        ? false
        : typeof res.hasMore === "boolean"
        ? res.hasMore
        : nextItems.length < totalVal,
    );
    setError(null);
  } catch (err) {
    if (seq !== fetchSeq) return;
    setError(errorMessage(err));
  } finally {
    loadingMoreInFlight = false;
    setLoadingMore(false);
  }
}

async function refresh(): Promise<void> {
  await fetchBooks();
}

async function refreshFolders(): Promise<void> {
  const res = await api.listFolders();
  setFolders(Array.isArray(res.folders) ? res.folders : []);
}

function setQuery(value: string): void {
  if (value === query()) return;
  setQuerySignal(value);
  clearSearchTimer();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void fetchBooks();
  }, QUERY_DEBOUNCE_MS);
}

function setKind(value: string): void {
  const next = value ?? "";
  if (next === kind()) return;
  clearSearchTimer();
  setKindSignal(next);
  void fetchBooks();
}

function setFolderId(value: string | null | undefined): void {
  const next = value && value.length > 0 ? value : null;
  if (next === folderId()) return;
  clearSearchTimer();
  setFolderIdSignal(next);
  void fetchBooks();
}

function setTranslation(value: string): void {
  const next = value ?? "";
  if (next === translation()) return;
  clearSearchTimer();
  setTranslationSignal(next);
  void fetchBooks();
}

function setSort(value: string): void {
  const next = value || "last_read";
  if (next === sort()) return;
  clearSearchTimer();
  setSortSignal(next);
  void fetchBooks();
}

function setViewMode(mode: LibraryViewMode): void {
  setViewModeSignal(mode === "grid" ? "grid" : "list");
}

function toggleViewMode(): void {
  setViewModeSignal(viewMode() === "list" ? "grid" : "list");
}

function saveUiDefaults(next: Partial<UiSettings>): UiSettings {
  const saved = writeLocalUiSettings(next);
  setViewModeSignal(saved.libraryView);
  if (saved.defaultSort !== sort()) {
    setSort(saved.defaultSort);
  }
  return saved;
}

// Keep library UI defaults in sync across tabs of the same browser.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== UI_STORAGE_KEY) return;
    const ui = readLocalUiSettings();
    setViewModeSignal(ui.libraryView);
    if (ui.defaultSort !== sort()) {
      setSort(ui.defaultSort);
    }
  });
}

async function createFolder(title: string): Promise<FolderDefinition> {
  const cleaned = title.trim();
  if (!cleaned) throw new Error("标签名称不能为空");
  const folder = await api.createFolder(cleaned);
  await refreshFolders().catch(() => {});
  return folder;
}

async function renameFolder(
  id: string,
  title: string,
): Promise<FolderDefinition> {
  const cleaned = title.trim();
  if (!cleaned) throw new Error("标签名称不能为空");
  const folder = await api.renameFolder(id, cleaned);
  await Promise.allSettled([refreshFolders(), fetchBooks()]);
  return folder;
}

async function deleteFolder(
  id: string,
): Promise<{ deleted: true; folderId: string }> {
  const res = await api.deleteFolder(id);
  if (folderId() === id) setFolderIdSignal(null);
  await Promise.allSettled([refreshFolders(), fetchBooks()]);
  return res;
}

async function patchBook(
  bookKey: string,
  patch: BookPatchRequest,
): Promise<BookSummaryDto> {
  const updated = await api.patchBook(bookKey, patch);
  setItems((prev) =>
    prev.map((item) => (item.bookKey === bookKey ? updated : item))
  );
  if (patch.folders !== undefined) {
    void refreshFolders().catch(() => {});
  }
  return updated;
}

async function deleteBook(
  bookKey: string,
): Promise<{ deleted: true; bookKey: string }> {
  const res = await api.deleteBook(bookKey);
  setItems((prev) => prev.filter((item) => item.bookKey !== bookKey));
  setTotal((prev) => Math.max(0, prev - 1));
  void refreshFolders().catch(() => {});
  return res;
}

function openImportModal(file?: File): void {
  setPendingImportFile(file ?? null);
  setImportModalOpen(true);
}

function closeImportModal(): void {
  setImportModalOpen(false);
  setPendingImportFile(null);
}

// ---------------------------------------------------------------------------
// SSE-driven refresh: trailing throttle at most once per 1.5s during bulk sync.
// ---------------------------------------------------------------------------
let throttleTimer: ReturnType<typeof setTimeout> | null = null;
let lastSyncRefreshAt = 0;

function scheduleThrottledRefresh(): void {
  const now = Date.now();
  const elapsed = now - lastSyncRefreshAt;
  if (elapsed >= SYNC_REFRESH_THROTTLE_MS) {
    lastSyncRefreshAt = now;
    if (throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
    void fetchBooks({ preserveLoadedCount: true, silent: true });
    return;
  }
  if (throttleTimer === null) {
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      lastSyncRefreshAt = Date.now();
      void fetchBooks({ preserveLoadedCount: true, silent: true });
    }, SYNC_REFRESH_THROTTLE_MS - elapsed);
  }
}

useSyncStore().onBookUpdated(() => {
  scheduleThrottledRefresh();
});

const libraryStore = {
  items,
  total,
  folders,
  loading,
  loadingMore,
  hasMore,
  error,
  query,
  kind,
  folderId,
  translation,
  sort,
  viewMode,
  setQuery,
  setKind,
  setFolderId,
  setTranslation,
  setSort,
  setViewMode,
  toggleViewMode,
  saveUiDefaults,
  fetchBooks,
  loadMore,
  refresh,
  refreshFolders,
  createFolder,
  renameFolder,
  deleteFolder,
  patchBook,
  deleteBook,
  openImportModal,
  closeImportModal,
  importModalOpen,
  pendingImportFile,
};

export type LibraryStore = typeof libraryStore;

export function useLibraryStore(): LibraryStore {
  return libraryStore;
}
