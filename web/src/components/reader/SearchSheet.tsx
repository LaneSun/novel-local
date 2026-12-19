// Write.as in-book search sheet: auto-focused query input, language scope,
// debounced 300ms search (or immediate on Enter), grouped results with
// highlighted match context.

import {
  For,
  Show,
  createEffect,
  createSignal,
  on,
  onCleanup,
} from "solid-js";
import { Search, X } from "lucide-solid";
import type {
  InBookSearchResponse,
  SearchHitItem,
  SearchSectionGroup,
} from "@shared/api.ts";
import type { LangKey } from "@shared/models.ts";
import { api } from "../../lib/api_client.ts";
import { AdaptiveSheet } from "../layout/AdaptiveSheet.tsx";

export interface SearchHitSelection {
  volumeKey: string | null;
  sectionIndex: number;
  pairIndex: number | null;
  lang: string;
  match: string;
  occurrenceInScope: number;
  sectionTitle: string;
}

export interface SearchSheetProps {
  open: boolean;
  onClose: () => void;
  bookKey: string;
  currentVolumeKey?: string | null;
  isMultiLang: boolean;
  onSelectHit: (hit: SearchHitSelection) => void;
}

type SearchLangScope = "all" | LangKey;

const LANG_SCOPE_TABS: { value: SearchLangScope; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "sakura", label: "Sakura" },
  { value: "gpt", label: "GPT" },
  { value: "jp", label: "日文" },
];

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "搜索失败";
}

function langTag(lang: string): string {
  switch (lang) {
    case "sakura":
      return "Sakura";
    case "gpt":
      return "GPT";
    case "jp":
      return "JP";
    default:
      return "正文";
  }
}

function langTagClass(lang: string): string {
  switch (lang) {
    case "sakura":
      return "text-[var(--ink-sakura)]";
    case "gpt":
      return "text-[var(--ink-gpt)]";
    default:
      return "text-[var(--ink-muted)]";
  }
}

export function SearchSheet(props: SearchSheetProps) {
  const [query, setQuery] = createSignal("");
  const [lang, setLang] = createSignal<SearchLangScope>("all");
  const [result, setResult] = createSignal<InBookSearchResponse | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  let inputRef: HTMLInputElement | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  let requestSeq = 0;

  function clearDebounce(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearFocusTimer(): void {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  }

  const effectiveLang = (): "all" | LangKey | "plain" =>
    props.isMultiLang ? lang() : "plain";

  async function runSearch(): Promise<void> {
    const q = query().trim();
    if (!q) {
      requestSeq++;
      setLoading(false);
      setError(null);
      setResult(null);
      return;
    }
    const seq = ++requestSeq;
    setLoading(true);
    setError(null);
    try {
      const res = await api.searchBook(props.bookKey, {
        q,
        lang: effectiveLang(),
        volumeKey: props.currentVolumeKey ?? undefined,
        limit: 150,
      });
      if (seq !== requestSeq) return;
      setResult(res);
    } catch (err) {
      if (seq !== requestSeq) return;
      setResult(null);
      setError(errorMessage(err));
    } finally {
      if (seq === requestSeq) setLoading(false);
    }
  }

  function submitNow(): void {
    clearDebounce();
    void runSearch();
  }

  function emitHit(group: SearchSectionGroup, hit: SearchHitItem): void {
    props.onSelectHit({
      volumeKey: group.volumeKey ?? null,
      sectionIndex: group.sectionIndex,
      pairIndex: hit.pairIndex ?? null,
      lang: hit.lang,
      match: hit.match,
      occurrenceInScope: hit.occurrenceInScope,
      sectionTitle: group.sectionTitle,
    });
  }

  // Auto-focus query input each time the sheet opens.
  createEffect(
    on(
      () => props.open,
      (open) => {
        clearFocusTimer();
        if (!open) return;
        focusTimer = setTimeout(() => {
          focusTimer = null;
          if (!props.open || !inputRef) return;
          inputRef.focus();
          if (query().length > 0) {
            try {
              inputRef.select();
            } catch {
              // ignore selection failures
            }
          }
        }, 40);
      },
    ),
  );

  // Debounced 300ms search while the sheet is open.
  createEffect(
    on(
      () => [
        props.open,
        query().trim(),
        props.isMultiLang ? lang() : "plain",
        props.bookKey,
        props.currentVolumeKey ?? "",
      ] as const,
      ([open]) => {
        clearDebounce();
        if (!open) {
          requestSeq++;
          setLoading(false);
          return;
        }
        const q = query().trim();
        if (!q) {
          requestSeq++;
          setLoading(false);
          setError(null);
          setResult(null);
          return;
        }
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void runSearch();
        }, 300);
      },
    ),
  );

  onCleanup(() => {
    clearDebounce();
    clearFocusTimer();
    requestSeq++;
  });

  const totalCountLabel = () => {
    const res = result();
    if (!res) return "";
    return `共 ${res.totalHits} 处`;
  };

  return (
    <AdaptiveSheet
      open={props.open}
      onClose={props.onClose}
      title="书内搜索"
      side="right"
      nonOccluding={false}
      widthClass="md:w-[400px]"
    >
      <div class="min-h-full">
        <div class="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
          <div class="px-3 pb-2 pt-3">
            <div class="relative">
              <Search
                size={14}
                strokeWidth={1.5}
                class="pointer-events-none absolute left-2.5 top-1/2 shrink-0 -translate-y-1/2 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
              <input
                ref={(el) => {
                  inputRef = el;
                }}
                type="search"
                value={query()}
                placeholder="搜索本书内容…"
                aria-label="书内搜索关键词"
                onInput={(e) => setQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submitNow();
                  }
                }}
                class="w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] py-2 pl-8 pr-8 text-[13px] text-[var(--ink-primary)] outline-none transition-colors placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)]"
              />
              <Show when={query().length > 0}>
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    inputRef?.focus();
                  }}
                  aria-label="清空搜索关键词"
                  title="清空"
                  class="absolute right-1.5 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
                >
                  <X
                    size={14}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </Show>
            </div>
          </div>

          <div class="flex items-center justify-between gap-2 px-3 pb-2.5">
            <div class="flex min-w-0 items-center gap-1">
              <Show
                when={props.isMultiLang}
                fallback={
                  <span
                    class="whitespace-nowrap px-1.5 py-0.5 text-[11px] text-[var(--ink-secondary)]"
                    data-lang="plain"
                  >
                    正文
                  </span>
                }
              >
                <For each={LANG_SCOPE_TABS}>
                  {(tab) => (
                    <button
                      type="button"
                      aria-pressed={lang() === tab.value}
                      onClick={() => setLang(tab.value)}
                      class={`whitespace-nowrap px-1.5 py-0.5 text-[11px] transition-colors ${
                        lang() === tab.value
                          ? "bg-[var(--ink-primary)] text-[var(--bg-canvas)]"
                          : "text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {tab.label}
                    </button>
                  )}
                </For>
              </Show>
            </div>

            <Show when={result()}>
              <span class="shrink-0 whitespace-nowrap tabular-nums text-[11px] text-[var(--ink-muted)]">
                {totalCountLabel()}
                <Show when={result()?.truncated}> · 已截断</Show>
              </span>
            </Show>
          </div>
        </div>

        <Show when={error()}>
          {(message) => (
            <div class="border-b border-[var(--border-hairline)] px-4 py-3 text-[12px] text-[var(--ink-secondary)]">
              <span>{message()}</span>
              <button
                type="button"
                onClick={() => submitNow()}
                class="ml-2 text-[var(--ink-primary)] underline underline-offset-4"
              >
                重试
              </button>
            </div>
          )}
        </Show>

        <Show when={loading()}>
          <div class="px-4 py-6 text-center text-[12px] text-[var(--ink-muted)]">
            搜索中…
          </div>
        </Show>

        <Show when={!loading() && !error() && query().trim().length === 0}>
          <div class="px-5 py-10 text-center text-[12px] leading-relaxed text-[var(--ink-muted)]">
            输入关键词后按 Enter 搜索全书
          </div>
        </Show>

        <Show
          when={!loading() && !error() && query().trim().length > 0 &&
            result() !== null}
        >
          <Show
            when={(result()?.totalHits ?? 0) > 0 &&
              (result()?.groups.length ?? 0) > 0}
            fallback={
              <div class="px-4 py-10 text-center text-[12px] text-[var(--ink-muted)]">
                未找到匹配内容
              </div>
            }
          >
            <Show when={result()?.indexed === false}>
              <div class="border-b border-[var(--border-hairline)] px-4 py-2 text-[11px] text-[var(--ink-muted)]">
                搜索索引构建中，结果可能不完整
              </div>
            </Show>

            <For each={result()?.groups ?? []}>
              {(group) => (
                <div class="border-b border-[var(--border-hairline)]">
                  <div class="flex items-center justify-between gap-2 bg-[var(--bg-surface)] px-4 py-1.5">
                    <span class="min-w-0 truncate text-[11px] font-medium text-[var(--ink-secondary)]">
                      {group.sectionTitle ||
                        `第 ${group.sectionIndex + 1} 节`}
                    </span>
                    <span class="shrink-0 tabular-nums text-[10px] text-[var(--ink-muted)]">
                      {group.hits.length}
                    </span>
                  </div>
                  <div>
                    <For each={group.hits}>
                      {(hit) => (
                        <button
                          type="button"
                          onClick={() => emitHit(group, hit)}
                          class="block w-full border-b border-[var(--border-hairline)] px-4 py-2.5 text-left transition-colors last:border-b-0 hover:bg-[var(--bg-surface)]"
                        >
                          <div class="mb-1 flex items-center gap-1.5 text-[10px]">
                            <span
                              class={`uppercase tracking-[0.08em] ${
                                langTagClass(hit.lang)
                              }`}
                            >
                              {langTag(hit.lang)}
                            </span>
                            <Show when={hit.pairIndex !== null}>
                              <span class="tabular-nums text-[var(--ink-muted)]">
                                #{hit.pairIndex! + 1}
                              </span>
                            </Show>
                          </div>
                          <div class="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                            <span>{hit.pre}<mark class="bg-[var(--selection-bg)] text-[var(--ink-primary)] font-medium px-0.5">{hit.match}</mark>{hit.post}</span>
                          </div>
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              )}
            </For>
          </Show>
        </Show>
      </div>
    </AdaptiveSheet>
  );
}

export default SearchSheet;
