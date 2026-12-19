// Single multiplexed EventSource('/api/events') manager with exponential
// backoff reconnect (1s -> 2s -> 5s -> 15s), visibilitychange refresh, and
// full coverage of every ServerSseEvent variant from shared/sse.ts.

import { createSignal } from "solid-js";
import type {
  AuthStatusDto,
  RebuildStateSnapshotDto,
  SyncJobSummaryDto,
  SyncLogEntryDto,
  SyncStateSnapshotDto,
  SyncTriggerRequest,
} from "@shared/api.ts";
import type { SyncRunRecord } from "@shared/models.ts";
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
  return {
    activeJob: null,
    queue: [],
    schedule: {
      enabled: false,
      intervalHours: 24,
      lastRunAt: null,
      nextRunAt: null,
    },
    recentLogs: [],
    history: [],
  };
}

function capLogs(logs: SyncLogEntryDto[]): SyncLogEntryDto[] {
  if (logs.length <= MAX_RECENT_LOGS) return logs;
  return logs.slice(logs.length - MAX_RECENT_LOGS);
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
      setSync({
        ...event.sync,
        queue: event.sync.queue ?? [],
        recentLogs: capLogs(event.sync.recentLogs ?? []),
        history: event.sync.history ?? [],
      });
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
        const base = prev ?? emptySyncSnapshot();
        const queue = event.queue ?? [];
        if (isTerminal) {
          const activeJob = base.activeJob &&
              base.activeJob.jobId !== event.job.jobId
            ? base.activeJob
            : null;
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
            ...(base.history ?? []).filter((item) =>
              item.jobId !== record.jobId
            ),
          ].slice(0, MAX_HISTORY);
          return { ...base, activeJob, queue, history };
        }

        if (event.type === "sync.job_queued") {
          const activeJob = base.activeJob ??
            (event.job.status === "running" ? event.job : null);
          return { ...base, activeJob, queue };
        }

        // started / paused / resumed
        return { ...base, activeJob: event.job, queue };
      });
      return;
    }

    case "sync.phase_changed": {
      setSync((prev) => {
        if (!prev?.activeJob) return prev;
        if (prev.activeJob.jobId !== event.jobId) return prev;
        return {
          ...prev,
          activeJob: { ...prev.activeJob, phase: event.phase },
        };
      });
      return;
    }

    case "sync.book_progress": {
      setSync((prev) => {
        if (!prev?.activeJob) return prev;
        if (prev.activeJob.jobId !== event.jobId) return prev;
        return {
          ...prev,
          activeJob: {
            ...prev.activeJob,
            booksChecked: event.booksChecked,
            booksTotal: event.booksTotal,
            currentBookKey: event.bookKey,
            currentBookTitle: event.title,
            currentBookStage: event.stage,
            currentUnitDone: event.completedUnits,
            currentUnitTotal: event.totalUnits,
          },
        };
      });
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
    const snapshot = syncResult.value;
    setSync({
      ...snapshot,
      queue: snapshot.queue ?? [],
      recentLogs: capLogs(snapshot.recentLogs ?? []),
      history: snapshot.history ?? [],
    });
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
): Promise<{ status: "started" | "queued" | "coalesced"; jobId: string }> {
  const res = await api.triggerSync(req);
  void refreshSnapshots();
  return res;
}

async function pauseSync(): Promise<{ ok: boolean }> {
  const res = await api.pauseSync();
  if (res.ok) void refreshSnapshots();
  return res;
}

async function resumeSync(): Promise<{ ok: boolean }> {
  const res = await api.resumeSync();
  if (res.ok) void refreshSnapshots();
  return res;
}

async function cancelSync(): Promise<{ ok: boolean }> {
  const res = await api.cancelSync();
  if (res.ok) void refreshSnapshots();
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
  connect,
  disconnect,
  refreshSnapshots,
  onBookUpdated,
  triggerSync,
  pauseSync,
  resumeSync,
  cancelSync,
  reloadAuth,
};

export type SyncStore = typeof syncStore;

export function useSyncStore(): SyncStore {
  return syncStore;
}
