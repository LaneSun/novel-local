// Write.as editorial table-of-contents sheet:
//   - Optional Wenku volume switcher strip (only ready volumes clickable).
//   - Filter input + locate-current action.
//   - Volume/arc grouped chapter list with active left hairline bar and S/G badges.

import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { Crosshair, Search } from "lucide-solid";
import type { WenkuVolumeDto } from "@shared/api.ts";
import { AdaptiveSheet } from "../layout/AdaptiveSheet.tsx";

export interface TocItem {
  sectionIndex: number;
  title: string;
  titleJp?: string | null;
  volumeTitle?: string | null;
  volumeCoverUrl?: string | null;
  chapterId?: string | null;
  hasSakura?: boolean;
  hasGpt?: boolean;
  hasJp?: boolean;
  depth?: number;
}

export interface TocSheetProps {
  open: boolean;
  onClose: () => void;
  items: TocItem[];
  currentSectionIndex: number;
  volumes?: WenkuVolumeDto[];
  currentVolumeKey?: string | null;
  onSelectSection: (sectionIndex: number) => void;
  onSelectVolume?: (volumeKey: string) => void;
}

interface TocGroup {
  key: string;
  volumeTitle: string | null;
  volumeCoverUrl?: string | null;
  items: TocItem[];
}

function VolumeCoverThumb(props: { url?: string | null; class?: string }) {
  const [failed, setFailed] = createSignal(false);
  const url = () => {
    const raw = typeof props.url === "string" ? props.url.trim() : "";
    return raw;
  };
  createEffect(
    on(
      url,
      () => setFailed(false),
      { defer: true },
    ),
  );
  return (
    <Show when={url().length > 0 && !failed()}>
      <img
        src={url()}
        alt=""
        loading="lazy"
        decoding="async"
        aria-hidden="true"
        onError={() => setFailed(true)}
        class={`h-6 w-4 shrink-0 object-cover ${props.class ?? ""}`}
      />
    </Show>
  );
}

function normalizeForFilter(value: string): string {
  return value.trim().toLowerCase();
}

function volumeStatusLabel(status: WenkuVolumeDto["status"]): string {
  if (status === "untranslated_remote_only") return "仅远程 · 未翻译";
  if (status === "pending") return "处理中";
  return "";
}

export function TocSheet(props: TocSheetProps) {
  const [query, setQuery] = createSignal("");
  const itemRefs = new Map<number, HTMLButtonElement>();
  let locateTimer: ReturnType<typeof setTimeout> | null = null;

  const filteredItems = createMemo<TocItem[]>(() => {
    const needle = normalizeForFilter(query());
    const items = props.items ?? [];
    if (!needle) return items;
    return items.filter((item) => {
      const haystack = `${item.title ?? ""} ${item.titleJp ?? ""} ${
        item.volumeTitle ?? ""
      }`.toLowerCase();
      return haystack.includes(needle);
    });
  });

  const groups = createMemo<TocGroup[]>(() => {
    const out: TocGroup[] = [];
    let current: TocGroup | null = null;
    for (const item of filteredItems()) {
      const volumeTitle =
        typeof item.volumeTitle === "string" && item.volumeTitle.trim().length > 0
          ? item.volumeTitle.trim()
          : null;
      const volumeCoverUrl = typeof item.volumeCoverUrl === "string" &&
          item.volumeCoverUrl.trim().length > 0
        ? item.volumeCoverUrl.trim()
        : null;
      if (
        !current || current.volumeTitle !== volumeTitle ||
        (current.volumeCoverUrl ?? null) !== volumeCoverUrl
      ) {
        current = {
          key: `${volumeTitle ?? ""}:${volumeCoverUrl ?? ""}:${item.sectionIndex}:${out.length}`,
          volumeTitle,
          volumeCoverUrl,
          items: [],
        };
        out.push(current);
      }
      current.items.push(item);
    }
    return out;
  });

  const hasVolumes = () =>
    Array.isArray(props.volumes) && props.volumes.length > 0;

  function clearLocateTimer(): void {
    if (locateTimer !== null) {
      clearTimeout(locateTimer);
      locateTimer = null;
    }
  }

  function scrollToCurrent(smooth: boolean): void {
    const el = itemRefs.get(props.currentSectionIndex);
    if (!el) return;
    try {
      el.scrollIntoView({
        block: "center",
        behavior: smooth ? "smooth" : "auto",
      });
    } catch {
      try {
        el.scrollIntoView();
      } catch {
        // ignore geometry failures
      }
    }
  }

  function locateCurrent(): void {
    if (query().length > 0) setQuery("");
    clearLocateTimer();
    locateTimer = setTimeout(() => {
      locateTimer = null;
      scrollToCurrent(true);
    }, 30);
  }

  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) {
          clearLocateTimer();
          return;
        }
        clearLocateTimer();
        locateTimer = setTimeout(() => {
          locateTimer = null;
          scrollToCurrent(false);
        }, 60);
      },
    ),
  );

  onCleanup(() => {
    clearLocateTimer();
  });

  return (
    <AdaptiveSheet
      open={props.open}
      onClose={props.onClose}
      title="目录"
      side="left"
      nonOccluding={false}
      widthClass="md:w-[360px]"
    >
      <div class="min-h-full">
        <div class="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
          <Show when={hasVolumes()}>
            <div
              class="flex gap-1 overflow-x-auto border-b border-[var(--border-hairline)] px-3 py-2"
              aria-label="文库卷切换"
            >
              <For each={props.volumes ?? []}>
                {(vol) => {
                  const ready = () => vol.status === "ready";
                  const active = () => vol.volumeKey === props.currentVolumeKey;
                  const label = () =>
                    vol.titleZh?.trim() || vol.title?.trim() || vol.volumeKey;
                  return (
                    <button
                      type="button"
                      disabled={!ready()}
                      aria-pressed={ready() ? active() : undefined}
                      title={ready()
                        ? label()
                        : `${label()}（${volumeStatusLabel(vol.status)}）`}
                      onClick={() => {
                        if (!ready()) return;
                        props.onSelectVolume?.(vol.volumeKey);
                      }}
                      class={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2 py-1 text-[11px] transition-colors ${
                        !ready()
                          ? "cursor-not-allowed text-[var(--ink-muted)] opacity-45"
                          : active()
                          ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      <VolumeCoverThumb url={vol.coverUrl} />
                      <span>{label()}</span>
                      <Show when={!ready()}>
                        <span class="text-[10px]">
                          {vol.status === "untranslated_remote_only"
                            ? "未译"
                            : "待处理"}
                        </span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          <div class="flex items-center gap-2 px-3 py-2.5">
            <div class="relative min-w-0 flex-1">
              <Search
                size={13}
                strokeWidth={1.5}
                class="pointer-events-none absolute left-2.5 top-1/2 shrink-0 -translate-y-1/2 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
                placeholder="筛选章节…"
                aria-label="筛选章节"
                class="w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] py-1.5 pl-7 pr-2.5 text-[12px] text-[var(--ink-primary)] outline-none transition-colors placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
              />
            </div>
            <button
              type="button"
              onClick={locateCurrent}
              class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2 py-1.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
            >
              <Crosshair
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              定位当前
            </button>
          </div>
        </div>

        <Show
          when={filteredItems().length > 0}
          fallback={
            <div class="px-4 py-10 text-center text-[12px] text-[var(--ink-muted)]">
              {query().trim().length > 0 ? "没有匹配的章节" : "暂无目录"}
            </div>
          }
        >
          <div>
            <For each={groups()}>
              {(group) => (
                <div>
                  <Show when={group.volumeTitle}>
                    <div class="flex items-center gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-surface)] px-4 py-1.5 text-[10px] font-medium uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                      <VolumeCoverThumb url={group.volumeCoverUrl} />
                      <span class="min-w-0 truncate">{group.volumeTitle}</span>
                    </div>
                  </Show>
                  <For each={group.items}>
                    {(item) => {
                      const active = () =>
                        item.sectionIndex === props.currentSectionIndex;
                      const jpTitle = () => {
                        const raw = item.titleJp;
                        return typeof raw === "string" && raw.trim().length > 0
                          ? raw.trim()
                          : "";
                      };
                      const depth = () => Math.max(0, item.depth ?? 0);
                      return (
                        <button
                          type="button"
                          ref={(el) => {
                            itemRefs.set(item.sectionIndex, el);
                          }}
                          onClick={() => props.onSelectSection(item.sectionIndex)}
                          aria-current={active() ? "location" : undefined}
                          class={`flex w-full items-start gap-2 border-l-2 pr-3.5 py-2.5 text-left transition-colors ${
                            active()
                              ? "border-[var(--ink-primary)] bg-[var(--bg-surface)] text-[var(--ink-primary)]"
                              : "border-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                          }`}
                          style={{
                            "padding-left": `${13 + Math.min(depth(), 4) * 12}px`,
                          }}
                        >
                          <span class="min-w-0 flex-1">
                            <span class="block text-[12px] leading-snug">
                              {item.title}
                            </span>
                            <Show
                              when={jpTitle().length > 0 &&
                                jpTitle() !== item.title}
                            >
                              <span class="mt-0.5 block truncate text-[10px] text-[var(--ink-muted)]">
                                {jpTitle()}
                              </span>
                            </Show>
                          </span>
                          <Show when={item.hasSakura || item.hasGpt}>
                            <span class="mt-0.5 flex shrink-0 items-center gap-1 text-[10px] font-medium">
                              <Show when={item.hasSakura}>
                                <span
                                  style={{ color: "var(--ink-sakura)" }}
                                  title="Sakura 译文"
                                >
                                  S
                                </span>
                              </Show>
                              <Show when={item.hasGpt}>
                                <span
                                  style={{ color: "var(--ink-gpt)" }}
                                  title="GPT 译文"
                                >
                                  G
                                </span>
                              </Show>
                            </span>
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </AdaptiveSheet>
  );
}

export default TocSheet;
