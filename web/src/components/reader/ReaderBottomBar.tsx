// Fixed Write.as reader bottom bar: optional undo-jump strip, interactive range
// scrubber with live preview while dragging, prev/next chapter controls, and
// Wenku adjacent-volume links.

import { Show, createSignal } from "solid-js";

export interface AdjacentVolumes {
  prev: { volumeKey: string; title: string } | null;
  next: { volumeKey: string; title: string } | null;
}

export interface UndoJumpState {
  sectionIndex: number;
  pairIndex: number | null;
  fraction: number;
  label: string;
}

export interface ReaderBottomBarProps {
  visible: boolean;
  insetRight?: boolean;
  sectionIndex: number;
  sectionCount: number;
  fraction: number;
  chapterLabel: string;
  hasPrevSection: boolean;
  hasNextSection: boolean;
  adjacentVolumes?: AdjacentVolumes | null;
  undoJump?: UndoJumpState | null;
  onPrevSection: () => void;
  onNextSection: () => void;
  onScrubFraction: (fraction: number) => void;
  onNavigateVolume?: (volumeKey: string) => void;
  onUndoJump?: () => void;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function ReaderBottomBar(props: ReaderBottomBarProps) {
  // Non-null only while the user is actively dragging the scrubber.
  const [scrubValue, setScrubValue] = createSignal<number | null>(null);

  const displayFraction = () => {
    const scrubbing = scrubValue();
    return scrubbing !== null ? clamp01(scrubbing) : clamp01(props.fraction);
  };

  const displayPercent = () => Math.round(displayFraction() * 100);

  const rangeValue = () => Math.round(displayFraction() * 1000);

  const sectionCounter = () => {
    if (!Number.isFinite(props.sectionCount) || props.sectionCount <= 0) {
      return "";
    }
    const current = Math.min(
      Math.max(1, props.sectionIndex + 1),
      props.sectionCount,
    );
    return `${current} / ${props.sectionCount} 章`;
  };

  const chapterButtonClass =
    "shrink-0 whitespace-nowrap px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-35";

  const volumeButtonClass =
    "whitespace-nowrap px-1 py-0.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]";

  return (
    <footer
      class={`fixed bottom-0 left-0 z-40 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] pb-[env(safe-area-inset-bottom)] transition-[transform,right] duration-150 ${
        props.insetRight ? "right-0 md:right-[360px]" : "right-0"
      } ${
        props.visible
          ? "translate-y-0"
          : "translate-y-full pointer-events-none"
      }`}
      aria-hidden={!props.visible}
    >
      <Show when={props.undoJump}>
        {(undo) => (
          <button
            type="button"
            onClick={() => props.onUndoJump?.()}
            class="block w-full truncate border-b border-[var(--border-hairline)] px-4 py-1.5 text-left text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] sm:px-6"
            title={`返回原位置：${undo().label}`}
          >
            ↩ 返回原位置（{undo().label}）
          </button>
        )}
      </Show>

      <div class="mx-auto w-full max-w-[1080px] px-3 pb-2 pt-2 sm:px-6">
        <div class="flex items-center justify-between gap-3">
          <span class="min-w-0 flex-1 truncate text-[11px] text-[var(--ink-secondary)]">
            {props.chapterLabel}
          </span>
          <span class="shrink-0 whitespace-nowrap tabular-nums text-[11px]">
            <Show
              when={scrubValue() !== null}
              fallback={
                <span class="text-[var(--ink-muted)]">{displayPercent()}%</span>
              }
            >
              <span class="text-[var(--ink-primary)]">
                预览 {displayPercent()}%
              </span>
            </Show>
          </span>
        </div>

        <div class="mt-1 flex items-center gap-2">
          <button
            type="button"
            onClick={() => props.onPrevSection()}
            disabled={!props.hasPrevSection}
            class={chapterButtonClass}
            title="上一章 ([)"
          >
            ‹ 上一章
          </button>
          <input
            type="range"
            min="0"
            max="1000"
            step="1"
            value={rangeValue()}
            aria-label="阅读进度"
            aria-valuetext={`${displayPercent()}%`}
            onInput={(e) => {
              const raw = Number(e.currentTarget.value);
              if (!Number.isFinite(raw)) return;
              setScrubValue(clamp01(raw / 1000));
            }}
            onChange={(e) => {
              const raw = Number(e.currentTarget.value);
              setScrubValue(null);
              if (!Number.isFinite(raw)) return;
              props.onScrubFraction(clamp01(raw / 1000));
            }}
            onBlur={() => setScrubValue(null)}
            class="min-w-0 flex-1 cursor-pointer accent-[var(--ink-primary)]"
          />
          <button
            type="button"
            onClick={() => props.onNextSection()}
            disabled={!props.hasNextSection}
            class={chapterButtonClass}
            title="下一章 (])"
          >
            下一章 ›
          </button>
        </div>

        <div class="mt-1 flex items-center justify-between gap-3 text-[11px] text-[var(--ink-muted)]">
          <span class="tabular-nums">{sectionCounter()}</span>
          <Show when={props.adjacentVolumes?.prev || props.adjacentVolumes?.next}>
            <div class="flex items-center gap-2">
              <Show when={props.adjacentVolumes?.prev}>
                {(prev) => (
                  <button
                    type="button"
                    onClick={() => props.onNavigateVolume?.(prev().volumeKey)}
                    title={prev().title}
                    class={volumeButtonClass}
                  >
                    ← 上一卷
                  </button>
                )}
              </Show>
              <Show when={props.adjacentVolumes?.next}>
                {(next) => (
                  <button
                    type="button"
                    onClick={() => props.onNavigateVolume?.(next().volumeKey)}
                    title={next().title}
                    class={volumeButtonClass}
                  >
                    下一卷 →
                  </button>
                )}
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </footer>
  );
}

export default ReaderBottomBar;
