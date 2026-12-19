// Polite two-tier token bucket limiter for Novelia API traffic.
// Supports hot config updates, jitter, concurrency caps, abort signals, and
// temporary RPS penalties after upstream 429/503 responses.

export interface TokenBucketLimiterOptions {
  maxConcurrency: number;
  rps: number;
  minJitterMs?: number;
  maxJitterMs?: number;
  minIntervalMs?: number;
}

interface QueuedTask {
  fn: (signal?: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  abortListener?: () => void;
  started: boolean;
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class TokenBucketLimiter {
  private maxConcurrency: number;
  private rps: number;
  private minJitterMs: number;
  private maxJitterMs: number;
  private minIntervalMs: number;

  /** Bucket capacity is 1 token, providing smooth pacing without bursts. */
  private tokens = 1;
  private lastRefillMs = Date.now();
  private penaltyUntilMs = 0;

  private active = 0;
  private readonly queue: QueuedTask[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: TokenBucketLimiterOptions) {
    const normalized = TokenBucketLimiter.normalize(options);
    this.maxConcurrency = normalized.maxConcurrency;
    this.rps = normalized.rps;
    this.minJitterMs = normalized.minJitterMs;
    this.maxJitterMs = normalized.maxJitterMs;
    this.minIntervalMs = normalized.minIntervalMs;
    this.lastRefillMs = Date.now();
  }

  private static normalize(options: TokenBucketLimiterOptions): Required<TokenBucketLimiterOptions> {
    const maxConcurrency = Number.isFinite(options.maxConcurrency)
      ? Math.max(1, Math.floor(options.maxConcurrency))
      : 1;
    const rps = Number.isFinite(options.rps) && options.rps > 0 ? options.rps : 1;
    const minJitterMs = Number.isFinite(options.minJitterMs)
      ? Math.max(0, options.minJitterMs ?? 0)
      : 0;
    const maxJitterMs = Number.isFinite(options.maxJitterMs)
      ? Math.max(minJitterMs, options.maxJitterMs ?? minJitterMs)
      : minJitterMs;
    const minIntervalMs = Number.isFinite(options.minIntervalMs)
      ? Math.max(0, options.minIntervalMs ?? 0)
      : 0;
    return { maxConcurrency, rps, minJitterMs, maxJitterMs, minIntervalMs };
  }

  updateConfig(partial: Partial<TokenBucketLimiterOptions>): void {
    this.refill(Date.now());
    const next = TokenBucketLimiter.normalize({
      maxConcurrency: partial.maxConcurrency ?? this.maxConcurrency,
      rps: partial.rps ?? this.rps,
      minJitterMs: partial.minJitterMs ?? this.minJitterMs,
      maxJitterMs: partial.maxJitterMs ?? this.maxJitterMs,
      minIntervalMs: partial.minIntervalMs ?? this.minIntervalMs,
    });
    this.maxConcurrency = next.maxConcurrency;
    this.rps = next.rps;
    this.minJitterMs = next.minJitterMs;
    this.maxJitterMs = next.maxJitterMs;
    this.minIntervalMs = next.minIntervalMs;
    this.pump();
  }

  penalizeBackoff(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;
    const now = Date.now();
    this.refill(now);
    this.penaltyUntilMs = Math.max(this.penaltyUntilMs, now + durationMs);
    this.pump();
  }

  schedule<T>(
    fn: (signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(createAbortError());

    return new Promise<T>((resolve, reject) => {
      const item: QueuedTask = {
        fn: fn as (signal?: AbortSignal) => Promise<unknown>,
        signal,
        resolve: (value: unknown) => resolve(value as T),
        reject,
        started: false,
      };

      if (signal) {
        const onAbort = () => {
          if (item.started) return;
          const index = this.queue.indexOf(item);
          if (index >= 0) this.queue.splice(index, 1);
          this.detachAbort(item);
          item.started = true;
          reject(createAbortError());
        };
        item.abortListener = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.queue.push(item);
      this.pump();
    });
  }

  private detachAbort(item: QueuedTask): void {
    if (item.signal && item.abortListener) {
      item.signal.removeEventListener("abort", item.abortListener);
    }
    item.abortListener = undefined;
  }

  private baseRps(): number {
    if (this.minIntervalMs > 0) {
      return Math.min(this.rps, 1000 / this.minIntervalMs);
    }
    return this.rps;
  }

  private currentRps(now: number): number {
    const base = this.baseRps();
    return now < this.penaltyUntilMs ? base / 2 : base;
  }

  private refill(now: number): void {
    if (now <= this.lastRefillMs) return;
    let cursor = this.lastRefillMs;
    while (cursor < now) {
      if (cursor < this.penaltyUntilMs) {
        const end = Math.min(now, this.penaltyUntilMs);
        const rate = this.baseRps() / 2;
        this.tokens = Math.min(1, this.tokens + ((end - cursor) / 1000) * rate);
        cursor = end;
      } else {
        const rate = this.baseRps();
        this.tokens = Math.min(1, this.tokens + ((now - cursor) / 1000) * rate);
        cursor = now;
      }
    }
    this.lastRefillMs = now;
  }

  private randomJitterMs(): number {
    if (this.maxJitterMs <= 0) return 0;
    if (this.maxJitterMs <= this.minJitterMs) return this.minJitterMs;
    const span = this.maxJitterMs - this.minJitterMs;
    return this.minJitterMs + Math.random() * span;
  }

  private pump(): void {
    if (this.pumpTimer !== null) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }

    const now = Date.now();
    this.refill(now);

    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const next = this.queue[0];
      if (next.signal?.aborted) {
        this.queue.shift();
        this.detachAbort(next);
        next.started = true;
        next.reject(createAbortError());
        continue;
      }

      if (this.tokens < 1 - 1e-9) {
        const rate = this.currentRps(now);
        const deficit = 1 - this.tokens;
        const waitMs = Math.max(1, Math.ceil((deficit / rate) * 1000));
        this.pumpTimer = setTimeout(() => {
          this.pumpTimer = null;
          this.pump();
        }, waitMs);
        return;
      }

      this.queue.shift();
      this.detachAbort(next);
      next.started = true;
      this.tokens = Math.max(0, this.tokens - 1);
      this.active += 1;
      this.runTask(next);
    }
  }

  private runTask(item: QueuedTask): void {
    const jitterMs = this.randomJitterMs();
    const execute = async (): Promise<unknown> => {
      if (jitterMs > 0) {
        await abortableDelay(jitterMs, item.signal);
      }
      if (item.signal?.aborted) throw createAbortError();
      return await item.fn(item.signal);
    };

    Promise.resolve()
      .then(execute)
      .then(
        (value) => item.resolve(value),
        (error) => item.reject(error),
      )
      .finally(() => {
        this.active -= 1;
        this.pump();
      });
  }
}
