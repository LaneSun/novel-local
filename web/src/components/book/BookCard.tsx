// Write.as borderless editorial grid card. Zero card borders or shadows.

import { A } from "@solidjs/router";
import { Show, createSignal } from "solid-js";
import type { BookSummaryDto } from "@shared/api.ts";
import { api } from "../../lib/api_client.ts";
import { TypographicCover } from "./TypographicCover.tsx";

export interface BookCardProps {
  book: BookSummaryDto;
  class?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function pct(ratio: number): number {
  return Math.round(clamp01(ratio) * 100);
}

export function BookCard(props: BookCardProps) {
  const [imgFailed, setImgFailed] = createSignal(false);

  const detailHref = () => `/books/${encodeURIComponent(props.book.bookKey)}`;

  const authorText = () =>
    (props.book.authors ?? []).map((a) => (a ?? "").trim()).filter(Boolean)
      .join(" / ");

  const primaryCount = () => {
    const book = props.book;
    if (book.kind === "web") {
      const units = book.remoteTotalCount > 0
        ? book.remoteTotalCount
        : book.localUnitCount;
      return `${units} 话`;
    }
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
      return `${units} 章`;
    }
    return "";
  };

  const showRatios = () => props.book.kind !== "local";

  const progressText = () => {
    const label = props.book.progressLabel;
    if (typeof label === "string" && label.trim().length > 0) return label;
    const fraction = clamp01(props.book.progressFraction);
    return fraction > 0 ? `${Math.round(fraction * 100)}%` : "未读";
  };

  return (
    <article class={`group flex flex-col ${props.class ?? ""}`}>
      <A
        href={detailHref()}
        class="relative block aspect-[2/3] w-full overflow-hidden bg-[var(--bg-surface)]"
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
            class="h-full w-full object-cover transition-opacity duration-200 group-hover:opacity-95"
            onError={() => setImgFailed(true)}
          />
        </Show>
      </A>

      <div
        class="h-[2px] w-full overflow-hidden bg-[var(--border-hairline)]"
        aria-hidden="true"
      >
        <div
          class="h-full bg-[var(--ink-primary)] transition-[width] duration-300"
          style={{ width: `${clamp01(props.book.progressFraction) * 100}%` }}
        />
      </div>

      <div class="pt-2.5">
        <A
          href={detailHref()}
          class="editorial-title line-clamp-2 text-[15px] font-medium text-[var(--ink-primary)] transition-colors hover:text-[var(--accent-brand)]"
        >
          {props.book.title}
        </A>
        <div class="mt-1 min-h-[1.15rem] truncate text-[12px] text-[var(--ink-muted)]">
          {authorText()}
        </div>

        <div class="mt-2 flex flex-col gap-1 text-[11px] tabular-nums">
          <div class="flex items-center justify-between gap-2 text-[var(--ink-muted)]">
            <span class="whitespace-nowrap">{primaryCount()}</span>
            <span class="truncate">{progressText()}</span>
          </div>
          <Show when={showRatios()}>
            <div class="flex items-center gap-1.5 text-[10px]">
              <span style={{ "color": "var(--ink-sakura)" }}>
                Sakura {pct(props.book.sakuraRatio)}%
              </span>
              <span class="text-[var(--ink-muted)]">·</span>
              <span style={{ "color": "var(--ink-gpt)" }}>
                GPT {pct(props.book.gptRatio)}%
              </span>
            </div>
          </Show>
        </div>
      </div>
    </article>
  );
}

export default BookCard;
