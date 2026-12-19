// Write.as settings page: six hairline-separated sections covering Novelia
// .env auth status, sync/rate limits, theme + library defaults, local folders,
// custom reader fonts, and SQLite cache maintenance.

import { RefreshCw, Trash2, Upload } from "lucide-solid";
import { For, Show, createSignal, onMount } from "solid-js";
import type {
  RebuildStateSnapshotDto,
  SettingsResponse,
  SystemInfoDto,
} from "@shared/api.ts";
import {
  THEME_ORDER,
  THEME_PALETTES,
  type SyncSettings,
  type UiSettings,
} from "@shared/prefs.ts";
import { api } from "../lib/api_client.ts";
import { RemoteFoldersSyncPanel } from "../components/sync/RemoteFoldersSyncPanel.tsx";
import { useLibraryStore } from "../stores/library.ts";
import { usePrefs } from "../stores/prefs.ts";
import { useSyncStore } from "../stores/sync.ts";

const AUTH_STATE_LABELS: Record<string, string> = {
  unconfigured: "未配置",
  authenticated: "已认证",
  expired: "已过期",
  error: "错误",
};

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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function rebuildStateLabel(state: RebuildStateSnapshotDto["state"]): string {
  switch (state) {
    case "phase1":
      return "扫描书库";
    case "phase2":
      return "构建搜索索引";
    case "reconciling":
      return "校准索引";
    default:
      return "就绪";
  }
}

export function SettingsPage() {
  const library = useLibraryStore();
  const prefsStore = usePrefs();
  const syncStore = useSyncStore();

  const [, setSettings] = createSignal<SettingsResponse | null>(null);
  const [systemInfo, setSystemInfo] = createSignal<SystemInfoDto | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);

  // Section 1: auth
  const [reloadingAuth, setReloadingAuth] = createSignal(false);
  const [authFeedback, setAuthFeedback] = createSignal<string | null>(null);
  const [authError, setAuthError] = createSignal<string | null>(null);

  // Section 2: sync & rate limits
  const [autoSyncEnabled, setAutoSyncEnabled] = createSignal(true);
  const [autoSyncIntervalHours, setAutoSyncIntervalHours] = createSignal("24");
  const [jsonConcurrency, setJsonConcurrency] = createSignal("2");
  const [jsonRps, setJsonRps] = createSignal("2");
  const [wenkuCooldownMs, setWenkuCooldownMs] = createSignal("1500");
  const [savingSync, setSavingSync] = createSignal(false);
  const [syncSaved, setSyncSaved] = createSignal(false);
  const [syncError, setSyncError] = createSignal<string | null>(null);

  // Section 3: UI defaults
  const [defaultLibraryView, setDefaultLibraryView] = createSignal<
    UiSettings["libraryView"]
  >("list");
  const [defaultSort, setDefaultSort] = createSignal<UiSettings["defaultSort"]>(
    "last_read",
  );
  const [savingUi, setSavingUi] = createSignal(false);
  const [uiSaved, setUiSaved] = createSignal(false);
  const [uiError, setUiError] = createSignal<string | null>(null);

  // Section 4: local folders
  const [newFolderTitle, setNewFolderTitle] = createSignal("");
  const [creatingFolder, setCreatingFolder] = createSignal(false);
  const [folderError, setFolderError] = createSignal<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = createSignal<string | null>(
    null,
  );
  const [renameTitle, setRenameTitle] = createSignal("");
  const [folderBusyId, setFolderBusyId] = createSignal<string | null>(null);
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = createSignal<
    string | null
  >(null);

  // Section 5: custom fonts
  const [fontBusyId, setFontBusyId] = createSignal<string | null>(null);
  const [uploadingFont, setUploadingFont] = createSignal(false);
  const [fontError, setFontError] = createSignal<string | null>(null);
  const [fontFeedback, setFontFeedback] = createSignal<string | null>(null);
  const [selectedFontFile, setSelectedFontFile] = createSignal<File | null>(
    null,
  );
  let fontInputRef: HTMLInputElement | undefined;

  // Section 6: storage & cache
  const [reconciling, setReconciling] = createSignal(false);
  const [reconcileResult, setReconcileResult] = createSignal<{
    added: number;
    updated: number;
    removed: number;
  } | null>(null);
  const [dataError, setDataError] = createSignal<string | null>(null);
  const [confirmRebuild, setConfirmRebuild] = createSignal(false);
  const [rebuilding, setRebuilding] = createSignal(false);
  const [rebuildFeedback, setRebuildFeedback] = createSignal<string | null>(
    null,
  );

  const auth = () => syncStore.auth();

  const rebuildView = () => {
    const live = syncStore.rebuild();
    const info = systemInfo()?.rebuild ?? null;
    if (live && live.state !== "ready") return live;
    if (info && info.state !== "ready") return info;
    if (live && info) {
      return (live.lastRebuiltAt ?? "") >= (info.lastRebuiltAt ?? "")
        ? live
        : info;
    }
    return live ?? info;
  };

  function applySyncForm(sync: SyncSettings): void {
    setAutoSyncEnabled(!!sync.autoSyncEnabled);
    setAutoSyncIntervalHours(String(sync.autoSyncIntervalHours));
    setJsonConcurrency(String(sync.jsonConcurrency));
    setJsonRps(String(sync.jsonRps));
    setWenkuCooldownMs(String(sync.wenkuCooldownMs));
  }

  function applyUiForm(ui: UiSettings): void {
    setDefaultLibraryView(ui.libraryView === "grid" ? "grid" : "list");
    setDefaultSort(
      ui.defaultSort === "updated" || ui.defaultSort === "added" ||
        ui.defaultSort === "title"
        ? ui.defaultSort
        : "last_read",
    );
  }

  async function loadAll(): Promise<void> {
    setLoading(true);
    setLoadError(null);
    const [settingsRes, systemRes, fontsRes, foldersRes] = await Promise
      .allSettled([
        api.getSettings(),
        api.getSystemInfo(),
        prefsStore.refreshFonts(),
        library.refreshFolders(),
      ]);

    if (settingsRes.status === "fulfilled") {
      setSettings(settingsRes.value);
      applySyncForm(settingsRes.value.sync);
      applyUiForm(settingsRes.value.ui);
    }
    if (systemRes.status === "fulfilled") {
      setSystemInfo(systemRes.value);
    }

    const failures: string[] = [];
    if (settingsRes.status === "rejected") {
      failures.push(`设置：${errorMessage(settingsRes.reason)}`);
    }
    if (systemRes.status === "rejected") {
      failures.push(`系统信息：${errorMessage(systemRes.reason)}`);
    }
    if (fontsRes.status === "rejected") {
      failures.push(`字体：${errorMessage(fontsRes.reason)}`);
    }
    if (foldersRes.status === "rejected") {
      failures.push(`标签：${errorMessage(foldersRes.reason)}`);
    }
    setLoadError(failures.length > 0 ? failures.join("；") : null);

    if (syncStore.auth() === null) {
      void syncStore.refreshSnapshots();
    }
    setLoading(false);
  }

  async function reloadAuth(): Promise<void> {
    if (reloadingAuth()) return;
    setReloadingAuth(true);
    setAuthError(null);
    setAuthFeedback(null);
    try {
      await syncStore.reloadAuth();
      setAuthFeedback("已检测并重载 .env");
    } catch (err) {
      setAuthError(errorMessage(err));
    } finally {
      setReloadingAuth(false);
    }
  }

  function clearSyncFeedback(): void {
    setSyncSaved(false);
    setSyncError(null);
  }

  async function saveSyncSettings(event?: Event): Promise<void> {
    event?.preventDefault();
    if (savingSync()) return;
    const interval = Number(autoSyncIntervalHours());
    const concurrency = Number(jsonConcurrency());
    const rps = Number(jsonRps());
    const cooldown = Number(wenkuCooldownMs());

    if (
      !Number.isFinite(interval) || interval < 1 || interval > 168 ||
      !Number.isInteger(interval)
    ) {
      setSyncSaved(false);
      setSyncError("自动同步间隔需为 1–168 的整数小时");
      return;
    }
    if (
      !Number.isFinite(concurrency) || concurrency < 1 || concurrency > 8 ||
      !Number.isInteger(concurrency)
    ) {
      setSyncSaved(false);
      setSyncError("Web / JSON 并发数需为 1–8 的整数");
      return;
    }
    if (!Number.isFinite(rps) || rps < 0.5 || rps > 16) {
      setSyncSaved(false);
      setSyncError("JSON 速率需在 0.5–16 req/s 之间");
      return;
    }
    if (!Number.isFinite(cooldown) || cooldown < 500 || cooldown > 5000) {
      setSyncSaved(false);
      setSyncError("文库冷却时间需在 500–5000 ms 之间");
      return;
    }

    setSavingSync(true);
    setSyncSaved(false);
    setSyncError(null);
    try {
      const nextSync: Partial<SyncSettings> = {
        autoSyncEnabled: autoSyncEnabled(),
        autoSyncIntervalHours: Math.round(interval),
        jsonConcurrency: Math.round(concurrency),
        jsonRps: Math.round(rps * 10) / 10,
        wenkuCooldownMs: Math.round(cooldown),
      };
      const updated = await api.putSettings({ sync: nextSync });
      setSettings(updated);
      applySyncForm(updated.sync);
      setSyncSaved(true);
    } catch (err) {
      setSyncError(errorMessage(err));
    } finally {
      setSavingSync(false);
    }
  }

  async function saveUiSettings(): Promise<void> {
    if (savingUi()) return;
    setSavingUi(true);
    setUiSaved(false);
    setUiError(null);
    try {
      const updated = await api.putSettings({
        ui: {
          libraryView: defaultLibraryView(),
          defaultSort: defaultSort(),
        },
      });
      setSettings(updated);
      applyUiForm(updated.ui);
      setUiSaved(true);
    } catch (err) {
      setUiError(errorMessage(err));
    } finally {
      setSavingUi(false);
    }
  }

  async function createFolder(event: Event): Promise<void> {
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
    } catch (err) {
      setFolderError(errorMessage(err));
    } finally {
      setCreatingFolder(false);
    }
  }

  function startRenameFolder(id: string, title: string): void {
    setRenamingFolderId(id);
    setRenameTitle(title);
    setConfirmDeleteFolderId(null);
    setFolderError(null);
  }

  async function submitRenameFolder(
    event: Event,
    id: string,
  ): Promise<void> {
    event.preventDefault();
    if (folderBusyId() !== null) return;
    const title = renameTitle().trim();
    if (!title) {
      setFolderError("标签名称不能为空");
      return;
    }
    setFolderBusyId(id);
    setFolderError(null);
    try {
      await library.renameFolder(id, title);
      setRenamingFolderId(null);
      setRenameTitle("");
    } catch (err) {
      setFolderError(errorMessage(err));
    } finally {
      setFolderBusyId(null);
    }
  }

  async function removeFolder(id: string): Promise<void> {
    if (folderBusyId() !== null) return;
    setFolderBusyId(id);
    setFolderError(null);
    try {
      await library.deleteFolder(id);
      if (renamingFolderId() === id) setRenamingFolderId(null);
      setConfirmDeleteFolderId(null);
    } catch (err) {
      setFolderError(errorMessage(err));
    } finally {
      setFolderBusyId(null);
    }
  }

  async function removeFont(fontId: string, familyName: string): Promise<void> {
    if (fontBusyId() !== null || uploadingFont()) return;
    setFontBusyId(fontId);
    setFontError(null);
    setFontFeedback(null);
    try {
      await api.deleteFont(fontId);
      await prefsStore.refreshFonts();
      setFontFeedback(`已删除字体 ${familyName}`);
    } catch (err) {
      setFontError(errorMessage(err));
    } finally {
      setFontBusyId(null);
    }
  }

  async function uploadFont(event: Event): Promise<void> {
    event.preventDefault();
    if (uploadingFont()) return;
    const file = selectedFontFile();
    if (!file) {
      setFontError("请先选择字体文件");
      return;
    }
    setUploadingFont(true);
    setFontError(null);
    setFontFeedback(null);
    try {
      const info = await api.uploadFont(file);
      await prefsStore.refreshFonts();
      setSelectedFontFile(null);
      if (fontInputRef) fontInputRef.value = "";
      setFontFeedback(`已上传字体 ${info.familyName}`);
    } catch (err) {
      setFontError(errorMessage(err));
    } finally {
      setUploadingFont(false);
    }
  }

  async function runReconcile(): Promise<void> {
    if (reconciling()) return;
    setReconciling(true);
    setDataError(null);
    setReconcileResult(null);
    try {
      const result = await api.reconcile();
      setReconcileResult(result);
      try {
        const info = await api.getSystemInfo();
        setSystemInfo(info);
      } catch {
        // Keep previous system snapshot; the index reconcile already succeeded.
      }
      void library.fetchBooks();
    } catch (err) {
      setDataError(errorMessage(err));
    } finally {
      setReconciling(false);
    }
  }

  async function runRebuild(): Promise<void> {
    if (rebuilding()) return;
    setRebuilding(true);
    setDataError(null);
    setRebuildFeedback(null);
    try {
      const result = await api.rebuild();
      setSystemInfo((prev) =>
        prev ? { ...prev, rebuild: result.rebuild } : prev
      );
      setConfirmRebuild(false);
      setRebuildFeedback("已开始重建 SQLite 缓存");
      void syncStore.refreshSnapshots();
    } catch (err) {
      setDataError(errorMessage(err));
    } finally {
      setRebuilding(false);
    }
  }

  onMount(() => {
    void loadAll();
  });

  const fieldInputClass =
    "h-8 w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]";

  return (
    <div class="mx-auto max-w-[820px] px-4 py-6 sm:px-6 sm:py-8 flex flex-col gap-10">
      <header>
        <h1 class="editorial-title text-[22px] font-medium text-[var(--ink-primary)] sm:text-[26px]">
          设置
        </h1>
        <Show when={loading()}>
          <p class="mt-1 text-[11px] text-[var(--ink-muted)]">正在载入设置…</p>
        </Show>
        <Show when={loadError()}>
          {(message) => (
            <div
              class="mt-2 flex flex-wrap items-center gap-2 text-[11px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              <span class="min-w-0 break-words">{message()}</span>
              <button
                type="button"
                onClick={() => void loadAll()}
                class="underline underline-offset-4"
              >
                重试
              </button>
            </div>
          )}
        </Show>
      </header>

      {/* 1. Novelia account (.env) */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
            Novelia 账号（.env）
          </h2>
          <button
            type="button"
            onClick={() => void reloadAuth()}
            disabled={reloadingAuth()}
            class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
          >
            {reloadingAuth() ? "检测中…" : "检测并重载 .env"}
          </button>
        </div>

        <Show when={authFeedback()}>
          {(message) => (
            <p class="mt-2 text-[11px] text-[var(--ink-secondary)]">
              {message()}
            </p>
          )}
        </Show>
        <Show when={authError()}>
          {(message) => (
            <p
              class="mt-2 text-[11px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              {message()}
            </p>
          )}
        </Show>

        <Show
          when={auth()}
          fallback={
            <p class="mt-4 text-[12px] text-[var(--ink-muted)]">
              正在读取账号状态…
            </p>
          }
        >
          {(status) => (
            <dl class="mt-4 flex flex-col divide-y divide-[var(--border-hairline)] border-y border-[var(--border-hairline)] text-[12px]">
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  配置状态
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {status().configured ? "已配置" : "未配置"}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  环境变量键
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {(status().envKeysDetected ?? []).length > 0
                    ? (status().envKeysDetected ?? []).join("、")
                    : "无"}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  认证状态
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {AUTH_STATE_LABELS[status().state] ?? status().state}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  账号
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {status().account?.usernameMasked ?? "—"}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  角色
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {status().account?.role ?? "—"}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  R18 资格
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {status().account
                    ? status().account?.nsfwEligible
                      ? "已满足（注册满 30 天或管理员）"
                      : "未满足（注册不足 30 天）"
                    : "—"}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  Token 过期时间
                </dt>
                <dd class="min-w-0 break-words tabular-nums text-[var(--ink-primary)]">
                  {formatLocalDateTime(status().tokenExpiresAt)}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  最近错误
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)]">
                  {status().lastErrorCode || status().lastErrorMessage
                    ? [status().lastErrorCode, status().lastErrorMessage].filter(
                      Boolean,
                    ).join(" · ")
                    : "无"}
                </dd>
              </div>
            </dl>
          )}
        </Show>

        <p class="mt-4 text-[11px] leading-relaxed text-[var(--ink-muted)]">
          安全说明：.env 仅由服务端读取，账号凭据与访问令牌不会发送到浏览器，也不会复制到 NovelStore。
        </p>
      </section>

      {/* 2. Auto sync & rate limits */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
          自动同步与速率限制
        </h2>
        <form
          onSubmit={(event) => void saveSyncSettings(event)}
          class="mt-4 flex flex-col gap-4"
        >
          <label class="inline-flex items-center gap-2 text-[12px] text-[var(--ink-primary)]">
            <input
              type="checkbox"
              checked={autoSyncEnabled()}
              onChange={(event) => {
                setAutoSyncEnabled(event.currentTarget.checked);
                clearSyncFeedback();
              }}
              style={{ "accent-color": "var(--ink-primary)" }}
            />
            <span>启用自动同步</span>
          </label>

          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
              <span>自动同步间隔（小时，1–168）</span>
              <input
                type="number"
                min={1}
                max={168}
                step={1}
                value={autoSyncIntervalHours()}
                onInput={(event) => {
                  setAutoSyncIntervalHours(event.currentTarget.value);
                  clearSyncFeedback();
                }}
                class={`${fieldInputClass} tabular-nums`}
              />
            </label>
            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
              <span>Web / JSON 并发（1–8）</span>
              <input
                type="number"
                min={1}
                max={8}
                step={1}
                value={jsonConcurrency()}
                onInput={(event) => {
                  setJsonConcurrency(event.currentTarget.value);
                  clearSyncFeedback();
                }}
                class={`${fieldInputClass} tabular-nums`}
              />
            </label>
            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
              <span>JSON 速率（req/s，0.5–16，步进 0.1）</span>
              <input
                type="number"
                min={0.5}
                max={16}
                step={0.1}
                value={jsonRps()}
                onInput={(event) => {
                  setJsonRps(event.currentTarget.value);
                  clearSyncFeedback();
                }}
                class={`${fieldInputClass} tabular-nums`}
              />
            </label>
            <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
              <span>文库冷却（ms，500–5000，步进 100）</span>
              <input
                type="number"
                min={500}
                max={5000}
                step={100}
                value={wenkuCooldownMs()}
                onInput={(event) => {
                  setWenkuCooldownMs(event.currentTarget.value);
                  clearSyncFeedback();
                }}
                class={`${fieldInputClass} tabular-nums`}
              />
            </label>
          </div>

          <div class="flex flex-wrap items-center gap-2.5">
            <button
              type="submit"
              disabled={savingSync()}
              class="bg-[var(--ink-primary)] px-3.5 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
            >
              {savingSync() ? "保存中…" : "保存同步设置"}
            </button>
            <Show when={syncSaved()}>
              <span class="text-[11px] text-[var(--ink-secondary)]">
                已保存并即时生效
              </span>
            </Show>
            <Show when={syncError()}>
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
        </form>

        <div class="mt-5 border-t border-[var(--border-hairline)] pt-4">
          <h3 class="editorial-title text-[14px] font-medium text-[var(--ink-primary)]">
            在线收藏集同步控制
          </h3>
          <p class="mt-1 text-[11px] text-[var(--ink-muted)]">
            分别选择 Web 与文库参与全库同步的在线收藏集。
          </p>
          <div class="mt-3">
            <RemoteFoldersSyncPanel
              onSaved={(updated) => setSettings(updated)}
            />
          </div>
        </div>
      </section>

      {/* 3. Theme & default library view */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
          主题与书库默认视图
        </h2>

        <div class="mt-4 grid grid-cols-3 gap-2 sm:grid-cols-6">
          <For each={THEME_ORDER}>
            {(themeId) => {
              const palette = THEME_PALETTES[themeId];
              return (
                <button
                  type="button"
                  onClick={() => prefsStore.updatePrefs({ theme: themeId })}
                  aria-pressed={prefsStore.prefs().theme === themeId}
                  title={`${palette.label} (${themeId})`}
                  class={`flex flex-col gap-1.5 border p-1.5 text-left transition-colors ${
                    prefsStore.prefs().theme === themeId
                      ? "border-[var(--ink-primary)]"
                      : "border-[var(--border-hairline)] hover:border-[var(--ink-muted)]"
                  }`}
                >
                  <span
                    class="flex h-9 w-full overflow-hidden"
                    aria-hidden="true"
                  >
                    <span
                      class="h-full w-1/3"
                      style={{ "background-color": palette.bgCanvas }}
                    />
                    <span
                      class="h-full w-1/3"
                      style={{ "background-color": palette.bgSurface }}
                    />
                    <span
                      class="h-full w-1/3"
                      style={{ "background-color": palette.inkPrimary }}
                    />
                  </span>
                  <span class="flex w-full items-center justify-between gap-1 text-[11px] text-[var(--ink-secondary)]">
                    <span>{palette.label}</span>
                    <span
                      class="h-2 w-2 shrink-0"
                      style={{ "background-color": palette.accentBrand }}
                      aria-hidden="true"
                    />
                  </span>
                </button>
              );
            }}
          </For>
        </div>

        <label class="mt-4 inline-flex items-start gap-2 text-[12px] text-[var(--ink-primary)]">
          <input
            type="checkbox"
            checked={prefsStore.prefs().followThemeSitewide}
            onChange={(event) =>
              prefsStore.updatePrefs({
                followThemeSitewide: event.currentTarget.checked,
              })}
            class="mt-0.5"
            style={{ "accent-color": "var(--ink-primary)" }}
          />
          <span>
            <span class="block">全站跟随阅读器主题</span>
            <span class="block text-[11px] text-[var(--ink-muted)]">
              关闭后仅阅读器使用所选主题。
            </span>
          </span>
        </label>

        <div class="mt-5 flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
            <span>默认书库视图</span>
            <select
              value={defaultLibraryView()}
              onChange={(event) => {
                setDefaultLibraryView(
                  event.currentTarget.value === "grid" ? "grid" : "list",
                );
                setUiSaved(false);
                setUiError(null);
              }}
              class="h-8 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
            >
              <option value="list">列表</option>
              <option value="grid">封面</option>
            </select>
          </label>
          <label class="flex flex-col gap-1 text-[11px] text-[var(--ink-muted)]">
            <span>默认排序</span>
            <select
              value={defaultSort()}
              onChange={(event) => {
                setDefaultSort(
                  event.currentTarget.value as UiSettings["defaultSort"],
                );
                setUiSaved(false);
                setUiError(null);
              }}
              class="h-8 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
            >
              <option value="last_read">最近阅读</option>
              <option value="updated">最近更新</option>
              <option value="added">添加时间</option>
              <option value="title">书名</option>
            </select>
          </label>
          <button
            type="button"
            onClick={() => void saveUiSettings()}
            disabled={savingUi()}
            class="h-8 bg-[var(--ink-primary)] px-3.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
          >
            {savingUi() ? "保存中…" : "保存默认视图"}
          </button>
          <Show when={uiSaved()}>
            <span class="text-[11px] text-[var(--ink-secondary)]">已保存</span>
          </Show>
          <Show when={uiError()}>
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
      </section>

      {/* 4. Local folder/tag management */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
          本地标签夹管理
        </h2>

        <div class="mt-4 flex flex-col">
          <Show
            when={library.folders().length > 0}
            fallback={
              <p class="border-b border-[var(--border-hairline)] py-4 text-[12px] text-[var(--ink-muted)]">
                暂无本地标签
              </p>
            }
          >
            <For each={library.folders()}>
              {(folder) => (
                <div class="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--border-hairline)] px-1 py-2.5 text-[12px]">
                  <Show
                    when={renamingFolderId() === folder.id}
                    fallback={
                      <>
                        <span class="min-w-0 flex-1 truncate text-[var(--ink-primary)]">
                          {folder.title}
                        </span>
                        <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                          {folder.count ?? 0} 本
                        </span>
                        <div class="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              startRenameFolder(folder.id, folder.title)}
                            disabled={folderBusyId() !== null}
                            class="px-2 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:opacity-50"
                          >
                            重命名
                          </button>
                          <Show
                            when={confirmDeleteFolderId() === folder.id}
                            fallback={
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteFolderId(folder.id);
                                  setFolderError(null);
                                }}
                                disabled={folderBusyId() !== null}
                                class="px-2 py-1 text-[11px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-sakura)] disabled:opacity-50"
                              >
                                删除
                              </button>
                            }
                          >
                            <span class="text-[11px] text-[var(--ink-secondary)]">
                              确认删除？
                            </span>
                            <button
                              type="button"
                              onClick={() => void removeFolder(folder.id)}
                              disabled={folderBusyId() !== null}
                              class="px-2 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-surface)] disabled:opacity-50"
                            >
                              {folderBusyId() === folder.id
                                ? "删除中…"
                                : "确认"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteFolderId(null)}
                              disabled={folderBusyId() !== null}
                              class="px-1.5 py-1 text-[11px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-50"
                            >
                              取消
                            </button>
                          </Show>
                        </div>
                      </>
                    }
                  >
                    <form
                      onSubmit={(event) =>
                        void submitRenameFolder(event, folder.id)}
                      class="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={renameTitle()}
                        onInput={(event) => {
                          setRenameTitle(event.currentTarget.value);
                          setFolderError(null);
                        }}
                        maxLength={40}
                        aria-label="重命名标签"
                        class="h-7 min-w-[120px] flex-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--ink-primary)] outline-none focus:border-[var(--ink-primary)]"
                      />
                      <button
                        type="submit"
                        disabled={folderBusyId() !== null ||
                          !renameTitle().trim()}
                        class="px-2 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-surface)] disabled:opacity-40"
                      >
                        {folderBusyId() === folder.id ? "保存中…" : "保存"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingFolderId(null);
                          setRenameTitle("");
                          setFolderError(null);
                        }}
                        disabled={folderBusyId() !== null}
                        class="px-2 py-1 text-[11px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-40"
                      >
                        取消
                      </button>
                    </form>
                  </Show>
                </div>
              )}
            </For>
          </Show>
        </div>

        <form
          onSubmit={(event) => void createFolder(event)}
          class="mt-3 flex flex-wrap items-center gap-2"
        >
          <input
            type="text"
            value={newFolderTitle()}
            onInput={(event) => {
              setNewFolderTitle(event.currentTarget.value);
              setFolderError(null);
            }}
            placeholder="新标签名称"
            maxLength={40}
            class="h-8 min-w-[160px] flex-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
          />
          <button
            type="submit"
            disabled={creatingFolder() || !newFolderTitle().trim()}
            class="h-8 bg-[var(--ink-primary)] px-3 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-40"
          >
            {creatingFolder() ? "创建中…" : "+ 新建标签"}
          </button>
        </form>

        <Show when={folderError()}>
          {(message) => (
            <p
              class="mt-2 text-[11px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              {message()}
            </p>
          )}
        </Show>

        <p class="mt-3 text-[11px] leading-relaxed text-[var(--ink-muted)]">
          标签仅在书籍首次入库时从 Novelia 收藏夹同步一次，此后由本地独立维护。
        </p>
      </section>

      {/* 5. Custom reader fonts */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
          自定义阅读字体
        </h2>

        <Show
          when={prefsStore.fonts().length > 0}
          fallback={
            <p class="mt-4 border-b border-[var(--border-hairline)] py-4 text-[12px] text-[var(--ink-muted)]">
              暂无自定义字体
            </p>
          }
        >
          <div class="mt-4 flex flex-col">
            <For each={prefsStore.fonts()}>
              {(font) => (
                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border-hairline)] px-1 py-2.5 text-[12px]">
                  <span class="min-w-0 flex-1 truncate text-[var(--ink-primary)]">
                    {font.familyName}
                  </span>
                  <span class="shrink-0 text-[10px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                    {font.format}
                  </span>
                  <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                    {formatBytes(font.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void removeFont(font.id, font.familyName)}
                    disabled={fontBusyId() !== null || uploadingFont()}
                    class="inline-flex shrink-0 items-center gap-1 px-2 py-1 text-[11px] text-[var(--ink-muted)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-sakura)] disabled:opacity-40"
                  >
                    <Trash2
                      size={13}
                      strokeWidth={1.5}
                      class="shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {fontBusyId() === font.id ? "删除中…" : "删除"}
                    </span>
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show when={prefsStore.skippedFonts().length > 0}>
          <div class="mt-3 border-l-2 border-[var(--border-hairline)] pl-3">
            <p class="text-[11px] text-[var(--ink-muted)]">已跳过以下字体文件</p>
            <ul class="mt-1 flex flex-col gap-1">
              <For each={prefsStore.skippedFonts()}>
                {(item) => (
                  <li class="text-[11px] text-[var(--ink-secondary)]">
                    {item.filename} ·{" "}
                    {item.reason === "ttc_unsupported"
                      ? "暂不支持 TTC 字体集，请上传单个 TTF / OTF / WOFF / WOFF2 文件"
                      : "不支持的文件格式"}
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>

        <form
          onSubmit={(event) => void uploadFont(event)}
          class="mt-4 flex flex-wrap items-center gap-2"
        >
          <input
            ref={fontInputRef}
            type="file"
            accept=".woff2,.woff,.ttf,.otf"
            onChange={(event) => {
              setSelectedFontFile(event.currentTarget.files?.[0] ?? null);
              setFontError(null);
              setFontFeedback(null);
            }}
            class="min-w-0 flex-1 text-[12px] text-[var(--ink-secondary)] file:mr-2 file:border-0 file:bg-[var(--bg-surface)] file:px-2.5 file:py-1.5 file:text-[12px] file:text-[var(--ink-primary)]"
          />
          <button
            type="submit"
            disabled={uploadingFont() || !selectedFontFile()}
            class="inline-flex h-8 items-center justify-center gap-1.5 bg-[var(--ink-primary)] px-3 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-40"
          >
            <Upload
              size={13}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span>{uploadingFont() ? "上传中…" : "上传字体"}</span>
          </button>
        </form>

        <Show when={fontFeedback()}>
          {(message) => (
            <p class="mt-2 text-[11px] text-[var(--ink-secondary)]">
              {message()}
            </p>
          )}
        </Show>
        <Show when={fontError()}>
          {(message) => (
            <p
              class="mt-2 text-[11px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              {message()}
            </p>
          )}
        </Show>
      </section>

      {/* 6. Storage & SQLite cache */}
      <section class="border-t border-[var(--border-hairline)] pt-6">
        <h2 class="editorial-title text-[18px] font-medium text-[var(--ink-primary)]">
          数据存储与 SQLite 缓存
        </h2>

        <Show
          when={systemInfo()}
          fallback={
            <p class="mt-4 text-[12px] text-[var(--ink-muted)]">
              正在读取系统信息…
            </p>
          }
        >
          {(info) => (
            <dl class="mt-4 flex flex-col divide-y divide-[var(--border-hairline)] border-y border-[var(--border-hairline)] text-[12px]">
              <Show when={info().configFilePath}>
                <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                  <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                    应用配置文件
                  </dt>
                  <dd class="min-w-0 break-all font-mono-editorial text-[var(--ink-primary)]">
                    {info().configFilePath}
                  </dd>
                </div>
              </Show>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  数据根目录
                </dt>
                <dd class="min-w-0 break-all text-[var(--ink-primary)]">
                  {info().dataRoot}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  缓存目录
                </dt>
                <dd class="min-w-0 break-all text-[var(--ink-primary)]">
                  {info().cacheDir}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  书架标识
                </dt>
                <dd class="min-w-0 break-all text-[var(--ink-primary)]">
                  {info().storeId}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  书籍统计
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)] tabular-nums">
                  共 {info().booksCount.total} 本 · Web {info().booksCount.web}
                  {" · "}文库 {info().booksCount.wenku}
                  {" · "}本地 {info().booksCount.local}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  缓存大小
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)] tabular-nums">
                  library.db {formatBytes(info().cacheSizes.libraryDbBytes)}
                  {" · "}search.db {
                    formatBytes(info().cacheSizes.searchDbBytes)
                  }
                  {" · "}thumbs/ {formatBytes(info().cacheSizes.thumbsBytes)}
                </dd>
              </div>
              <div class="flex flex-col gap-1 py-2 sm:flex-row sm:items-baseline sm:gap-4">
                <dt class="w-[128px] shrink-0 text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  最近重建
                </dt>
                <dd class="min-w-0 break-words text-[var(--ink-primary)] tabular-nums">
                  {formatLocalDateTime(rebuildView()?.lastRebuiltAt ?? null)}
                  <Show
                    when={rebuildView() && rebuildView()!.state !== "ready"}
                  >
                    <span class="ml-2 text-[11px] text-[var(--ink-muted)]">
                      {rebuildStateLabel(rebuildView()!.state)}
                      {" "}
                      ({rebuildView()!.processed} / {rebuildView()!.total})
                    </span>
                  </Show>
                </dd>
              </div>
            </dl>
          )}
        </Show>

        <div class="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void runReconcile()}
            disabled={reconciling()}
            class="inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
          >
            <RefreshCw
              size={13}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span>{reconciling() ? "校准中…" : "增量校准索引"}</span>
          </button>
          <Show when={reconcileResult()}>
            {(result) => (
              <span class="text-[11px] tabular-nums text-[var(--ink-secondary)]">
                +{result().added} / ~{result().updated} / -{result().removed}
              </span>
            )}
          </Show>

          <Show
            when={confirmRebuild()}
            fallback={
              <button
                type="button"
                onClick={() => {
                  setConfirmRebuild(true);
                  setDataError(null);
                }}
                disabled={rebuilding()}
                class="inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <RefreshCw
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>完全重建 SQLite 缓存</span>
              </button>
            }
          >
            <span class="text-[12px] text-[var(--ink-secondary)]">
              确认完全重建？
            </span>
            <button
              type="button"
              onClick={() => void runRebuild()}
              disabled={rebuilding()}
              class="bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
            >
              {rebuilding() ? "启动中…" : "确认重建"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmRebuild(false)}
              disabled={rebuilding()}
              class="px-2 py-1.5 text-[12px] text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] disabled:opacity-50"
            >
              取消
            </button>
          </Show>

          <Show when={rebuildFeedback()}>
            {(message) => (
              <span class="text-[11px] text-[var(--ink-secondary)]">
                {message()}
              </span>
            )}
          </Show>
        </div>

        <Show when={dataError()}>
          {(message) => (
            <p
              class="mt-2 text-[11px]"
              style={{ color: "var(--ink-sakura)" }}
              role="alert"
            >
              {message()}
            </p>
          )}
        </Show>
      </section>
    </div>
  );
}

export default SettingsPage;
