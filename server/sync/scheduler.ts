// 24-hour Novelia auto-sync scheduler (Wave 2B)
//
// Persists nextScheduledRunAt in state/sync-status.json, handles missed-run
// catch-up after a startup grace period, supports hot reconfiguration, and
// uses 32-bit-safe capped timers for long intervals.

import type { SyncStateSnapshotDto } from "@shared/api.ts";
import type { SyncSettings } from "@shared/prefs.ts";
import type { ServerSseEvent } from "@shared/sse.ts";
import type { NovelStore } from "../storage/store.ts";
import type { SseEventHub } from "./event_hub.ts";
import type { SyncEngine } from "./engine.ts";

const MAX_TIMEOUT_MS = 2_147_000_000;
const DEFAULT_STARTUP_GRACE_MS = 60_000;
const DEFAULT_JITTER_MAX_MS = 15 * 60_000;

export interface SyncSchedulerOptions {
  store: NovelStore;
  engine: SyncEngine;
  events: SseEventHub;
  now?: () => Date;
  startupGraceMs?: number;
  jitterMaxMs?: number;
  random?: () => number;
}

export class SyncScheduler {
  private readonly store: NovelStore;
  private readonly engine: SyncEngine;
  private readonly events: SseEventHub;
  private readonly nowFn: () => Date;
  private readonly startupGraceMs: number;
  private readonly jitterMaxMs: number;
  private readonly randomFn: () => number;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private stopped = true;
  private enabled = false;
  private intervalHours = 24;
  private lastRunAt: string | null = null;
  private nextRunAt: string | null = null;

  constructor(options: SyncSchedulerOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.events = options.events;
    this.nowFn = options.now ?? (() => new Date());
    this.startupGraceMs = Math.max(
      0,
      options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS,
    );
    this.jitterMaxMs = Math.max(
      0,
      options.jitterMaxMs ?? DEFAULT_JITTER_MAX_MS,
    );
    this.randomFn = options.random ?? Math.random;
    this.engine.setScheduleProvider(() => this.getScheduleSnapshot());
  }

  private nowDate(): Date {
    return this.nowFn();
  }

  private nowIso(): string {
    return this.nowDate().toISOString();
  }

  private computeNextDelayMs(): number {
    const interval = Number.isFinite(this.intervalHours)
      ? this.intervalHours
      : 24;
    const base = interval * 3_600_000;
    const jitter = Math.round((this.randomFn() * 2 - 1) * this.jitterMaxMs);
    return Math.max(0, base + jitter);
  }

  private clearTimer(): void {
    this.generation += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private armTimerAt(targetMs: number): void {
    this.clearTimer();
    if (this.stopped) return;
    const generation = this.generation;
    const nowMs = this.nowDate().getTime();
    const remaining = Math.max(0, targetMs - nowMs);
    const capped = remaining > MAX_TIMEOUT_MS;
    const delay = capped ? MAX_TIMEOUT_MS : remaining;
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return;
      this.timer = null;
      if (this.stopped) return;
      if (capped) {
        this.armTimerAt(targetMs);
        return;
      }
      void this.handleFire(generation);
    }, delay);
  }

  private emitScheduleUpdated(): void {
    const event: ServerSseEvent = {
      type: "sync.schedule_updated",
      ts: this.nowIso(),
      schedule: this.getScheduleSnapshot(),
    };
    this.events.publish(event);
  }

  private async persistNextRun(
    nextRunIso: string | null,
    lastRunIso?: string | null,
  ): Promise<void> {
    const disk = await this.store.readSyncStatus();
    const last = lastRunIso !== undefined
      ? lastRunIso
      : (disk.lastScheduledRunAt ?? null);
    await this.store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: last,
      nextScheduledRunAt: nextRunIso,
      history: Array.isArray(disk.history) ? disk.history : [],
    });
    if (lastRunIso !== undefined) {
      this.lastRunAt = lastRunIso;
    }
  }

  async start(): Promise<void> {
    this.stopped = true;
    this.clearTimer();

    const settings = await this.store.readSettings();
    const status = await this.store.readSyncStatus();
    this.enabled = settings.sync.autoSyncEnabled;
    this.intervalHours = settings.sync.autoSyncIntervalHours;
    this.lastRunAt = status.lastScheduledRunAt ?? null;
    this.stopped = false;

    if (!this.enabled) {
      this.nextRunAt = null;
      if (status.nextScheduledRunAt !== null) {
        await this.persistNextRun(null);
      }
      this.emitScheduleUpdated();
      return;
    }

    const nowMs = this.nowDate().getTime();
    const storedRaw = status.nextScheduledRunAt;
    const storedMs = typeof storedRaw === "string" ? Date.parse(storedRaw) : NaN;

    if (Number.isFinite(storedMs)) {
      if (storedMs <= nowMs) {
        const catchUpMs = nowMs + this.startupGraceMs;
        this.nextRunAt = new Date(catchUpMs).toISOString();
        await this.persistNextRun(this.nextRunAt);
        this.armTimerAt(catchUpMs);
      } else {
        this.nextRunAt = storedRaw;
        this.armTimerAt(storedMs);
      }
    } else {
      const targetMs = nowMs + this.computeNextDelayMs();
      this.nextRunAt = new Date(targetMs).toISOString();
      await this.persistNextRun(this.nextRunAt);
      this.armTimerAt(targetMs);
    }
    this.emitScheduleUpdated();
  }

  private async handleFire(expectedGeneration: number): Promise<void> {
    if (this.stopped || expectedGeneration !== this.generation) return;
    const firedAt = this.nowDate();
    const lastRunIso = firedAt.toISOString();
    this.lastRunAt = lastRunIso;

    const nextTargetMs = firedAt.getTime() + this.computeNextDelayMs();
    this.nextRunAt = new Date(nextTargetMs).toISOString();

    try {
      await this.persistNextRun(this.nextRunAt, lastRunIso);
    } catch {
      // Keep the scheduler alive even if persistence fails transiently.
    }

    if (this.stopped || expectedGeneration !== this.generation) return;

    try {
      this.engine.trigger({ scope: "full", mode: "delta" }, "scheduled");
    } catch {
      // Trigger failures must not kill the scheduler loop.
    }
    this.emitScheduleUpdated();
    if (this.enabled && !this.stopped) {
      this.armTimerAt(nextTargetMs);
    }
  }

  async reconfigure(syncSettings: SyncSettings): Promise<void> {
    this.stopped = true;
    this.clearTimer();

    const disk = await this.store.readSyncStatus();
    this.enabled = syncSettings.autoSyncEnabled;
    this.intervalHours = syncSettings.autoSyncIntervalHours;
    this.lastRunAt = disk.lastScheduledRunAt ?? this.lastRunAt;
    this.stopped = false;

    if (!this.enabled) {
      this.nextRunAt = null;
      await this.persistNextRun(null);
      this.emitScheduleUpdated();
      return;
    }

    const nowMs = this.nowDate().getTime();
    const targetMs = nowMs + this.computeNextDelayMs();
    this.nextRunAt = new Date(targetMs).toISOString();
    await this.persistNextRun(this.nextRunAt);
    this.armTimerAt(targetMs);
    this.emitScheduleUpdated();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  getScheduleSnapshot(): SyncStateSnapshotDto["schedule"] {
    return {
      enabled: this.enabled,
      intervalHours: this.intervalHours,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
    };
  }
}
