// Write.as sync center: calm account status, dual-lane sync bar, live parallel
// lanes, auto/manual retry queues, filterable logs, and hairline history table.

import { A } from "@solidjs/router";
import {
  ArrowRight,
  Clock,
  Globe,
  Library,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-solid";
import { For, Index, Show, createSignal, onMount } from "solid-js";
import type {
  SyncActiveBookProgressDto,
  SyncJobSummaryDto,
  SyncLaneSnapshotDto,
  SyncLogEntryDto,
  SyncMode,
  SyncRetryDismissRequest,
  SyncRetryRequest,
  SyncTriggerRequest,
} from "@shared/api.ts";
import type { SyncLane, SyncLaneFilter } from "@shared/models.ts";
import { RemoteFoldersSyncPanel } from "../components/sync/RemoteFoldersSyncPanel.tsx";
import { useSyncStore } from "../stores/sync.ts";

const PHASE_LABELS: Record<SyncJobSummaryDto["phase"], string> = {
  idle: "空闲",
  authenticating: "认证中",
  fetching_folders: "拉取收藏夹",
  diffing_library: "比对差异",
  syncing_web: "同步 Web 小说",
  syncing_wenku: "同步文库小说",
  retrying: "自动重试中",
};

const SCOPE_LABELS: Record<string, string> = {
  full: "全库",
  folder: "标签",
  book: "单本",
};

const MODE_LABELS: Record<SyncMode, string> = {
  delta: "增量同步",
  check_retranslations: "检查重译",
  force_full: "强制全量",
};

const TRIGGER_LABELS: Record<string, string> = {
  manual: "手动",
  scheduled: "定时",
};

const LANE_LABELS: Record<SyncLane, string> = {
  web: "Web",
  wenku: "文库",
};

const LANE_TITLES: Record<SyncLane, string> = {
  web: "Web 同步通道",
  wenku: "文库同步通道",
};

const LANE_FILTERS: ReadonlyArray<{ value: SyncLaneFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "web", label: "仅 Web" },
  { value: "wenku", label: "仅文库" },
];

const AUTH_STATE_LABELS: Record<string, string> = {
  unconfigured: "未配置",
  authenticated: "已认证",
  expired: "已过期",
  error: "错误",
};

const HISTORY_STATUS_LABELS: Record<string, string> = {
  completed: "完成",
  failed: "失败",
  cancelled: "已取消",
};

const STAGE_LABELS: Record<string, string> = {
  metadata: "元数据",
  chapters: "下载章节",
  downloading_gpt: "下载 GPT",
  downloading_sakura: "下载 Sakura",
  merging_volume: "合并文库卷",
};

const LOG_FILTERS: ReadonlyArray<{
  value: "all" | "change" | "warn" | "error";
  label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "change", label: "变更" },
  { value: "warn", label: "警告" },
  { value: "error", label: "错误" },
];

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

function formatLocalTime(value: string | null | undefined): string {
  if (!value) return "--:--:--";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${
    pad2(date.getSeconds())
  }`;
}

function progressPct(done: number, total: number): number {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (done / total) * 100));
}

function stageLabel(stage: string | null | undefined): string {
  if (!stage) return "—";
  return STAGE_LABELS[stage] ?? stage;
}

function isQuietLog(entry: SyncLogEntryDto): boolean {
  return entry.code === "WENKU_UNTRANSLATED_0_0";
}

function isSoftNotice(entry: SyncLogEntryDto): boolean {
  return entry.code === "NSFW_ACCOUNT_TOO_YOUNG";
}

function logLevelLabel(entry: SyncLogEntryDto): string {
  if (isQuietLog(entry) || isSoftNotice(entry)) return "提示";
  switch (entry.level) {
    case "change":
      return "变更";
    case "warn":
      return "警告";
    case "error":
      return "错误";
    default:
      return "信息";
  }
}

function logLevelColor(entry: SyncLogEntryDto): string {
  if (isQuietLog(entry)) return "var(--ink-muted)";
  if (isSoftNotice(entry)) return "var(--ink-secondary)";
  switch (entry.level) {
    case "change":
      return "var(--ink-gpt)";
    case "warn":
      return "var(--ink-sakura)";
    case "error":
      return "var(--ink-sakura)";
    default:
      return "var(--ink-muted)";
  }
}

function isBookRouteKey(bookKey: string | null | undefined): boolean {
  if (!bookKey) return false;
  return bookKey.startsWith("web:") || bookKey.startsWith("wenku:") ||
    bookKey.startsWith("local:");
}

function laneStatusLabel(job: SyncJobSummaryDto | null): string {
  if (!job) return "空闲";
  if (job.status === "paused") return "已暂停";
  return "运行中";
}

function SyncLaneCard(props: {
  lane: SyncLane;
  snapshot: SyncLaneSnapshotDto;
}) {
  const syncStore = useSyncStore();
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);

  const activeJob = () => props.snapshot.activeJob ?? null;
  const queue = () => props.snapshot.queue ?? [];

  const activeBooks = (): SyncActiveBookProgressDto[] => {
    const job = activeJob();
    if (!job) return [];
    if (Array.isArray(job.activeBooks)) {
      return job.activeBooks;
    }
    const title = typeof job.currentBookTitle === "string"
      ? job.currentBookTitle.trim()
      : "";
    if (!title) return [];
    return [{
      bookKey: job.currentBookKey ?? "",
      title,
      stage: (job.currentBookStage ??
        "metadata") as SyncActiveBookProgressDto["stage"],
      completedUnits: job.currentUnitDone,
      totalUnits: job.currentUnitTotal,
      startedAt: job.startedAt,
    }];
  };

  async function runAction(
    action: "pause" | "resume" | "cancel",
  ): Promise<void> {
    if (busyAction() !== null) return;
    setBusyAction(action);
    setActionError(null);
    try {
      const result = action === "pause"
        ? await syncStore.pauseSync(props.lane)
        : action === "resume"
        ? await syncStore.resumeSync(props.lane)
        : await syncStore.cancelSync(props.lane);
      if (!result.ok) {
        setActionError("操作未生效：任务状态可能已变化");
      }
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div class="flex min-w-0 flex-col gap-3 bg-[var(--bg-surface)] p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <Show
            when={props.lane === "web"}
            fallback={
              <Library
                size={15}
                strokeWidth={1.5}
                class="shrink-0 text-[var(--ink-secondary)]"
                aria-hidden="true"
              />
            }
          >
            <Globe
              size={15}
              strokeWidth={1.5}
              class="shrink-0 text-[var(--ink-secondary)]"
              aria-hidden="true"
            />
          </Show>
          <h3 class="editorial-title text-[14px] font-medium text-[var(--ink-primary)]">
            {LANE_TITLES[props.lane]}
          </h3>
          <span class="bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
            {laneStatusLabel(activeJob())}
          </span>
        </div>
        <Show when={activeJob()}>
          {(job) => (
            <span class="text-[11px] text-[var(--ink-muted)]">
              任务阶段：{PHASE_LABELS[job().phase] ?? job().phase}
            </span>
          )}
        </Show>
      </div>

      <Show
        when={activeJob()}
        fallback={
          <p class="text-[12px] text-[var(--ink-muted)]">
            空闲 · 可与另一通道并行执行
          </p>
        }
      >
        {(job) => (
          <div class="flex flex-col gap-3">
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--ink-muted)]">
              <span>{SCOPE_LABELS[job().scope] ?? job().scope}</span>
              <span aria-hidden="true">·</span>
              <span>{TRIGGER_LABELS[job().trigger] ?? job().trigger}</span>
              <span aria-hidden="true">·</span>
              <span>{MODE_LABELS[job().mode] ?? job().mode}</span>
            </div>

            <div class="flex flex-col gap-2.5">
              <Show when={activeBooks().length === 0}>
                <span class="text-[12px] text-[var(--ink-muted)]">
                  等待处理书籍…
                </span>
              </Show>
              <Show when={activeBooks().length > 1}>
                <div class="text-[11px] text-[var(--ink-muted)]">
                  并行处理中（{activeBooks().length} 本）
                </div>
              </Show>
              <Show when={activeBooks().length > 0}>
                <div class="flex flex-col gap-2">
                  <Index each={activeBooks()}>
                    {(book) => (
                      <div class="border-b border-[var(--border-hairline)] pb-2 last:border-b-0 last:pb-0">
                        <div class="flex min-w-0 items-center justify-between gap-2 text-[12px]">
                          <Show
                            when={book().bookKey}
                            fallback={
                              <span
                                class="block min-w-0 flex-1 truncate text-[var(--ink-primary)]"
                                title={book().title}
                              >
                                {book().title}
                              </span>
                            }
                          >
                            {(key) => (
                              <A
                                href={`/books/${encodeURIComponent(key())}`}
                                class="block min-w-0 flex-1 truncate text-[var(--ink-primary)] underline-offset-4 transition-colors hover:underline"
                                title={book().title}
                              >
                                {book().title}
                              </A>
                            )}
                          </Show>
                          <span class="flex shrink-0 items-center gap-2 whitespace-nowrap tabular-nums text-[11px] text-[var(--ink-muted)]">
                            <span>{stageLabel(book().stage)}</span>
                            <Show when={book().totalUnits > 0}>
                              <span>
                                {book().completedUnits} / {book().totalUnits}
                              </span>
                            </Show>
                          </span>
                        </div>
                        <div
                          class="mt-1.5 h-[2px] w-full overflow-hidden bg-[var(--border-hairline)]"
                          aria-hidden="true"
                        >
                          <div
                            class="h-full bg-[var(--ink-primary)] transition-[width] duration-200"
                            style={{
                              width: `${
                                book().totalUnits > 0
                                  ? progressPct(
                                    book().completedUnits,
                                    book().totalUnits,
                                  )
                                  : book().stage === "metadata"
                                  ? 15
                                  : 0
                              }%`,
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </Index>
                </div>
              </Show>
            </div>

            <div class="flex flex-col gap-1.5">
              <div
                class="h-[2px] w-full overflow-hidden bg-[var(--border-hairline)]"
                aria-hidden="true"
              >
                <div
                  class="h-full bg-[var(--ink-primary)] transition-[width] duration-300"
                  style={{
                    width: `${
                      progressPct(job().booksChecked, job().booksTotal)
                    }%`,
                  }}
                />
              </div>
              <div class="flex items-center justify-between text-[11px] tabular-nums text-[var(--ink-muted)]">
                <span>书库进度</span>
                <span>{job().booksChecked} / {job().booksTotal}</span>
              </div>
            </div>

            <Show when={job().errorMessage}>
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

            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void runAction("pause")}
                disabled={busyAction() !== null ||
                  job().status !== "running"}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <Pause
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>暂停</span>
              </button>
              <button
                type="button"
                onClick={() => void runAction("resume")}
                disabled={busyAction() !== null ||
                  job().status !== "paused"}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <Play
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>继续</span>
              </button>
              <button
                type="button"
                onClick={() => void runAction("cancel")}
                disabled={busyAction() !== null ||
                  !["queued", "running", "paused"].includes(job().status)}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
              >
                <X
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>取消</span>
              </button>
              <Show when={actionError()}>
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
        )}
      </Show>

      <Show when={queue().length > 0}>
        <div class="border-t border-[var(--border-hairline)] pt-2.5">
          <div class="text-[11px] text-[var(--ink-muted)]">
            等待队列{" "}
            <span class="tabular-nums">({queue().length})</span>
          </div>
          <ul class="mt-1">
            <For each={queue()}>
              {(item) => (
                <li class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-[var(--border-hairline)] px-0.5 py-1.5 text-[11px] last:border-b-0">
                  <span class="text-[var(--ink-primary)]">
                    {SCOPE_LABELS[item.scope] ?? item.scope}
                    {" · "}
                    {MODE_LABELS[item.mode] ?? item.mode}
                  </span>
                  <span class="text-[var(--ink-muted)]">
                    {TRIGGER_LABELS[item.trigger] ?? item.trigger}
                  </span>
                  <Show when={item.targetId}>
                    {(target) => (
                      <span class="truncate text-[var(--ink-muted)]">
                        {target()}
                      </span>
                    )}
                  </Show>
                  <span class="ml-auto shrink-0 tabular-nums text-[var(--ink-muted)]">
                    {formatLocalDateTime(item.queuedAt)}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </div>
  );
}

export function SyncCenterPage() {
  const syncStore = useSyncStore();

  const [triggering, setTriggering] = createSignal<string | null>(null);
  const [triggerFeedback, setTriggerFeedback] = createSignal<string | null>(
    null,
  );
  const [triggerError, setTriggerError] = createSignal<string | null>(null);
  const [laneFilter, setLaneFilter] = createSignal<SyncLaneFilter>("all");

  const [reloadingAuth, setReloadingAuth] = createSignal(false);
  const [reloadFeedback, setReloadFeedback] = createSignal<string | null>(
    null,
  );
  const [reloadError, setReloadError] = createSignal<string | null>(null);

  const [retryBusy, setRetryBusy] = createSignal<string | null>(null);
  const [retryError, setRetryError] = createSignal<string | null>(null);
  const [retryFeedback, setRetryFeedback] = createSignal<string | null>(null);

  const [logFilter, setLogFilter] = createSignal<
    "all" | "change" | "warn" | "error"
  >("all");

  const auth = () => syncStore.auth();
  const schedule = () => {
    const current = syncStore.sync()?.schedule;
    return current ??
      { enabled: false, intervalHours: 24, lastRunAt: null, nextRunAt: null };
  };
  const webLane = () => syncStore.webLane();
  const wenkuLane = () => syncStore.wenkuLane();
  const autoRetryQueue = () => syncStore.autoRetryQueue();
  const manualRetryQueue = () => syncStore.manualRetryQueue();
  const recentLogs = () => syncStore.sync()?.recentLogs ?? [];
  const history = () => syncStore.sync()?.history ?? [];

  const visibleLogs = (): SyncLogEntryDto[] => {
    const filter = logFilter();
    const newestFirst = [...recentLogs()].reverse();
    if (filter === "all") return newestFirst;
    return newestFirst.filter((entry) => entry.level === filter);
  };

  async function handleTrigger(
    key: string,
    label: string,
    req: SyncTriggerRequest,
  ): Promise<void> {
    if (triggering() !== null) return;
    setTriggering(key);
    setTriggerError(null);
    setTriggerFeedback(null);
    try {
      const result = await syncStore.triggerSync(req);
      const statusText = result.status === "started"
        ? "已开始"
        : result.status === "queued"
        ? "已加入队列"
        : "已有相同任务运行中";
      setTriggerFeedback(`${label}：${statusText}`);
    } catch (err) {
      setTriggerError(errorMessage(err));
    } finally {
      setTriggering(null);
    }
  }

  async function handleReloadAuth(): Promise<void> {
    if (reloadingAuth()) return;
    setReloadingAuth(true);
    setReloadError(null);
    setReloadFeedback(null);
    try {
      await syncStore.reloadAuth();
      setReloadFeedback("已检测并重载 .env");
    } catch (err) {
      setReloadError(errorMessage(err));
    } finally {
      setReloadingAuth(false);
    }
  }

  async function handleManualRetry(
    key: string,
    req?: SyncRetryRequest,
  ): Promise<void> {
    if (retryBusy() !== null) return;
    setRetryBusy(key);
    setRetryError(null);
    setRetryFeedback(null);
    try {
      await syncStore.retryManualSync(req);
      setRetryFeedback("已重新触发待重试任务");
    } catch (err) {
      setRetryError(errorMessage(err));
    } finally {
      setRetryBusy(null);
    }
  }

  async function handleDismissRetry(
    key: string,
    req?: SyncRetryDismissRequest,
  ): Promise<void> {
    if (retryBusy() !== null) return;
    setRetryBusy(key);
    setRetryError(null);
    setRetryFeedback(null);
    try {
      const result = await syncStore.dismissManualRetry(req);
      setRetryFeedback(`已移除 ${result.removed} 项待重试任务`);
    } catch (err) {
      setRetryError(errorMessage(err));
    } finally {
      setRetryBusy(null);
    }
  }

  onMount(() => {
    void syncStore.refreshSnapshots();
  });

  return (
    <div class="mx-auto max-w-[1080px] px-4 py-6 sm:px-6 sm:py-8">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div class="flex flex-wrap items-center gap-3">
          <h1 class="editorial-title text-[22px] font-medium text-[var(--ink-primary)] sm:text-[26px]">
            同步中心
          </h1>
          <span
            class={`inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] ${
              syncStore.connected()
                ? "text-[var(--ink-secondary)]"
                : "text-[var(--ink-muted)]"
            }`}
          >
            <span
              class={`inline-block h-1.5 w-1.5 ${
                syncStore.connected()
                  ? "bg-[var(--ink-gpt)]"
                  : "bg-[var(--ink-muted)]"
              }`}
              aria-hidden="true"
            />
            {syncStore.connected() ? "实时连接" : "连接断开"}
          </span>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[var(--border-hairline)] py-3 text-[12px]">
        <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <Show
            when={auth()}
            fallback={
              <span class="text-[var(--ink-muted)]">
                正在读取 Novelia 账号状态…
              </span>
            }
          >
            {(status) => (
              <>
                <span class="text-[var(--ink-secondary)]">
                  Novelia：
                  <Show
                    when={status().account?.usernameMasked}
                    fallback={
                      <span class="text-[var(--ink-muted)]">未登录</span>
                    }
                  >
                    <span class="text-[var(--ink-primary)]">
                      {status().account?.usernameMasked}
                    </span>
                  </Show>
                </span>
                <span class="text-[var(--ink-muted)]" aria-hidden="true">
                  ·
                </span>
                <span class="text-[var(--ink-secondary)]">
                  {AUTH_STATE_LABELS[status().state] ?? status().state}
                </span>
                <Show when={!status().configured}>
                  <span class="text-[11px] text-[var(--ink-muted)]">
                    未检测到 .env 配置
                  </span>
                </Show>
                <Show when={status().account?.nsfwEligible === false}>
                  <span class="bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                    R18：账号注册 &lt;30 天，暂不可用
                  </span>
                </Show>
              </>
            )}
          </Show>
        </div>
        <button
          type="button"
          onClick={() => void handleReloadAuth()}
          disabled={reloadingAuth()}
          class="ml-auto shrink-0 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-50"
        >
          {reloadingAuth() ? "重载中…" : "重载 .env"}
        </button>
      </div>
      <Show when={reloadFeedback()}>
        {(message) => (
          <p class="mt-2 text-[11px] text-[var(--ink-secondary)]">
            {message()}
          </p>
        )}
      </Show>
      <Show when={reloadError()}>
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

      <section class="mt-4 bg-[var(--bg-surface)] p-4">
        <div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div class="flex flex-col gap-3">
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void handleTrigger("parallel", "全库并行同步", {
                    scope: "full",
                    lane: "all",
                    mode: "delta",
                  })}
                disabled={triggering() !== null}
                class="inline-flex items-center gap-1.5 bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
              >
                <RefreshCw
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {triggering() === "parallel" ? "同步中…" : "全库并行同步"}
                </span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleTrigger("web", "仅同步 Web", {
                    scope: "full",
                    lane: "web",
                    mode: "delta",
                  })}
                disabled={triggering() !== null}
                class="inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <Globe
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>{triggering() === "web" ? "同步中…" : "仅同步 Web"}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleTrigger("wenku", "仅同步文库", {
                    scope: "full",
                    lane: "wenku",
                    mode: "delta",
                  })}
                disabled={triggering() !== null}
                class="inline-flex items-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <Library
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {triggering() === "wenku" ? "同步中…" : "仅同步文库"}
                </span>
              </button>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <div
                class="inline-flex items-center border border-[var(--border-hairline)]"
                role="group"
                aria-label="同步通道筛选"
              >
                <For each={LANE_FILTERS}>
                  {(filter) => (
                    <button
                      type="button"
                      onClick={() => setLaneFilter(filter.value)}
                      aria-pressed={laneFilter() === filter.value}
                      class={`px-2 py-1 text-[11px] transition-colors ${
                        laneFilter() === filter.value
                          ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                          : "bg-[var(--bg-canvas)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {filter.label}
                    </button>
                  )}
                </For>
              </div>
              <button
                type="button"
                onClick={() =>
                  void handleTrigger("check_retranslations", "检查重译", {
                    scope: "full",
                    lane: laneFilter(),
                    mode: "check_retranslations",
                  })}
                disabled={triggering() !== null}
                class="border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {triggering() === "check_retranslations"
                  ? "检查中…"
                  : "检查重译"}
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleTrigger("force_full", "强制全量重下", {
                    scope: "full",
                    lane: laneFilter(),
                    mode: "force_full",
                  })}
                disabled={triggering() !== null}
                class="border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {triggering() === "force_full" ? "同步中…" : "强制全量重下"}
              </button>
            </div>

            <Show when={triggerFeedback()}>
              {(message) => (
                <span class="text-[11px] text-[var(--ink-muted)]">
                  {message()}
                </span>
              )}
            </Show>
            <Show when={triggerError()}>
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

          <div class="flex flex-col gap-1 text-[12px] sm:items-end sm:text-right">
            <div class="text-[var(--ink-primary)]">
              {schedule().enabled
                ? `自动同步：每 ${schedule().intervalHours} 小时`
                : "自动同步：已关闭"}
            </div>
            <div class="text-[11px] tabular-nums text-[var(--ink-muted)]">
              下次计划：{formatLocalDateTime(schedule().nextRunAt)}
            </div>
            <div class="text-[11px] tabular-nums text-[var(--ink-muted)]">
              上次执行：{formatLocalDateTime(schedule().lastRunAt)}
            </div>
            <A
              href="/settings"
              class="inline-flex items-center gap-1 self-end text-[11px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)] sm:self-end"
            >
              <span>调整计划</span>
              <ArrowRight
                size={12}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
            </A>
          </div>
        </div>
      </section>

      <section class="mt-6">
        <div class="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border-hairline)] pb-2">
          <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
            并行同步通道
          </h2>
          <span class="text-[11px] text-[var(--ink-muted)]">
            Web 与文库独立调度，可同时运行
          </span>
        </div>
        <div class="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2">
          <SyncLaneCard lane="web" snapshot={webLane()} />
          <SyncLaneCard lane="wenku" snapshot={wenkuLane()} />
        </div>
      </section>

      <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
            在线收藏集同步控制
          </h2>
          <span class="text-[11px] text-[var(--ink-muted)]">
            按在线收藏集单独开关全库同步
          </span>
        </div>
        <div class="mt-3">
          <RemoteFoldersSyncPanel compact />
        </div>
      </section>

      <Show when={autoRetryQueue().length > 0}>
        <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
          <div class="flex flex-wrap items-center gap-2">
            <Clock
              size={15}
              strokeWidth={1.5}
              class="shrink-0 text-[var(--ink-secondary)]"
              aria-hidden="true"
            />
            <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
              自动重试队列{" "}
              <span class="tabular-nums text-[12px] font-normal text-[var(--ink-muted)]">
                ({autoRetryQueue().length})
              </span>
            </h2>
          </div>
          <p class="mt-1 text-[11px] text-[var(--ink-muted)]">
            网络或服务端错误自动指数退避重试，最多 3 次
          </p>
          <ul class="mt-2 border-t border-[var(--border-hairline)]">
            <For each={autoRetryQueue()}>
              {(item) => (
                <li class="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-[var(--border-hairline)] px-1 py-2 text-[12px] last:border-b-0">
                  <span class="shrink-0 bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
                    {LANE_LABELS[item.lane] ?? item.lane}
                  </span>
                  <Show
                    when={isBookRouteKey(item.bookKey)}
                    fallback={
                      <span class="min-w-0 truncate text-[var(--ink-primary)]">
                        {item.title || item.bookKey}
                      </span>
                    }
                  >
                    <A
                      href={`/books/${encodeURIComponent(item.bookKey)}`}
                      class="min-w-0 truncate text-[var(--ink-primary)] underline-offset-4 transition-colors hover:underline"
                    >
                      {item.title || item.bookKey}
                    </A>
                  </Show>
                  <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-secondary)]">
                    第 {item.attempt}/{item.maxAttempts} 次重试
                  </span>
                  <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                    下次重试 {formatLocalTime(item.nextRetryAt)}
                  </span>
                  <span class="min-w-0 flex-1 break-words text-[11px] text-[var(--ink-muted)]">
                    <span style={{ color: "var(--ink-sakura)" }}>
                      {item.lastErrorCode}
                    </span>
                    {item.lastErrorMessage ? ` · ${item.lastErrorMessage}` : ""}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>

      <Show when={manualRetryQueue().length > 0}>
        <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
          <div class="flex flex-wrap items-center gap-2">
            <TriangleAlert
              size={15}
              strokeWidth={1.5}
              class="shrink-0 text-[var(--ink-sakura)]"
              aria-hidden="true"
            />
            <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
              待手动重试{" "}
              <span class="tabular-nums text-[12px] font-normal text-[var(--ink-muted)]">
                ({manualRetryQueue().length})
              </span>
            </h2>
          </div>
          <p class="mt-1 text-[11px] text-[var(--ink-muted)]">
            自动重试 3 次仍失败的任务，可手动重新执行或移除
          </p>

          <div class="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleManualRetry("all")}
              disabled={retryBusy() !== null}
              class="inline-flex items-center gap-1 bg-[var(--ink-primary)] px-2.5 py-1 text-[11px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
            >
              <RotateCcw
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>{retryBusy() === "all" ? "重试中…" : "全部重试"}</span>
            </button>
            <Show
              when={manualRetryQueue().some((item) => item.lane === "web")}
            >
              <button
                type="button"
                onClick={() =>
                  void handleManualRetry("lane:web", { lane: "web" })}
                disabled={retryBusy() !== null}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <RotateCcw
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {retryBusy() === "lane:web" ? "重试中…" : "仅重试 Web"}
                </span>
              </button>
            </Show>
            <Show
              when={manualRetryQueue().some((item) => item.lane === "wenku")}
            >
              <button
                type="button"
                onClick={() =>
                  void handleManualRetry("lane:wenku", { lane: "wenku" })}
                disabled={retryBusy() !== null}
                class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                <RotateCcw
                  size={13}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
                <span>
                  {retryBusy() === "lane:wenku" ? "重试中…" : "仅重试文库"}
                </span>
              </button>
            </Show>
            <button
              type="button"
              onClick={() => void handleDismissRetry("clear")}
              disabled={retryBusy() !== null}
              class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-50"
            >
              <Trash2
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>{retryBusy() === "clear" ? "清除中…" : "清空队列"}</span>
            </button>
            <Show when={retryFeedback()}>
              {(message) => (
                <span class="text-[11px] text-[var(--ink-secondary)]">
                  {message()}
                </span>
              )}
            </Show>
            <Show when={retryError()}>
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

          <ul class="mt-2 border-t border-[var(--border-hairline)]">
            <For each={manualRetryQueue()}>
              {(item) => (
                <li class="flex flex-col gap-1.5 border-b border-[var(--border-hairline)] px-1 py-2.5 text-[12px] last:border-b-0">
                  <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span class="shrink-0 bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
                      {LANE_LABELS[item.lane] ?? item.lane}
                    </span>
                    <Show
                      when={isBookRouteKey(item.bookKey)}
                      fallback={
                        <span class="min-w-0 truncate text-[var(--ink-primary)]">
                          {item.title || item.bookKey}
                        </span>
                      }
                    >
                      <A
                        href={`/books/${encodeURIComponent(item.bookKey)}`}
                        class="min-w-0 truncate text-[var(--ink-primary)] underline-offset-4 transition-colors hover:underline"
                      >
                        {item.title || item.bookKey}
                      </A>
                    </Show>
                    <span class="shrink-0 text-[11px] text-[var(--ink-secondary)]">
                      {MODE_LABELS[item.mode] ?? item.mode}
                    </span>
                    <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-secondary)]">
                      累计失败 {item.attempts} 次
                    </span>
                    <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                      最后失败 {formatLocalDateTime(item.lastFailedAt)}
                    </span>
                    <div class="ml-auto flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void handleManualRetry(`item:${item.bookKey}`, {
                            bookKey: item.bookKey,
                          })}
                        disabled={retryBusy() !== null}
                        class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                      >
                        <RotateCcw
                          size={12}
                          strokeWidth={1.5}
                          class="shrink-0"
                          aria-hidden="true"
                        />
                        <span>重试</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void handleDismissRetry(`item:${item.bookKey}`, {
                            bookKey: item.bookKey,
                          })}
                        disabled={retryBusy() !== null}
                        class="inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] disabled:opacity-40"
                      >
                        <X
                          size={12}
                          strokeWidth={1.5}
                          class="shrink-0"
                          aria-hidden="true"
                        />
                        <span>移除</span>
                      </button>
                    </div>
                  </div>
                  <div class="break-words text-[11px] text-[var(--ink-muted)]">
                    <span style={{ color: "var(--ink-sakura)" }}>
                      {item.lastErrorCode}
                    </span>
                    {item.lastErrorMessage ? ` · ${item.lastErrorMessage}` : ""}
                  </div>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>

      <Show
        when={manualRetryQueue().length === 0 &&
          (retryFeedback() || retryError())}
      >
        <div class="mt-4 flex flex-wrap items-center gap-2 border-b border-[var(--border-hairline)] pb-4 text-[11px]">
          <Show when={retryFeedback()}>
            {(message) => (
              <span class="text-[var(--ink-secondary)]">{message()}</span>
            )}
          </Show>
          <Show when={retryError()}>
            {(message) => (
              <span style={{ color: "var(--ink-sakura)" }} role="alert">
                {message()}
              </span>
            )}
          </Show>
        </div>
      </Show>

      <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
            实时日志
          </h2>
          <div
            class="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="日志筛选"
          >
            <For each={LOG_FILTERS}>
              {(filter) => (
                <button
                  type="button"
                  onClick={() => setLogFilter(filter.value)}
                  aria-pressed={logFilter() === filter.value}
                  class={`px-2 py-0.5 text-[11px] transition-colors ${
                    logFilter() === filter.value
                      ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                      : "bg-[var(--bg-surface)] text-[var(--ink-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {filter.label}
                </button>
              )}
            </For>
          </div>
        </div>

        <Show
          when={visibleLogs().length > 0}
          fallback={
            <p class="py-8 text-center text-[12px] text-[var(--ink-muted)]">
              暂无同步日志
            </p>
          }
        >
          <ul class="mt-2 max-h-[420px] overflow-y-auto border-t border-[var(--border-hairline)]">
            <For each={visibleLogs()}>
              {(entry) => (
                <li
                  class={`flex flex-wrap items-baseline gap-x-2.5 gap-y-1 border-b border-[var(--border-hairline)] px-1 py-2 text-[12px] last:border-b-0 ${
                    isQuietLog(entry) || isSoftNotice(entry)
                      ? "bg-[var(--bg-surface)]"
                      : ""
                  }`}
                >
                  <span class="shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                    {formatLocalTime(entry.ts)}
                  </span>
                  <span
                    class="inline-flex shrink-0 items-center gap-1 text-[11px]"
                    style={{ color: logLevelColor(entry) }}
                  >
                    <span
                      class="inline-block h-1.5 w-1.5"
                      style={{ "background-color": logLevelColor(entry) }}
                      aria-hidden="true"
                    />
                    {logLevelLabel(entry)}
                  </span>
                  <span
                    class="min-w-0 flex-1 break-words"
                    style={{
                      color: isQuietLog(entry) || isSoftNotice(entry)
                        ? "var(--ink-secondary)"
                        : entry.level === "error"
                        ? "var(--ink-sakura)"
                        : "var(--ink-primary)",
                    }}
                  >
                    {entry.message}
                  </span>
                  <Show when={entry.bookKey}>
                    {(key) => (
                      <A
                        href={`/books/${encodeURIComponent(key())}`}
                        class="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)]"
                      >
                        <span>查看书籍</span>
                        <ArrowRight
                          size={12}
                          strokeWidth={1.5}
                          class="shrink-0"
                          aria-hidden="true"
                        />
                      </A>
                    )}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <section class="mt-6">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
            最近同步历史
          </h2>
          <span class="text-[11px] tabular-nums text-[var(--ink-muted)]">
            {history().length} 条
          </span>
        </div>

        <Show
          when={history().length > 0}
          fallback={
            <p class="py-8 text-center text-[12px] text-[var(--ink-muted)]">
              暂无同步记录
            </p>
          }
        >
          <div class="mt-2 overflow-x-auto border-t border-[var(--border-hairline)]">
            <table class="w-full min-w-[740px] border-collapse text-left text-[12px] tabular-nums">
              <thead>
                <tr class="border-b border-[var(--border-hairline)] text-[10px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  <th class="py-2 pr-3 font-normal">开始时间</th>
                  <th class="py-2 pr-3 font-normal">通道</th>
                  <th class="py-2 pr-3 font-normal">范围 / 触发</th>
                  <th class="py-2 pr-3 font-normal">状态</th>
                  <th class="py-2 pr-3 font-normal">检查 / 更新</th>
                  <th class="py-2 pr-3 font-normal">章节</th>
                  <th class="py-2 pr-3 font-normal">卷</th>
                  <th class="py-2 pr-3 font-normal">警告</th>
                  <th class="py-2 font-normal">备注</th>
                </tr>
              </thead>
              <tbody>
                <For each={history()}>
                  {(run) => (
                    <tr class="border-b border-[var(--border-hairline)] align-top text-[var(--ink-secondary)] last:border-b-0">
                      <td class="whitespace-nowrap py-2 pr-3">
                        {formatLocalDateTime(run.startedAt)}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {run.lane === "web"
                          ? "Web"
                          : run.lane === "wenku"
                          ? "文库"
                          : "—"}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {SCOPE_LABELS[run.scope] ?? run.scope}
                        {" · "}
                        {TRIGGER_LABELS[run.trigger] ?? run.trigger}
                      </td>
                      <td
                        class="whitespace-nowrap py-2 pr-3"
                        style={run.status === "failed"
                          ? { color: "var(--ink-sakura)" }
                          : undefined}
                      >
                        {HISTORY_STATUS_LABELS[run.status] ?? run.status}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {run.booksChecked} / {run.booksUpdated}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {run.chaptersDownloaded}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {run.volumesMerged}
                      </td>
                      <td class="whitespace-nowrap py-2 pr-3">
                        {run.warningsCount}
                      </td>
                      <td class="min-w-[160px] break-words py-2">
                        <Show
                          when={run.errorMessage}
                          fallback={
                            <span class="text-[var(--ink-muted)]">—</span>
                          }
                        >
                          {(message) => (
                            <span style={{ color: "var(--ink-sakura)" }}>
                              {message()}
                            </span>
                          )}
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>
    </div>
  );
}

export default SyncCenterPage;
