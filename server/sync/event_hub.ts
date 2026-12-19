// Multiplexed Server-Sent Events hub for GET /api/events.

import type { ServerSseEvent } from "@shared/sse.ts";

type Listener = (event: ServerSseEvent) => void;
type SnapshotEvent = Extract<ServerSseEvent, { type: "system.snapshot" }>;

const KEEPALIVE_INTERVAL_MS = 15_000;

export class SseEventHub {
  private readonly listeners = new Set<Listener>();
  private readonly activeClosers = new Set<() => void>();

  subscribe(onEvent: Listener): () => void {
    this.listeners.add(onEvent);
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  publish(event: ServerSseEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors so one broken subscriber never affects others.
      }
    }
  }

  /** Close all open SSE client streams immediately (used during server shutdown). */
  closeAll(): void {
    for (const close of Array.from(this.activeClosers)) {
      try {
        close();
      } catch {
        // Ignore stream close errors during shutdown.
      }
    }
    this.activeClosers.clear();
  }

  createResponse(initialSnapshot: SnapshotEvent, signal?: AbortSignal): Response {
    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let unsubscribe: (() => void) | null = null;
        let intervalId: ReturnType<typeof setInterval> | null = null;

        const send = (chunk: string): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            cleanupNow();
            return false;
          }
        };

        const onAbort = () => {
          cleanupNow();
          try {
            controller.close();
          } catch {
            // Stream may already be closed/cancelled.
          }
        };

        const cleanupNow = (): void => {
          if (closed) return;
          closed = true;
          this.activeClosers.delete(onAbort);
          if (intervalId !== null) {
            clearInterval(intervalId);
            intervalId = null;
          }
          if (unsubscribe) {
            try {
              unsubscribe();
            } catch {
              // Ignore unsubscribe failures during teardown.
            }
            unsubscribe = null;
          }
          if (signal) {
            try {
              signal.removeEventListener("abort", onAbort);
            } catch {
              // Ignore abort listener teardown failures.
            }
          }
        };

        cleanup = cleanupNow;
        this.activeClosers.add(onAbort);

        // Emit the initial snapshot immediately, then subscribe to live events.
        send(`data: ${JSON.stringify(initialSnapshot)}\n\n`);
        if (closed) return;

        unsubscribe = this.subscribe((event) => {
          send(`data: ${JSON.stringify(event)}\n\n`);
        });

        intervalId = setInterval(() => {
          send(": keepalive\n\n");
        }, KEEPALIVE_INTERVAL_MS);
        try {
          if (typeof intervalId === "number") {
            Deno.unrefTimer(intervalId);
          } else if (
            intervalId &&
            typeof (intervalId as unknown as { unref?: () => void }).unref ===
              "function"
          ) {
            (intervalId as unknown as { unref: () => void }).unref();
          }
        } catch {
          // Timer unref is best-effort.
        }

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
      },
      cancel: () => {
        cleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }
}
