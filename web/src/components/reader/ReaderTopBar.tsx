// Fixed 52px Write.as reader top bar: back link, truncated book/chapter title,
// optional multi-language preset cycle, and quiet TOC / search / settings actions.

import { A } from "@solidjs/router";
import {
  ArrowLeft,
  Languages,
  List,
  Maximize2,
  Minimize2,
  Search,
  SlidersHorizontal,
} from "lucide-solid";
import { Show } from "solid-js";
import type { TranslationPresetId } from "@shared/prefs.ts";

export interface ReaderTopBarProps {
  visible: boolean;
  insetRight?: boolean;
  bookKey: string;
  title: string;
  subtitle?: string | null;
  isMultiLang: boolean;
  translationPreset: TranslationPresetId;
  isFullscreen?: boolean;
  onCycleTranslation: () => void;
  onOpenToc: () => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onToggleFullscreen?: () => void;
}

function presetLabel(preset: TranslationPresetId): string {
  switch (preset) {
    case "zh":
      return "仅中文";
    case "zh-jp":
      return "中+日";
    case "dual-zh":
      return "双译";
    case "jp":
      return "原文";
    default:
      return "译文";
  }
}

export function ReaderTopBar(props: ReaderTopBarProps) {
  const subtitle = () => {
    const raw = props.subtitle;
    return typeof raw === "string" ? raw.trim() : "";
  };

  const actionClass =
    "inline-flex h-7 items-center gap-1 whitespace-nowrap px-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] sm:px-2";

  return (
    <header
      class={`fixed left-0 top-0 z-40 min-h-[52px] border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] pt-[env(safe-area-inset-top)] transition-[transform,right] duration-150 ${
        props.insetRight ? "right-0 md:right-[360px]" : "right-0"
      } ${
        props.visible
          ? "translate-y-0"
          : "-translate-y-full pointer-events-none"
      }`}
      aria-hidden={!props.visible}
    >
      <div class="mx-auto flex h-[52px] max-w-[1080px] items-center justify-between gap-2 px-2 sm:gap-3 sm:px-6">
        <div class="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
          <A
            href={`/books/${encodeURIComponent(props.bookKey)}`}
            class="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap px-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
            aria-label="返回书籍详情"
          >
            <ArrowLeft
              size={14}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span class="hidden sm:inline">返回</span>
          </A>
          <div class="min-w-0 flex-1">
            <div class="editorial-title truncate text-[13px] font-medium leading-tight text-[var(--ink-primary)] sm:text-[14px]">
              {props.title}
            </div>
            <Show when={subtitle().length > 0}>
              <div class="truncate text-[10px] leading-tight text-[var(--ink-muted)] sm:text-[11px]">
                {subtitle()}
              </div>
            </Show>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-0.5 sm:gap-1">
          <Show when={props.isMultiLang}>
            <button
              type="button"
              onClick={() => props.onCycleTranslation()}
              class="inline-flex h-7 items-center gap-1 whitespace-nowrap border border-[var(--border-hairline)] px-1.5 text-[11px] text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)] sm:px-2 sm:text-[12px]"
              title="切换译文显示（快捷键 1-4）"
              aria-label={`切换译文显示，当前：${presetLabel(props.translationPreset)}`}
            >
              <Languages
                size={13}
                strokeWidth={1.5}
                class="shrink-0"
                aria-hidden="true"
              />
              <span class="hidden sm:inline">
                {presetLabel(props.translationPreset)}
              </span>
            </button>
          </Show>
          <button
            type="button"
            onClick={() => props.onOpenToc()}
            class={actionClass}
            title="目录 (T)"
            aria-label="目录"
          >
            <List
              size={14}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span class="hidden sm:inline">目录</span>
          </button>
          <button
            type="button"
            onClick={() => props.onOpenSearch()}
            class={actionClass}
            title="书内搜索 (F / /)"
            aria-label="搜索"
          >
            <Search
              size={14}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span class="hidden sm:inline">搜索</span>
          </button>
          <button
            type="button"
            onClick={() => props.onOpenSettings()}
            class={actionClass}
            title="阅读设置 (S)"
            aria-label="设置"
          >
            <SlidersHorizontal
              size={14}
              strokeWidth={1.5}
              class="shrink-0"
              aria-hidden="true"
            />
            <span class="hidden sm:inline">设置</span>
          </button>
          <Show when={props.onToggleFullscreen}>
            <button
              type="button"
              onClick={() => props.onToggleFullscreen?.()}
              class={actionClass}
              aria-label={props.isFullscreen ? "退出全屏阅读" : "全屏阅读"}
              aria-pressed={Boolean(props.isFullscreen)}
              title={props.isFullscreen ? "退出全屏阅读" : "全屏阅读"}
            >
              <Show
                when={props.isFullscreen}
                fallback={
                  <Maximize2
                    size={14}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                }
              >
                <Minimize2
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </Show>
              <span class="hidden sm:inline">
                {props.isFullscreen ? "退出全屏" : "全屏"}
              </span>
            </button>
          </Show>
        </div>
      </div>
    </header>
  );
}

export default ReaderTopBar;
