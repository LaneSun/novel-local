// Quiet hairline status strip under Masthead, visible only while the library
// index is rebuilding (phase1 / phase2 / reconciling).

import { RefreshCw } from "lucide-solid";
import { Show } from "solid-js";
import type { RebuildStateSnapshotDto } from "@shared/api.ts";
import { useSyncStore } from "../../stores/sync.ts";

function phaseLabel(state: RebuildStateSnapshotDto["state"]): string {
  switch (state) {
    case "phase1":
      return "扫描书库";
    case "phase2":
      return "构建搜索索引";
    case "reconciling":
      return "校准索引";
    default:
      return "";
  }
}

export function RebuildBanner() {
  const syncStore = useSyncStore();

  const current = () => {
    const rebuild = syncStore.rebuild();
    if (!rebuild || rebuild.state === "ready") return null;
    return rebuild;
  };

  const ratio = () => {
    const rebuild = current();
    if (!rebuild || !Number.isFinite(rebuild.total) || rebuild.total <= 0) {
      return 0;
    }
    return Math.min(1, Math.max(0, rebuild.processed / rebuild.total));
  };

  return (
    <Show when={current()}>
      {(rebuild) => (
        <div
          class="border-b border-[var(--border-hairline)] bg-[var(--bg-surface)]"
          role="status"
          aria-live="polite"
        >
          <div class="mx-auto flex max-w-[1080px] items-center justify-between gap-3 px-4 py-1.5 text-[12px] text-[var(--ink-secondary)] sm:px-6">
            <div class="flex min-w-0 items-center gap-2">
              <RefreshCw
                size={13}
                strokeWidth={1.5}
                class="shrink-0 animate-spin"
                aria-hidden="true"
              />
              <span class="truncate tabular-nums">
                正在重建索引 ({rebuild().processed} / {rebuild().total})
              </span>
              <span class="hidden text-[11px] text-[var(--ink-muted)] sm:inline">
                {phaseLabel(rebuild().state)}
              </span>
              <Show when={rebuild().message}>
                <span class="hidden truncate text-[11px] text-[var(--ink-muted)] md:inline">
                  · {rebuild().message}
                </span>
              </Show>
            </div>
            <span class="shrink-0 tabular-nums text-[11px] text-[var(--ink-muted)]">
              {Math.round(ratio() * 100)}%
            </span>
          </div>
          <div
            class="h-[1px] w-full overflow-hidden bg-[var(--border-hairline)]"
            aria-hidden="true"
          >
            <div
              class="h-full bg-[var(--ink-primary)] transition-[width] duration-300"
              style={{ width: `${ratio() * 100}%` }}
            />
          </div>
        </div>
      )}
    </Show>
  );
}

export default RebuildBanner;
