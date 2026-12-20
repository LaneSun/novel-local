// Single multiplexed EventSource('/api/events') manager with exponential
// backoff reconnect (1s -> 2s -> 5s -> 15s), visibilitychange refresh, and
// full coverage of every ServerSseEvent variant from shared/sse.ts.

import { createSignal } from "solid-js";
import type {
  AuthStatusDto,
  RebuildStateSnapshotDto,
  SyncActiveBookProgressDto,
  SyncJobSummaryDto,
  SyncLogEntryDto,
  SyncRetryDismissRequest,
  SyncRetryRequest,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
  SyncTriggerResponse,
} from "@shared/api.ts";
import type { SyncLane, SyncRunRecord } from "@shared/models.ts";
import type { ServerSseEvent } from "@shared/sse.ts";
import { api } from "../lib/api_client.ts";

export type BookUpdateEvent = Extract<
  ServerSseEvent,
  { type: "sync.book_updated" | "rebuild.completed" }
>;

export type BookUpdatedListener = (event: BookUpdateEvent) => void;

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 15000] as const;
const MAX_RECENT_LOGS = 200;
const MAX_HISTORY = 30;

const [auth, setAuth] = createSignal<AuthStatusDto | null>(null);
const [sync, setSync] = createSignal<SyncStateSnapshotDto | null>(null);
const [rebuild, setRebuild] = createSignal<RebuildStateSnapshotDto | null>(
  null,
);
const [connected, setConnected] = createSignal<boolean>(false);

const bookUpdatedListeners = new Set<BookUpdatedListener>();

let source: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let desiredConnected = false;
let visibilityBound = false;
let nextLocalLogId = -1;

function emptySyncSnapshot(): SyncStateSnapshotDto {
  return normalizeSyncSnapshot(null);
}

function capLogs(logs: SyncLogEntryDto[]): SyncLogEntryDto[] {
  if (logs.length <= MAX_RECENT_LOGS) return logs;
  return logs.slice(logs.length - MAX_RECENT_LOGS);
}

function normalizeSyncSnapshot(
  snapshot: Partial<SyncStateSnapshotDto> | null | undefined,
): SyncStateSnapshotDto {
  const lanes = {
    web: snapshot?.lanes?.web ?? {
      lane: "web" as const,
      activeJob: null,
      queue: [],
    },
    wenku: snapshot?.lanes?.wenku ?? {
      lane: "wenku" as const,
      activeJob: null,
      queue: [],
    },
  };
  const queue = snapshot?.queue ??
    [...lanes.web.queue, ...lanes.wenku.queue];
  return {
    activeJob: snapshot?.activeJob ?? lanes.web.activeJob ??
      lanes.wenku.activeJob ?? null,
    queue,
    lanes,
    autoRetryQueue: snapshot?.autoRetryQueue ?? [],
    manualRetryQueue: snapshot?.manualRetryQueue ?? [],
    schedule: snapshot?.schedule ?? {
      enabled: false,
      intervalHours: 24,
      lastRunAt: null,
      nextRunAt: null,
    },
    recentLogs: capLogs(snapshot?.recentLogs ?? []),
    history: snapshot?.history ?? [],
  };
}

function appendLog(
  snapshot: SyncStateSnapshotDto,
  entry: SyncLogEntryDto,
): SyncStateSnapshotDto {
  const logs = snapshot.recentLogs ?? [];
  if (logs.some((existing) => existing.id === entry.id)) return snapshot;
  return {
    ...snapshot,
    recentLogs: capLogs([...logs, entry]),
  };
}

function notifyBookUpdated(event: BookUpdateEvent): void {
  for (const listener of Array.from(bookUpdatedListeners)) {
    try {
      listener(event);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function runRecordFromJob(
  job: SyncJobSummaryDto,
  fallbackTs: string,
  terminalStatus: SyncRunRecord["status"],
): SyncRunRecord {
  const status: SyncRunRecord["status"] =
    job.status === "completed" || job.status === "failed" ||
      job.status === "cancelled"
      ? job.status
      : terminalStatus;
  return {
    jobId: job.jobId,
    lane: job.lane,
    scope: job.scope,
    trigger: job.trigger,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? fallbackTs,
    status,
    booksChecked: job.booksChecked,
    booksUpdated: job.booksUpdated,
    chaptersDownloaded: job.chaptersDownloaded,
    volumesMerged: job.volumesMerged,
    warningsCount: 0,
    errorMessage: job.errorMessage,
  };
}

function handleServerEvent(event: ServerSseEvent): void {
  switch (event.type) {
    case "system.snapshot": {
      setAuth(event.auth);
      setSync(normalizeSyncSnapshot(event.sync));
      setRebuild(event.rebuild);
      reconnectAttempt = 0;
      return;
    }

    case "auth.status_changed": {
      setAuth(event.auth);
      return;
    }

    case "sync.job_queued":
    case "sync.job_started":
    case "sync.job_paused":
    case "sync.job_resumed":
    case "sync.job_completed":
    case "sync.job_failed":
    case "sync.job_cancelled": {
      const isTerminal = event.type === "sync.job_completed" ||
        event.type === "sync.job_failed" ||
        event.type === "sync.job_cancelled";
      setSync((prev) => {
        const base = normalizeSyncSnapshot(prev);
        const nextLanes: SyncStateSnapshotDto["lanes"] = event.lanes
          ? {
            web: {
              lane: "web",
              activeJob: event.lanes.web.activeJob ?? null,
              queue: event.lanes.web.queue ?? [],
            },
            wenku: {
              lane: "wenku",
              activeJob: event.lanes.wenku.activeJob ?? null,
              queue: event.lanes.wenku.queue ?? [],
            },
          }
          : (() => {
            const targetLane: SyncLane = event.lane ?? event.job.lane ?? "web";
            const currentLane = base.lanes[targetLane];
            const laneQueue = (event.queue ?? []).filter((item) =>
              (item.lane ?? targetLane) === targetLane
            );
            let nextActiveJob: SyncJobSummaryDto | null;
            if (isTerminal) {
              nextActiveJob = currentLane.activeJob &&
                  currentLane.activeJob.jobId !== event.job.jobId
                ? currentLane.activeJob
                : null;
            } else if (
              event.type === "sync.job_queued" &&
              event.job.status !== "running"
            ) {
              nextActiveJob = currentLane.activeJob;
            } else {
              nextActiveJob = event.job;
            }
            return {
              ...base.lanes,
              [targetLane]: {
                ...currentLane,
                lane: targetLane,
                activeJob: nextActiveJob,
                queue: laneQueue,
              },
            };
          })();
        const activeJob = nextLanes.web.activeJob ??
          nextLanes.wenku.activeJob ?? null;
        const queue = event.queue ?? [
          ...nextLanes.web.queue,
          ...nextLanes.wenku.queue,
        ];
        if (isTerminal) {
          const terminalStatus: SyncRunRecord["status"] =
            event.type === "sync.job_completed"
              ? "completed"
              : event.type === "sync.job_failed"
              ? "failed"
              : "cancelled";
          const record = runRecordFromJob(
            event.job,
            event.ts,
            terminalStatus,
          );
          const history = [
            record,
            ...base.history.filter((item) => item.jobId !== record.jobId),
          ].slice(0, MAX_HISTORY);
          return { ...base, lanes: nextLanes, activeJob, queue, history };
        }
        return { ...base, lanes: nextLanes, activeJob, queue };
      });
      return;
    }

    case "sync.phase_changed": {
      setSync((prev) => {
        const base = normalizeSyncSnapshot(prev);
        const updateJob = (
          job: SyncJobSummaryDto | null,
          lane: SyncLane,
        ): SyncJobSummaryDto | null => {
          if (!job || job.jobId !== event.jobId) return job;
          if (event.lane && event.lane !== lane) return job;
          return { ...job, phase: event.phase };
        };
        const nextWebActive = updateJob(base.lanes.web.activeJob, "web");
        const nextWenkuActive = updateJob(base.lanes.wenku.activeJob, "wenku");
        const nextTopActive = base.activeJob &&
            base.activeJob.jobId === event.jobId
          ? { ...base.activeJob, phase: event.phase }
          : base.activeJob;
        if (
          nextWebActive === base.lanes.web.activeJob &&
          nextWenkuActive === base.lanes.wenku.activeJob &&
          nextTopActive === base.activeJob
        ) {
          return prev;
        }
        return {
          ...base,
          activeJob: nextTopActive,
          lanes: {
            web: { ...base.lanes.web, activeJob: nextWebActive },
            wenku: { ...base.lanes.wenku, activeJob: nextWenkuActive },
          },
        };
      });
      return;
    }

    case "sync.book_progress": {
      setSync((prev) => {
        const base = normalizeSyncSnapshot(prev);
        const mergeActiveBooks = (
          job: SyncJobSummaryDto,
        ): SyncActiveBookProgressDto[] => {
          if (Array.isArray(event.activeBooks)) return event.activeBooks;
          const existing = Array.isArray(job.activeBooks)
            ? job.activeBooks.slice()
            : [];
          const previous = existing.find((book) =>
            book.bookKey === event.bookKey
          );
          const entry: SyncActiveBookProgressDto = {
            bookKey: event.bookKey,
            title: event.title,
            stage: event.stage,
            completedUnits: event.completedUnits,
            totalUnits: event.totalUnits,
            startedAt: previous?.startedAt ?? event.ts,
          };
          const index = existing.findIndex((book) =>
            book.bookKey === event.bookKey
          );
          if (index >= 0) existing[index] = entry;
          else existing.push(entry);
          return existing;
        };
        const updateJob = (
          job: SyncJobSummaryDto | null,
        ): SyncJobSummaryDto | null => {
          if (!job || job.jobId !== event.jobId) return job;
          const nextActiveBooks = mergeActiveBooks(job);
          const primary = Array.isArray(event.activeBooks)
            ? (nextActiveBooks[0] ?? null)
            : null;
          return {
            ...job,
            booksChecked: event.booksChecked,
            booksTotal: event.booksTotal,
            currentBookKey: Array.isArray(event.activeBooks)
              ? (primary?.bookKey ?? null)
              : event.bookKey,
            currentBookTitle: Array.isArray(event.activeBooks)
              ? (primary?.title ?? null)
              : event.title,
            currentBookStage: Array.isArray(event.activeBooks)
              ? (primary?.stage ?? null)
              : event.stage,
            currentUnitDone: Array.isArray(event.activeBooks)
              ? (primary?.completedUnits ?? 0)
              : event.completedUnits,
            currentUnitTotal: Array.isArray(event.activeBooks)
              ? (primary?.totalUnits ?? 0)
              : event.totalUnits,
            activeBooks: nextActiveBooks,
          };
        };
        const nextWebActive = updateJob(base.lanes.web.activeJob);
        const nextWenkuActive = updateJob(base.lanes.wenku.activeJob);
        const nextTopActive = updateJob(base.activeJob);
        if (
          nextWebActive === base.lanes.web.activeJob &&
          nextWenkuActive === base.lanes.wenku.activeJob &&
          nextTopActive === base.activeJob
        ) {
          return prev;
        }
        return {
          ...base,
          activeJob: nextTopActive,
          lanes: {
            web: { ...base.lanes.web, activeJob: nextWebActive },
            wenku: { ...base.lanes.wenku, activeJob: nextWenkuActive },
          },
        };
      });
      return;
    }

    case "sync.retry_updated": {
      setSync((prev) => ({
        ...normalizeSyncSnapshot(prev),
        autoRetryQueue: event.autoRetryQueue ?? [],
        manualRetryQueue: event.manualRetryQueue ?? [],
      }));
      return;
    }

    case "sync.book_updated": {
      notifyBookUpdated(event);
      return;
    }

    case "sync.log": {
      setSync((prev) => appendLog(prev ?? emptySyncSnapshot(), event.entry));
      return;
    }

    case "sync.item_warning": {
      setSync((prev) => {
        const entry: SyncLogEntryDto = {
          id: nextLocalLogId--,
          ts: event.ts,
          level: "warn",
          bookKey: event.bookKey,
          code: event.code,
          message: event.message,
        };
        return appendLog(prev ?? emptySyncSnapshot(), entry);
      });
      return;
    }

    case "sync.schedule_updated": {
      setSync((prev) => ({
        ...(prev ?? emptySyncSnapshot()),
        schedule: event.schedule,
      }));
      return;
    }

    case "rebuild.started": {
      setRebuild({
        state: event.phase,
        processed: 0,
        total: event.total,
        message: null,
        lastRebuiltAt: rebuild()?.lastRebuiltAt ?? null,
      });
      return;
    }

    case "rebuild.progress": {
      setRebuild({
        state: event.phase,
        processed: event.processed,
        total: event.total,
        message: event.message,
        lastRebuiltAt: rebuild()?.lastRebuiltAt ?? null,
      });
      return;
    }

    case "rebuild.completed": {
      const previous = rebuild();
      setRebuild({
        state: "ready",
        processed: previous?.total ?? 0,
        total: previous?.total ?? 0,
        message: null,
        lastRebuiltAt: event.lastRebuiltAt,
      });
      notifyBookUpdated(event);
      return;
    }
  }
}

function scheduleReconnect(): void {
  if (!desiredConnected || reconnectTimer !== null) return;
  const index = Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
  const delay = RECONNECT_DELAYS_MS[index];
  reconnectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    openStream();
  }, delay);
}

function openStream(): void {
  if (!desiredConnected || source !== null) return;
  if (typeof EventSource === "undefined") {
    setConnected(false);
    return;
  }
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  let stream: EventSource;
  try {
    stream = new EventSource("/api/events");
  } catch {
    setConnected(false);
    scheduleReconnect();
    return;
  }
  source = stream;

  stream.onopen = () => {
    if (source !== stream) return;
    setConnected(true);
    reconnectAttempt = 0;
  };

  stream.onmessage = (messageEvent: MessageEvent) => {
    if (source !== stream) return;
    let parsed: ServerSseEvent;
    try {
      parsed = JSON.parse(String(messageEvent.data)) as ServerSseEvent;
    } catch {
      return;
    }
    if (
      !parsed || typeof parsed !== "object" ||
      typeof (parsed as { type?: unknown }).type !== "string"
    ) {
      return;
    }
    handleServerEvent(parsed);
  };

  stream.onerror = () => {
    if (source !== stream) return;
    setConnected(false);
    try {
      stream.close();
    } catch {
      // Ignore close failures.
    }
    source = null;
    if (desiredConnected) scheduleReconnect();
  };
}

function onVisibilityChange(): void {
  if (typeof document === "undefined") return;
  if (document.visibilityState !== "visible") return;
  if (!desiredConnected) return;
  if (source === null) {
    reconnectAttempt = 0;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    openStream();
  }
  void refreshSnapshots();
}

function bindVisibility(): void {
  if (visibilityBound || typeof document === "undefined") return;
  document.addEventListener("visibilitychange", onVisibilityChange);
  visibilityBound = true;
}

function unbindVisibility(): void {
  if (!visibilityBound || typeof document === "undefined") return;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  visibilityBound = false;
}

function connect(): void {
  desiredConnected = true;
  bindVisibility();
  if (source === null) {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    openStream();
  }
  if (auth() === null && sync() === null && rebuild() === null) {
    void refreshSnapshots();
  }
}

function disconnect(): void {
  desiredConnected = false;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (source !== null) {
    const current = source;
    source = null;
    try {
      current.close();
    } catch {
      // Ignore close failures.
    }
  }
  setConnected(false);
  unbindVisibility();
}

async function refreshSnapshots(): Promise<void> {
  const [authResult, syncResult, systemResult] = await Promise.allSettled([
    api.getAuthStatus(),
    api.getSyncStatus(),
    api.getSystemInfo(),
  ]);
  if (authResult.status === "fulfilled") {
    setAuth(authResult.value);
  }
  if (syncResult.status === "fulfilled") {
    setSync(normalizeSyncSnapshot(syncResult.value));
  }
  if (systemResult.status === "fulfilled") {
    setRebuild(systemResult.value.rebuild);
  }
}

function onBookUpdated(listener: BookUpdatedListener): () => void {
  bookUpdatedListeners.add(listener);
  return () => {
    bookUpdatedListeners.delete(listener);
  };
}

async function triggerSync(
  req: SyncTriggerRequest,
): Promise<SyncTriggerResponse> {
  const res = await api.triggerSync(req);
  void refreshSnapshots();
  return res;
}

async function pauseSync(lane?: SyncLane): Promise<{ ok: boolean }> {
  const res = await api.pauseSync(lane);
  if (res.ok) void refreshSnapshots();
  return res;
}

async function resumeSync(lane?: SyncLane): Promise<{ ok: boolean }> {
  const res = await api.resumeSync(lane);
  if (res.ok) void refreshSnapshots();
  return res;
}

async function cancelSync(lane?: SyncLane): Promise<{ ok: boolean }> {
  const res = await api.cancelSync(lane);
  if (res.ok) void refreshSnapshots();
  return res;
}

async function retryManualSync(
  req?: SyncRetryRequest,
): Promise<SyncTriggerResponse> {
  const res = await api.retryManualSync(req);
  void refreshSnapshots();
  return res;
}

async function dismissManualRetry(
  req?: SyncRetryDismissRequest,
): Promise<{ removed: number }> {
  const res = await api.dismissManualRetry(req);
  void refreshSnapshots();
  return res;
}

async function reloadAuth(): Promise<AuthStatusDto> {
  const res = await api.reloadAuth();
  setAuth(res);
  return res;
}

const syncStore = {
  auth,
  sync,
  rebuild,
  connected,
  webLane: () => sync()?.lanes?.web ?? {
    lane: "web" as const,
    activeJob: null,
    queue: [],
  },
  wenkuLane: () => sync()?.lanes?.wenku ?? {
    lane: "wenku" as const,
    activeJob: null,
    queue: [],
  },
  autoRetryQueue: () => sync()?.autoRetryQueue ?? [],
  manualRetryQueue: () => sync()?.manualRetryQueue ?? [],
  connect,
  disconnect,
  refreshSnapshots,
  onBookUpdated,
  triggerSync,
  pauseSync,
  resumeSync,
  cancelSync,
  retryManualSync,
  dismissManualRetry,
  reloadAuth,
};

export type SyncStore = typeof syncStore;

export function useSyncStore(): SyncStore {
  return syncStore;
}
