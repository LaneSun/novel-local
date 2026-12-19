// Editorial hairline end-of-chapter strip shown at the bottom of the reader in
// scrolled flow when the user reaches the end of a section.

import { A } from "@solidjs/router";
import { ArrowRight } from "lucide-solid";
import { Show } from "solid-js";

export interface ScrolledEndCardProps {
  visible: boolean;
  hasNextSection: boolean;
  nextSectionTitle?: string | null;
  nextVolume?: { volumeKey: string; title: string } | null;
  bookKey: string;
  onNextSection: () => void;
  onNextVolume?: (volumeKey: string) => void;
}

export function ScrolledEndCard(props: ScrolledEndCardProps) {
  const nextTitle = () => {
    const raw = props.nextSectionTitle;
    return typeof raw === "string" ? raw.trim() : "";
  };

  const nextVolume = () => (!props.hasNextSection ? props.nextVolume : null);

  return (
    <Show when={props.visible}>
      <div
        class="fixed bottom-0 left-0 right-0 z-30 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] pb-[env(safe-area-inset-bottom)]"
        role="region"
        aria-label="章节末尾"
      >
        <div class="mx-auto flex max-w-[720px] flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div class="min-w-0">
            <div class="text-[10px] uppercase tracking-[0.18em] text-[var(--ink-muted)]">
              章节末尾
            </div>
            <Show
              when={props.hasNextSection}
              fallback={
                <Show
                  when={nextVolume()}
                  fallback={
                    <div class="mt-1 font-editorial text-[14px] text-[var(--ink-secondary)]">
                      已读完当前内容
                    </div>
                  }
                >
                  {(vol) => (
                    <div class="mt-1 truncate font-editorial text-[14px] text-[var(--ink-primary)]">
                      下一卷 · {vol().title}
                    </div>
                  )}
                </Show>
              }
            >
              <div class="mt-1 truncate font-editorial text-[14px] text-[var(--ink-primary)]">
                下一章{nextTitle().length > 0 ? ` · ${nextTitle()}` : ""}
              </div>
            </Show>
          </div>

          <div class="flex shrink-0 flex-wrap items-center gap-2">
            <Show when={props.hasNextSection}>
              <button
                type="button"
                onClick={() => props.onNextSection()}
                class="inline-flex max-w-[240px] items-center gap-1 truncate border border-[var(--ink-primary)] bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-colors hover:bg-[var(--bg-canvas)] hover:text-[var(--ink-primary)]"
              >
                <span class="truncate">下一章</span>
                <ArrowRight
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </button>
            </Show>

            <Show when={nextVolume()}>
              {(vol) => (
                <button
                  type="button"
                  onClick={() => props.onNextVolume?.(vol().volumeKey)}
                  class="inline-flex max-w-[240px] items-center gap-1 truncate border border-[var(--ink-primary)] bg-[var(--ink-primary)] px-3 py-1.5 text-[12px] text-[var(--bg-canvas)] transition-colors hover:bg-[var(--bg-canvas)] hover:text-[var(--ink-primary)]"
                  title={`下一卷：${vol().title}`}
                >
                  <span class="truncate">下一卷 · {vol().title}</span>
                  <ArrowRight
                    size={14}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                </button>
              )}
            </Show>

            <A
              href={`/books/${encodeURIComponent(props.bookKey)}`}
              class="px-2 py-1.5 text-[12px] text-[var(--ink-secondary)] underline-offset-4 transition-colors hover:text-[var(--ink-primary)] hover:underline"
            >
              返回书籍详情
            </A>
          </div>
        </div>
      </div>
    </Show>
  );
}

export default ScrolledEndCard;
