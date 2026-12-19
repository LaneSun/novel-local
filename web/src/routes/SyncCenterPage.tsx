// Write.as sync center: calm account status, manual/scheduled sync bar,
// live job + queue progress, filterable logs, and hairline history table.

import { A } from "@solidjs/router";
import { For, Show, createSignal, onMount } from "solid-js";
import type {
  SyncJobSummaryDto,
  SyncLogEntryDto,
  SyncMode,
} from "@shared/api.ts";
import { useSyncStore } from "../stores/sync.ts";

const PHASE_LABELS: Record<SyncJobSummaryDto["phase"], string> = {
  idle: "空闲",
  authenticating: "认证中",
  fetching_folders: "拉取收藏夹",
  diffing_library: "比对差异",
  syncing_web: "同步 Web 小说",
  syncing_wenku: "同步文库小说",
};

const JOB_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  paused: "已暂停",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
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

export function SyncCenterPage() {
  const syncStore = useSyncStore();

  const [triggering, setTriggering] = createSignal<SyncMode | null>(null);
  const [triggerFeedback, setTriggerFeedback] = createSignal<string | null>(
    null,
  );
  const [triggerError, setTriggerError] = createSignal<string | null>(null);

  const [reloadingAuth, setReloadingAuth] = createSignal(false);
  const [reloadFeedback, setReloadFeedback] = createSignal<string | null>(
    null,
  );
  const [reloadError, setReloadError] = createSignal<string | null>(null);

  const [jobActionBusy, setJobActionBusy] = createSignal(false);
  const [jobActionError, setJobActionError] = createSignal<string | null>(
    null,
  );

  const [logFilter, setLogFilter] = createSignal<
    "all" | "change" | "warn" | "error"
  >("all");

  const auth = () => syncStore.auth();
  const schedule = () => {
    const current = syncStore.sync()?.schedule;
    return current ??
      { enabled: false, intervalHours: 24, lastRunAt: null, nextRunAt: null };
  };
  const activeJob = () => syncStore.sync()?.activeJob ?? null;
  const queue = () => syncStore.sync()?.queue ?? [];
  const recentLogs = () => syncStore.sync()?.recentLogs ?? [];
  const history = () => syncStore.sync()?.history ?? [];

  const visibleLogs = (): SyncLogEntryDto[] => {
    const filter = logFilter();
    const newestFirst = [...recentLogs()].reverse();
    if (filter === "all") return newestFirst;
    return newestFirst.filter((entry) => entry.level === filter);
  };

  async function handleTrigger(mode: SyncMode): Promise<void> {
    if (triggering() !== null) return;
    setTriggering(mode);
    setTriggerError(null);
    setTriggerFeedback(null);
    try {
      const result = await syncStore.triggerSync({ scope: "full", mode });
      const statusText = result.status === "started"
        ? "已开始"
        : result.status === "queued"
        ? "已加入队列"
        : "已有相同任务运行中";
      setTriggerFeedback(`${MODE_LABELS[mode]}：${statusText}`);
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

  async function handleJobAction(
    action: "pause" | "resume" | "cancel",
  ): Promise<void> {
    if (jobActionBusy()) return;
    setJobActionBusy(true);
    setJobActionError(null);
    try {
      const result = action === "pause"
        ? await syncStore.pauseSync()
        : action === "resume"
        ? await syncStore.resumeSync()
        : await syncStore.cancelSync();
      if (!result.ok) {
        setJobActionError("操作未生效：任务状态可能已变化");
      }
    } catch (err) {
      setJobActionError(errorMessage(err));
    } finally {
      setJobActionBusy(false);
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
          <div class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleTrigger("delta")}
                disabled={triggering() !== null}
                class="bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85 disabled:opacity-50"
              >
                {triggering() === "delta" ? "同步中…" : "全库增量同步"}
              </button>
              <button
                type="button"
                onClick={() => void handleTrigger("check_retranslations")}
                disabled={triggering() !== null}
                class="border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {triggering() === "check_retranslations"
                  ? "检查中…"
                  : "检查重译"}
              </button>
              <button
                type="button"
                onClick={() => void handleTrigger("force_full")}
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
              class="text-[11px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)]"
            >
              调整计划 →
            </A>
          </div>
        </div>
      </section>

      <Show when={activeJob()}>
        {(job) => (
          <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
                  当前任务
                </h2>
                <span class="bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--ink-secondary)]">
                  {JOB_STATUS_LABELS[job().status] ?? job().status}
                </span>
                <span class="text-[11px] text-[var(--ink-muted)]">
                  {SCOPE_LABELS[job().scope] ?? job().scope}
                  {" · "}
                  {TRIGGER_LABELS[job().trigger] ?? job().trigger}
                  {" · "}
                  {MODE_LABELS[job().mode] ?? job().mode}
                </span>
              </div>
              <span class="text-[11px] text-[var(--ink-muted)]">
                任务阶段：{PHASE_LABELS[job().phase] ?? job().phase}
              </span>
            </div>

            <div class="mt-4 flex flex-col gap-4">
              <div class="flex flex-col gap-1.5">
                <div class="flex flex-wrap items-baseline justify-between gap-2 text-[12px]">
                  <span class="min-w-0 text-[var(--ink-primary)]">
                    <Show
                      when={job().currentBookTitle}
                      fallback={
                        <span class="text-[var(--ink-muted)]">
                          等待处理书籍…
                        </span>
                      }
                    >
                      <Show
                        when={job().currentBookKey}
                        fallback={<span>{job().currentBookTitle}</span>}
                      >
                        {(key) => (
                          <A
                            href={`/books/${encodeURIComponent(key())}`}
                            class="underline-offset-4 transition-colors hover:underline"
                          >
                            {job().currentBookTitle}
                          </A>
                        )}
                      </Show>
                    </Show>
                  </span>
                  <span class="shrink-0 text-[11px] text-[var(--ink-muted)]">
                    阶段：{stageLabel(job().currentBookStage)}
                  </span>
                </div>
                <div
                  class="h-[2px] w-full overflow-hidden bg-[var(--border-hairline)]"
                  aria-hidden="true"
                >
                  <div
                    class="h-full bg-[var(--ink-primary)] transition-[width] duration-300"
                    style={{
                      width: `${
                        progressPct(
                          job().currentUnitDone,
                          job().currentUnitTotal,
                        )
                      }%`,
                    }}
                  />
                </div>
                <div class="flex items-center justify-between text-[11px] tabular-nums text-[var(--ink-muted)]">
                  <span>当前书籍单元</span>
                  <span>
                    {job().currentUnitDone} / {job().currentUnitTotal}
                  </span>
                </div>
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
                  onClick={() => void handleJobAction("pause")}
                  disabled={jobActionBusy() || job().status !== "running"}
                  class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                >
                  暂停
                </button>
                <button
                  type="button"
                  onClick={() => void handleJobAction("resume")}
                  disabled={jobActionBusy() || job().status !== "paused"}
                  class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                >
                  继续
                </button>
                <button
                  type="button"
                  onClick={() => void handleJobAction("cancel")}
                  disabled={jobActionBusy() ||
                    !["queued", "running", "paused"].includes(job().status)}
                  class="border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--ink-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-40"
                >
                  取消
                </button>
                <Show when={jobActionError()}>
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
          </section>
        )}
      </Show>

      <Show when={queue().length > 0}>
        <section class="mt-6 border-b border-[var(--border-hairline)] pb-6">
          <h2 class="editorial-title text-[17px] font-medium text-[var(--ink-primary)]">
            等待队列{" "}
            <span class="tabular-nums text-[12px] font-normal text-[var(--ink-muted)]">
              ({queue().length})
            </span>
          </h2>
          <ul class="mt-2">
            <For each={queue()}>
              {(item) => (
                <li class="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border-hairline)] px-1 py-2 text-[12px] last:border-b-0">
                  <span class="text-[var(--ink-primary)]">
                    {SCOPE_LABELS[item.scope] ?? item.scope}
                    {" · "}
                    {MODE_LABELS[item.mode] ?? item.mode}
                  </span>
                  <span class="bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--ink-muted)]">
                    排队中
                  </span>
                  <span class="text-[11px] text-[var(--ink-muted)]">
                    {TRIGGER_LABELS[item.trigger] ?? item.trigger}
                  </span>
                  <Show when={item.targetId}>
                    {(target) => (
                      <span class="truncate text-[11px] text-[var(--ink-muted)]">
                        {target()}
                      </span>
                    )}
                  </Show>
                  <span class="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--ink-muted)]">
                    {formatLocalDateTime(item.queuedAt)}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </section>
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
                        class="shrink-0 text-[11px] text-[var(--ink-secondary)] underline underline-offset-4 transition-colors hover:text-[var(--ink-primary)]"
                      >
                        查看书籍 →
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
            <table class="w-full min-w-[680px] border-collapse text-left text-[12px] tabular-nums">
              <thead>
                <tr class="border-b border-[var(--border-hairline)] text-[10px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                  <th class="py-2 pr-3 font-normal">开始时间</th>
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
