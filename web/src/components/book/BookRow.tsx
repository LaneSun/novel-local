// Write.as compact library list row (default view).

import { A } from "@solidjs/router";
import { For, Show, createSignal } from "solid-js";
import type { BookSummaryDto } from "@shared/api.ts";
import { api } from "../../lib/api_client.ts";
import { TypographicCover } from "./TypographicCover.tsx";

export interface BookRowProps {
  book: BookSummaryDto;
  onFolderClick?: (folderTitle: string) => void;
  class?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function pct(ratio: number): number {
  return Math.round(clamp01(ratio) * 100);
}

export function BookRow(props: BookRowProps) {
  const [imgFailed, setImgFailed] = createSignal(false);

  const detailHref = () => `/books/${encodeURIComponent(props.book.bookKey)}`;
  const readHref = () => `/read/${encodeURIComponent(props.book.bookKey)}`;

  const authorsText = () =>
    (props.book.authors ?? []).map((a) => (a ?? "").trim()).filter(Boolean)
      .join(" / ");

  const kindLabel = () => {
    switch (props.book.kind) {
      case "web":
        return "Web";
      case "wenku":
        return "文库";
      default:
        return "本地";
    }
  };

  const showRatios = () => props.book.kind === "web";

  const fallbackIndicator = () => {
    const book = props.book;
    if (book.kind === "wenku") {
      const units = book.remoteTotalCount > 0
        ? book.remoteTotalCount
        : book.localUnitCount;
      return `${units} 卷`;
    }
    if (book.kind === "local") {
      if (book.localFormat === "epub") return "EPUB";
      const units = book.localUnitCount > 0
        ? book.localUnitCount
        : book.remoteTotalCount;
      return `${units} 章 · TXT`;
    }
    return "本地";
  };

  const progressText = () => {
    const label = props.book.progressLabel;
    if (typeof label === "string" && label.trim().length > 0) return label;
    const fraction = clamp01(props.book.progressFraction);
    return fraction > 0 ? `${Math.round(fraction * 100)}%` : "未读";
  };

  const folderTitles = () =>
    (props.book.folderTitles ?? []).filter((title) =>
      typeof title === "string" && title.length > 0
    );

  return (
    <article
      class={`group flex flex-wrap items-start gap-x-4 gap-y-2.5 border-b border-[var(--border-hairline)] px-2 py-3.5 transition-colors hover:bg-[var(--bg-surface)] sm:flex-nowrap sm:items-center sm:px-3 ${
        props.class ?? ""
      }`}
    >
      <A
        href={detailHref()}
        class="block h-[52px] w-[36px] shrink-0 overflow-hidden bg-[var(--bg-surface)]"
        aria-label={props.book.title}
      >
        <Show
          when={props.book.hasCover && !imgFailed()}
          fallback={
            <TypographicCover
              bookKey={props.book.bookKey}
              title={props.book.title}
              authors={props.book.authors}
              kind={props.book.kind}
              localFormat={props.book.localFormat}
              compact
              decorative
            />
          }
        >
          <img
            src={api.coverUrl(props.book.bookKey, {
              etag: props.book.coverEtag,
            })}
            alt=""
            loading="lazy"
            decoding="async"
            class="h-full w-full object-cover"
            onError={() => setImgFailed(true)}
          />
        </Show>
      </A>

      <div class="min-w-0 flex-1">
        <A
          href={detailHref()}
          class="editorial-title line-clamp-1 text-[16px] font-medium text-[var(--ink-primary)] transition-colors hover:text-[var(--accent-brand)] sm:text-[17px]"
        >
          {props.book.title}
        </A>

        <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--ink-muted)]">
          <Show when={authorsText().length > 0}>
            <span class="max-w-[240px] truncate text-[var(--ink-secondary)]">
              {authorsText()}
            </span>
          </Show>
          <span class="text-[10px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
            {kindLabel()}
          </span>
          <Show when={folderTitles().length > 0}>
            <span class="inline-flex flex-wrap items-center gap-1">
              <For each={folderTitles()}>
                {(title) => (
                  <Show
                    when={props.onFolderClick}
                    fallback={
                      <span class="bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10px] text-[var(--ink-secondary)] group-hover:bg-[var(--bg-subtle)]">
                        {title}
                      </span>
                    }
                  >
                    <button
                      type="button"
                      onClick={() => props.onFolderClick?.(title)}
                      class="bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)] group-hover:bg-[var(--bg-subtle)]"
                    >
                      {title}
                    </button>
                  </Show>
                )}
              </For>
            </span>
          </Show>
        </div>
      </div>

      <div class="flex w-full flex-col gap-1.5 sm:w-auto sm:min-w-[196px] sm:shrink-0 sm:items-end">
        <div class="flex w-full items-center justify-between gap-3 sm:justify-end">
          <div class="flex items-center gap-1.5 whitespace-nowrap text-[11px] tabular-nums">
            <Show
              when={showRatios()}
              fallback={
                <span class="text-[var(--ink-secondary)]">
                  {fallbackIndicator()}
                </span>
              }
            >
              <span style={{ "color": "var(--ink-sakura)" }}>
                Sakura {pct(props.book.sakuraRatio)}%
              </span>
              <span class="text-[var(--ink-muted)]">·</span>
              <span style={{ "color": "var(--ink-gpt)" }}>
                GPT {pct(props.book.gptRatio)}%
              </span>
            </Show>
          </div>
          <A
            href={readHref()}
            class="shrink-0 whitespace-nowrap text-[12px] text-[var(--ink-secondary)] underline-offset-4 transition-colors hover:text-[var(--ink-primary)] hover:underline"
            aria-label={`阅读 ${props.book.title}`}
          >
            阅读
          </A>
        </div>

        <div class="w-full truncate text-[11px] tabular-nums text-[var(--ink-muted)] sm:max-w-[200px] sm:text-right">
          {progressText()}
        </div>

        <div
          class="h-[2px] w-full overflow-hidden bg-[var(--border-hairline)] sm:w-[180px]"
          aria-hidden="true"
        >
          <div
            class="h-full bg-[var(--ink-primary)] transition-[width] duration-300"
            style={{ width: `${clamp01(props.book.progressFraction) * 100}%` }}
          />
        </div>
      </div>
    </article>
  );
}

export default BookRow;
