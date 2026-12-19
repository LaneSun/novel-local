// 52px Write.as editorial masthead: serif wordmark, quiet text nav with a
// crisp 2px active underline, live dual-lane sync indicator, 导入, and theme cycle.

import { A, useLocation } from "@solidjs/router";
import { Moon, Plus, Sun } from "lucide-solid";
import { Show } from "solid-js";
import type { SyncLaneSnapshotDto } from "@shared/api.ts";
import { THEME_PALETTES } from "@shared/prefs.ts";
import { useLibraryStore } from "../../stores/library.ts";
import { usePrefs } from "../../stores/prefs.ts";
import { useSyncStore } from "../../stores/sync.ts";

function laneProgressLabel(
  lane: SyncLaneSnapshotDto | null | undefined,
  name: string,
): string {
  const job = lane?.activeJob ?? null;
  if (!job) return "";
  if (job.status === "paused") return `${name} 已暂停`;
  if (job.booksTotal > 0) return `${name} ${job.booksChecked}/${job.booksTotal}`;
  if (job.currentUnitTotal > 0) {
    return `${name} ${job.currentUnitDone}/${job.currentUnitTotal}`;
  }
  return `${name} 同步中`;
}

export function Masthead() {
  const location = useLocation();
  const library = useLibraryStore();
  const prefsStore = usePrefs();
  const syncStore = useSyncStore();

  const pathname = () => location.pathname;
  const isLibraryActive = () =>
    pathname() === "/" || pathname() === "/books" ||
    pathname().startsWith("/books/");
  const isSyncActive = () =>
    pathname() === "/sync" || pathname().startsWith("/sync/");
  const isSettingsActive = () =>
    pathname() === "/settings" || pathname().startsWith("/settings/");

  const navClass = (active: boolean) =>
    [
      "inline-flex h-full items-center gap-1.5 whitespace-nowrap border-b-2 px-1 text-[12px] sm:px-2 sm:text-[13px] transition-colors",
      active
        ? "border-[var(--ink-primary)] font-medium text-[var(--ink-primary)]"
        : "border-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]",
    ].join(" ");

  const webLane = () => syncStore.webLane();
  const wenkuLane = () => syncStore.wenkuLane();
  const manualRetryCount = () => syncStore.manualRetryQueue().length;
  const activeLaneJobs = () =>
    [webLane().activeJob, wenkuLane().activeJob].filter((
      job,
    ): job is NonNullable<typeof job> => job !== null && job !== undefined);
  const hasActiveLane = () => activeLaneJobs().length > 0;
  const hasRunningLane = () =>
    activeLaneJobs().some((job) => job.status === "running");

  const laneSummary = () =>
    [
      laneProgressLabel(webLane(), "Web"),
      laneProgressLabel(wenkuLane(), "文库"),
    ].filter(Boolean).join(" · ");

  const isDarkTheme = () => {
    const theme = prefsStore.prefs().theme;
    return THEME_PALETTES[theme]?.isDark ?? false;
  };

  const cycleTheme = () => {
    prefsStore.updatePrefs({
      theme: isDarkTheme() ? "cool-white" : "slate-dark",
      followThemeSitewide: true,
    });
  };

  return (
    <header class="sticky top-0 z-40 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
      <div class="mx-auto flex h-[52px] max-w-[1080px] items-stretch justify-between gap-2 px-4 sm:gap-4 sm:px-6">
        <div class="flex shrink-0 items-center">
          <A
            href="/"
            class="editorial-title select-none text-[17px] font-semibold leading-none tracking-[-0.03em] text-[var(--ink-primary)] sm:text-[19px]"
            aria-label="novel. 首页"
          >
            novel<span style={{ "color": "var(--accent-brand)" }}>.</span>
          </A>
        </div>

        <div class="flex min-w-0 flex-1 items-stretch justify-end gap-1 sm:gap-4">
          <nav
            class="flex items-stretch gap-0.5 sm:gap-1.5"
            aria-label="主导航"
          >
            <A
              href="/"
              class={navClass(isLibraryActive())}
              aria-current={isLibraryActive() ? "page" : undefined}
            >
              书库
            </A>
            <A
              href="/sync"
              class={navClass(isSyncActive())}
              aria-current={isSyncActive() ? "page" : undefined}
            >
              <span>同步</span>
              <Show when={hasActiveLane()}>
                <span
                  class={`inline-block h-[5px] w-[5px] shrink-0 ${
                    hasRunningLane()
                      ? "animate-pulse bg-[var(--accent-brand)]"
                      : "bg-[var(--ink-muted)]"
                  }`}
                  aria-hidden="true"
                />
                <span class="tabular-nums text-[10px] font-normal text-[var(--ink-muted)]">
                  {laneSummary()}
                </span>
              </Show>
              <Show when={!hasActiveLane() && manualRetryCount() > 0}>
                <span
                  class="inline-flex items-center bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] tabular-nums"
                  style={{ color: "var(--ink-sakura)" }}
                >
                  待重试 {manualRetryCount()}
                </span>
              </Show>
            </A>
            <A
              href="/settings"
              class={navClass(isSettingsActive())}
              aria-current={isSettingsActive() ? "page" : undefined}
            >
              设置
            </A>
          </nav>

          <div class="flex items-center gap-0.5 sm:gap-1.5">
            <button
              type="button"
              onClick={() => library.openImportModal()}
              class="inline-flex items-center gap-1 whitespace-nowrap px-1.5 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] sm:px-2 sm:text-[13px]"
              title="导入本地 EPUB / TXT"
            >
              <Plus
                size={14}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span>导入</span>
            </button>
            <button
              type="button"
              onClick={cycleTheme}
              class="inline-flex h-8 w-8 shrink-0 items-center justify-center text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
              aria-label={isDarkTheme() ? "切换到浅色主题" : "切换到深色主题"}
              title={isDarkTheme() ? "切换到浅色主题" : "切换到深色主题"}
            >
              <Show
                when={isDarkTheme()}
                fallback={
                  <Moon
                    size={15}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                }
              >
                <Sun
                  size={15}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </Show>
            </button>
          </div>
        </div>
      </div>
    </header>
  );
}

export default Masthead;
