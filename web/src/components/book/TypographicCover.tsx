// Bunkobon editorial typographic cover for coverless Web / TXT / EPUB books.
// Deterministic muted cool tint derived from bookKey. Zero gradients, zero
// rounded corners, zero gaudy colors.

import { Show, createMemo } from "solid-js";
import type { BookKind, LocalBookFormat } from "@shared/models.ts";

export interface TypographicCoverProps {
  bookKey: string;
  title: string;
  author?: string | null;
  authors?: string[];
  kind?: BookKind | null;
  localFormat?: LocalBookFormat | null;
  format?: LocalBookFormat | null;
  compact?: boolean;
  decorative?: boolean;
  class?: string;
}

interface CoverTint {
  bg: string;
  ink: string;
  muted: string;
}

// Muted cool slate / ink / sage / dusty-blue bookcloth tints.
const COVER_TINTS: CoverTint[] = [
  { bg: "#2F3B46", ink: "#EDF0F3", muted: "#B7C1CB" }, // cool ink slate
  { bg: "#3B4A57", ink: "#EEF1F4", muted: "#B9C4CE" }, // slate blue
  { bg: "#3E504B", ink: "#EBEFEC", muted: "#B5C4BC" }, // sage ink
  { bg: "#43536B", ink: "#EDF0F5", muted: "#BAC5D4" }, // dusty blue
  { bg: "#4B4D59", ink: "#EEEFF2", muted: "#BFC2CC" }, // cool graphite
  { bg: "#394C5A", ink: "#ECF0F3", muted: "#B6C4CE" }, // deep dusty blue
];

function hashBookKey(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hasCjk(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(text);
}

function microLabel(
  kind?: BookKind | null,
  format?: LocalBookFormat | null,
): string {
  if (kind === "web") return "WEB";
  if (kind === "wenku") return "WENKU";
  if (kind === "local") {
    if (format === "epub") return "EPUB";
    if (format === "txt") return "TXT";
    return "LOCAL";
  }
  if (format === "epub") return "EPUB";
  if (format === "txt") return "TXT";
  return "BOOK";
}

export function TypographicCover(props: TypographicCoverProps) {
  const compact = () => props.compact === true;

  const tint = createMemo<CoverTint>(() => {
    const key = props.bookKey || props.title || "";
    const index = hashBookKey(key) % COVER_TINTS.length;
    return COVER_TINTS[index] ?? COVER_TINTS[0];
  });

  const authorText = () => {
    if (typeof props.author === "string" && props.author.trim().length > 0) {
      return props.author.trim();
    }
    const list = (props.authors ?? []).map((a) => (a ?? "").trim()).filter(
      Boolean,
    );
    return list.join(" / ");
  };

  const label = () =>
    microLabel(props.kind, props.localFormat ?? props.format ?? null);

  const vertical = () => !compact() && hasCjk(props.title);

  return (
    <div
      class={`relative flex h-full w-full aspect-[2/3] select-none flex-col overflow-hidden ${
        compact() ? "p-1.5" : "p-3 sm:p-3.5"
      } ${props.class ?? ""}`}
      style={{
        "background-color": tint().bg,
        "color": tint().ink,
      }}
      role={props.decorative ? undefined : "img"}
      aria-label={props.decorative ? undefined : `${props.title} 封面`}
      aria-hidden={props.decorative ? "true" : undefined}
      title={props.decorative ? undefined : props.title}
    >
      <div class="flex shrink-0 items-center justify-between gap-1">
        <span
          class={`${
            compact() ? "text-[6px]" : "text-[8px] sm:text-[9px]"
          } font-medium uppercase tracking-[0.18em]`}
          style={{ "font-family": "var(--font-sans)", "opacity": 0.74 }}
        >
          {label()}
        </span>
        <span
          class={`${compact() ? "w-3" : "w-5"} h-px shrink-0`}
          style={{ "background-color": tint().ink, "opacity": 0.42 }}
          aria-hidden="true"
        />
      </div>
      <div
        class={`${compact() ? "mt-1" : "mt-2"} h-px w-full shrink-0`}
        style={{ "background-color": tint().ink, "opacity": 0.22 }}
        aria-hidden="true"
      />

      <div class="min-h-0 flex-1 overflow-hidden py-1.5">
        <Show
          when={vertical()}
          fallback={
            <div
              class={`break-words font-medium ${
                compact()
                  ? "line-clamp-2 text-[7.5px] leading-[1.3]"
                  : "line-clamp-4 text-[13px] leading-[1.32] sm:text-[15px]"
              }`}
              style={{ "font-family": "var(--font-serif)" }}
            >
              {props.title}
            </div>
          }
        >
          <div class="flex h-full w-full justify-end overflow-hidden">
            <div
              class="overflow-hidden font-medium text-[13px] sm:text-[14.5px]"
              style={{
                "font-family": "var(--font-serif)",
                "writing-mode": "vertical-rl",
                "text-orientation": "mixed",
                "line-height": "1.42",
                "letter-spacing": "0.03em",
                "max-height": "100%",
              }}
            >
              {props.title}
            </div>
          </div>
        </Show>
      </div>

      <div
        class={`shrink-0 truncate ${
          compact() ? "text-[6px]" : "text-[9px] sm:text-[10px]"
        }`}
        style={{
          "font-family": "var(--font-sans)",
          "color": tint().muted,
          "opacity": 0.9,
        }}
      >
        {authorText()}
      </div>
    </div>
  );
}

export default TypographicCover;
