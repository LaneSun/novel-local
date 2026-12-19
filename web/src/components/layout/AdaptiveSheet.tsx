// Responsive Write.as sheet:
//   - Desktop (md+): sharp left/right side panel with hairline border.
//   - Mobile (< md): bottom sheet (46dvh when non-occluding, 78dvh otherwise).
//   - nonOccluding: NO dark scrim — reading surface stays 100% legible;
//     click-outside or Esc still closes the sheet.

import { X } from "lucide-solid";
import {
  Show,
  createEffect,
  onCleanup,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";

export interface AdaptiveSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  side?: "left" | "right";
  nonOccluding?: boolean;
  widthClass?: string;
  headerExtra?: JSX.Element;
  children: JSX.Element;
}

export function AdaptiveSheet(props: AdaptiveSheetProps) {
  const side = () => (props.side === "left" ? "left" : "right");
  const nonOccluding = () => props.nonOccluding === true;
  let panelRef: HTMLElement | undefined;

  const panelClass = () => {
    const isLeft = side() === "left";
    const mobileHeight = nonOccluding() ? "h-[46dvh]" : "h-[78dvh]";
    const desktopPlacement = isLeft
      ? "md:bottom-0 md:left-0 md:right-auto md:top-0 md:border-r md:border-l-0"
      : "md:bottom-0 md:left-auto md:right-0 md:top-0 md:border-l md:border-r-0";
    const widthCls = props.widthClass ?? "md:w-[420px]";
    return [
      "adaptive-sheet-panel pointer-events-auto absolute flex flex-col border-[var(--border-hairline)] bg-[var(--bg-canvas)] text-[var(--ink-primary)]",
      "bottom-0 left-0 right-0 max-w-full border-t pb-[env(safe-area-inset-bottom)]",
      mobileHeight,
      desktopPlacement,
      "md:h-full md:max-h-none md:max-w-[92vw] md:border-t-0 md:pb-0",
      widthCls,
    ].join(" ");
  };

  // Esc key closes the sheet.
  createEffect(() => {
    if (!props.open) return;
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  // Lock body scroll only for occluding sheets; non-occluding drawers keep the
  // reading surface scrollable alongside the sheet.
  createEffect(() => {
    if (!props.open || nonOccluding()) return;
    if (typeof document === "undefined") return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    onCleanup(() => {
      document.body.style.overflow = previous;
    });
  });

  return (
    <Show when={props.open}>
      <Portal>
        <div
          class={`fixed inset-0 z-50 ${
            nonOccluding() ? "pointer-events-none" : ""
          }`}
        >
          <Show when={!nonOccluding()}>
            <div
              class="absolute inset-0 bg-black/25"
              onClick={() => props.onClose()}
              aria-hidden="true"
            />
          </Show>
          <aside
            ref={panelRef}
            role="dialog"
            aria-modal={nonOccluding() ? "false" : "true"}
            aria-label={props.title}
            data-side={side()}
            tabindex="-1"
            class={panelClass()}
          >
            <header class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-4 sm:px-5">
              <h2 class="editorial-title min-w-0 truncate text-[15px] font-medium text-[var(--ink-primary)]">
                {props.title}
              </h2>
              <div class="flex shrink-0 items-center gap-2">
                {props.headerExtra}
                <button
                  type="button"
                  onClick={() => props.onClose()}
                  class="inline-flex h-7 w-7 items-center justify-center text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                  aria-label="关闭"
                  title="关闭 (Esc)"
                >
                  <X
                    size={16}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </div>
            </header>
            <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {props.children}
            </div>
          </aside>
        </div>
      </Portal>
    </Show>
  );
}

export default AdaptiveSheet;
