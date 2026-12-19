// Per-collection online sync toggles for Novelia Web & Wenku favorites.
// Write.as minimal: hairline-separated, 0px corners, pure sans-serif.

import { Globe, Library, RefreshCw } from "lucide-solid";
import { For, Show, createSignal, onMount } from "solid-js";
import type {
  RemoteFavoredFolderDto,
  RemoteFavoredFoldersResponse,
  SettingsResponse,
} from "@shared/api.ts";
import { api } from "../../lib/api_client.ts";

export interface RemoteFoldersSyncPanelProps {
  compact?: boolean;
  onSaved?: (settings: SettingsResponse) => void;
}

type FolderLane = "web" | "wenku";

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "操作失败";
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatLocalDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${
    pad2(date.getDate())
  } ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function FolderGroup(props: {
  lane: FolderLane;
  title: string;
  folders: RemoteFavoredFolderDto[];
  busy: boolean;
  compact?: boolean;
  onToggle: (lane: FolderLane, id: string, enabled: boolean) => void;
  onSetAll: (lane: FolderLane, enabled: boolean) => void;
}) {
  const enabledCount = () => props.folders.filter((f) => f.enabled).length;
  const total = () => props.folders.length;

  return (
    <div
      class={`flex min-w-0 flex-col gap-2 bg-[var(--bg-surface)] ${
        props.compact ? "p-2.5" : "p-3"
      }`}
    >
      <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <Show
            when={props.lane === "web"}
            fallback={
              <Library
                size={14}
                strokeWidth={1.5}
                class="shrink-0 text-[var(--ink-secondary)]"
                aria-hidden="true"
              />
            }
          >
            <Globe
              size={14}
              strokeWidth={1.5}
              class="shrink-0 text-[var(--ink-secondary)]"
              aria-hidden="true"
            />
          </Show>
          <h3 class="text-[12px] font-medium text-[var(--ink-primary)]">
            {props.title}
          </h3>
          <span class="text-[11px] tabular-nums text-[var(--ink-muted)]">
            已启用 {enabledCount()} / {total()}
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => props.onSetAll(props.lane, true)}
            disabled={props.busy || total() === 0}
            class="px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            全选
          </button>
          <button
            type="button"
            onClick={() => props.onSetAll(props.lane, false)}
            disabled={props.busy || total() === 0}
            class="px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-40"
          >
            全不选
          </button>
        </div>
      </div>

      <Show
        when={total() > 0}
        fallback={
          <p class="border-t border-[var(--border-hairline)] py-2 text-[11px] text-[var(--ink-muted)]">
            暂无在线收藏集
          </p>
        }
      >
        <ul class="flex flex-col border-t border-[var(--border-hairline)]">
          <For each={props.folders}>
            {(folder) => (
              <li class="border-b border-[var(--border-hairline)] last:border-b-0">
                <label class="flex cursor-pointer items-start gap-2 py-1.5 text-[12px] text-[var(--ink-primary)]">
                  <input
                    type="checkbox"
                    checked={folder.enabled}
                    disabled={props.busy}
                    onChange={(event) =>
                      props.onToggle(
                        props.lane,
                        folder.id,
                        event.currentTarget.checked,
                      )}
                    class="mt-0.5 shrink-0"
                    style={{ "accent-color": "var(--ink-primary)" }}
                  />
                  <span class="min-w-0 flex-1">
                    <span class="block break-words">
                      {folder.title || folder.id}
                    </span>
                    <Show
                      when={folder.id !== folder.title &&
                        folder.id !== "default"}
                    >
                      <span class="block break-all text-[10px] text-[var(--ink-muted)]">
                        {folder.id}
                      </span>
                    </Show>
                  </span>
                </label>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}

export function RemoteFoldersSyncPanel(props: RemoteFoldersSyncPanelProps) {
  const [webFolders, setWebFolders] = createSignal<RemoteFavoredFolderDto[]>(
    [],
  );
  const [wenkuFolders, setWenkuFolders] = createSignal<RemoteFavoredFolderDto[]>(
    [],
  );
  const [fetchedAt, setFetchedAt] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [savedNotice, setSavedNotice] = createSignal(false);
  const [saveError, setSaveError] = createSignal<string | null>(null);

  async function loadFolders(): Promise<void> {
    setLoading(true);
    setLoadError(null);
    try {
      const res: RemoteFavoredFoldersResponse = await api.getRemoteFolders();
      setWebFolders(res.web.map((folder) => ({ ...folder })));
      setWenkuFolders(res.wenku.map((folder) => ({ ...folder })));
      setFetchedAt(res.fetchedAt);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  async function persistFolders(
    nextWeb: RemoteFavoredFolderDto[],
    nextWenku: RemoteFavoredFolderDto[],
  ): Promise<void> {
    if (saving() || loading()) return;
    const prevWeb = webFolders();
    const prevWenku = wenkuFolders();
    setWebFolders(nextWeb);
    setWenkuFolders(nextWenku);
    setSaving(true);
    setSavedNotice(false);
    setSaveError(null);
    try {
      const updated = await api.putSettings({
        sync: {
          disabledRemoteWebFolders: nextWeb
            .filter((folder) => !folder.enabled)
            .map((folder) => folder.id),
          disabledRemoteWenkuFolders: nextWenku
            .filter((folder) => !folder.enabled)
            .map((folder) => folder.id),
        },
      });
      setSavedNotice(true);
      props.onSaved?.(updated);
    } catch (err) {
      setWebFolders(prevWeb);
      setWenkuFolders(prevWenku);
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  function toggleFolder(
    lane: FolderLane,
    id: string,
    enabled: boolean,
  ): void {
    const apply = (list: RemoteFavoredFolderDto[]) =>
      list.map((folder) =>
        folder.id === id ? { ...folder, enabled } : folder
      );
    if (lane === "web") {
      void persistFolders(apply(webFolders()), wenkuFolders());
    } else {
      void persistFolders(webFolders(), apply(wenkuFolders()));
    }
  }

  function setAllFolders(lane: FolderLane, enabled: boolean): void {
    const apply = (list: RemoteFavoredFolderDto[]) =>
      list.map((folder) => ({ ...folder, enabled }));
    if (lane === "web") {
      void persistFolders(apply(webFolders()), wenkuFolders());
    } else {
      void persistFolders(webFolders(), apply(wenkuFolders()));
    }
  }

  onMount(() => {
    void loadFolders();
  });

  return (
    <div class={`flex flex-col ${props.compact ? "gap-2.5" : "gap-3"}`}>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[11px] tabular-nums text-[var(--ink-muted)]">
          <Show when={fetchedAt()} fallback="在线收藏集范围">
            {(ts) => <>收藏集更新于 {formatLocalDateTime(ts())}</>}
          </Show>
        </span>
        <button
          type="button"
          onClick={() => void loadFolders()}
          disabled={loading() || saving()}
          class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          <RefreshCw
            size={13}
            strokeWidth={1.5}
            class={`shrink-0 ${loading() ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>{loading() ? "刷新中…" : "刷新收藏集"}</span>
        </button>
      </div>

      <Show when={loadError()}>
        {(message) => (
          <div
            class="flex flex-wrap items-center gap-2 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--ink-secondary)]"
            role="alert"
          >
            <span class="min-w-0 break-words">
              读取在线收藏集失败：{message()}
            </span>
            <button
              type="button"
              onClick={() => void loadFolders()}
              disabled={loading()}
              class="shrink-0 text-[var(--ink-primary)] underline underline-offset-4 disabled:opacity-50"
            >
              重试加载
            </button>
          </div>
        )}
      </Show>

      <Show
        when={fetchedAt() !== null}
        fallback={
          <Show when={!loadError()}>
            <p class="text-[11px] text-[var(--ink-muted)]">
              正在读取在线收藏集…
            </p>
          </Show>
        }
      >
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <FolderGroup
            lane="web"
            title="Web 在线收藏集"
            folders={webFolders()}
            busy={saving() || loading()}
            compact={props.compact}
            onToggle={toggleFolder}
            onSetAll={setAllFolders}
          />
          <FolderGroup
            lane="wenku"
            title="文库在线收藏集"
            folders={wenkuFolders()}
            busy={saving() || loading()}
            compact={props.compact}
            onToggle={toggleFolder}
            onSetAll={setAllFolders}
          />
        </div>
      </Show>

      <div class="flex flex-wrap items-center gap-2">
        <Show when={savedNotice()}>
          <span class="text-[11px] text-[var(--ink-secondary)]">
            已保存并即时生效
          </span>
        </Show>
        <Show when={saveError()}>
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
        <Show when={saving()}>
          <span class="text-[11px] text-[var(--ink-muted)]">保存中…</span>
        </Show>
      </div>

      <p class="text-[11px] leading-relaxed text-[var(--ink-muted)]">
        取消勾选的在线收藏集在全库同步时不会拉取新书；已入库的本地书籍仍会同步新章节（可在书籍详情页关闭）。
      </p>
    </div>
  );
}

export default RemoteFoldersSyncPanel;
