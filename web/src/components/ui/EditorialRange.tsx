// Sharp Write.as editorial range control with Foliate-style ticks.
// Native <input type="range"> provides full keyboard/touch/a11y; un-ticked
// sliders keep the classic hairline rail + 12x12 square thumb. Ticked sliders
// add uniform ticks above the rail, a narrow bar handle, and a magnified
// precision selector popover for touch/click/drag fine positioning.

import { ChevronLeft, ChevronRight, X } from "lucide-solid";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
} from "solid-js";
import {
  computePrecisionWindow,
  filterTicksInWindow,
  lookupTickAtFraction,
  stepTickIndex,
  type EditorialRangeTick,
  type PrecisionWindow,
  type WindowedRangeTick,
} from "../../reader/range_ticks.ts";

export interface EditorialRangeProps {
  min: number;
  max: number;
  step?: number;
  value: number;
  disabled?: boolean;
  visible?: boolean;
  ticks?: readonly EditorialRangeTick[];
  precisionTicks?: readonly EditorialRangeTick[];
  precisionEnabled?: boolean;
  popoverOffsetPx?: number;
  formatPrecisionTitle?: (
    fraction: number,
    tick: EditorialRangeTick | null,
  ) => string;
  ariaLabel?: string;
  ariaValueText?: string;
  onInput?: (value: number) => void;
  onChange?: (value: number) => void;
  onBlur?: () => void;
  class?: string;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

interface BarDragState {
  pointerId: number;
  startX: number;
  startY: number;
  startFraction: number;
  currentFraction: number;
  lastX: number;
  moved: boolean;
  fine: boolean;
  width: number;
}

interface MagDragState {
  pointerId: number;
  clientX: number;
  rectLeft: number;
  rectWidth: number;
}

export function EditorialRange(props: EditorialRangeProps) {
  const hasTicks = () => (props.ticks?.length ?? 0) > 0;
  const precisionEnabled = () => props.precisionEnabled ?? hasTicks();
  const rawPrecisionTicks = () => props.precisionTicks ?? props.ticks ?? [];

  const minValue = () => (Number.isFinite(props.min) ? props.min : 0);
  const maxValue = () => (Number.isFinite(props.max) ? props.max : 0);
  const spanValue = () => maxValue() - minValue();
  const stepValue = () => {
    const step = Number(props.step);
    return Number.isFinite(step) && step > 0 ? step : 1;
  };

  // Legacy percentage for un-ticked (and classic visual) mode.
  const pct = () => {
    const min = minValue();
    const max = maxValue();
    const span = max - min;
    if (!(span > 0)) return 0;
    const value = Number.isFinite(props.value) ? props.value : min;
    return clamp01((value - min) / span) * 100;
  };

  const fractionFromValue = (value: number): number => {
    const span = spanValue();
    if (!(span > 0)) return 0;
    return clamp01((value - minValue()) / span);
  };

  const propFraction = () => {
    const value = Number.isFinite(props.value) ? props.value : minValue();
    return fractionFromValue(value);
  };

  const snapValue = (raw: number): number => {
    const min = minValue();
    const max = maxValue();
    const span = max - min;
    if (!(span > 0)) return min;
    const step = stepValue();
    const clamped = Math.min(max, Math.max(min, raw));
    const snapped = min + Math.round((clamped - min) / step) * step;
    return Math.min(max, Math.max(min, snapped));
  };

  const valueFromFraction = (fraction: number): number => {
    const span = spanValue();
    if (!(span > 0)) return minValue();
    return snapValue(minValue() + clamp01(fraction) * span);
  };

  /** Ceil-snap a tick start fraction so quantized value never falls before the tick boundary. */
  const valueFromTickFraction = (fraction: number): number => {
    const min = minValue();
    const max = maxValue();
    const span = max - min;
    if (!(span > 0)) return min;
    const step = stepValue();
    const exact = min + clamp01(fraction) * span;
    const ceiled = min + Math.ceil((exact - min - 1e-9) / step) * step;
    return Math.min(max, Math.max(min, ceiled));
  };

  // -------------------------------------------------------------------------
  // Ticked-mode state
  // -------------------------------------------------------------------------
  const [pinned, setPinned] = createSignal(false);
  const [dragActive, setDragActive] = createSignal(false);
  const [dragFine, setDragFine] = createSignal(false);
  const [previewFraction, setPreviewFraction] = createSignal<number | null>(
    null,
  );
  const [windowCenter, setWindowCenter] = createSignal(0.5);
  const [zoomOverride, setZoomOverride] = createSignal<number | null>(null);

  let rootRef: HTMLDivElement | undefined;
  let visualRef: HTMLDivElement | undefined;
  let inputRef: HTMLInputElement | undefined;
  let popoverRef: HTMLDivElement | undefined;
  let magTrackRef: HTMLDivElement | undefined;
  let barDrag: BarDragState | null = null;
  let magDrag: MagDragState | null = null;
  let magPanRaf: number | null = null;

  const activeFraction = () => previewFraction() ?? propFraction();
  const activePct = () => activeFraction() * 100;

  const precisionWindow = createMemo<PrecisionWindow>(() =>
    computePrecisionWindow(
      windowCenter(),
      rawPrecisionTicks(),
      zoomOverride() ?? undefined,
    )
  );

  const windowedTicks = createMemo<WindowedRangeTick[]>(() =>
    filterTicksInWindow(rawPrecisionTicks(), precisionWindow())
  );

  const activeWindowPct = () => {
    const win = precisionWindow();
    const span = Math.max(1e-6, win.end - win.start);
    return clamp01((activeFraction() - win.start) / span) * 100;
  };

  const activeTick = createMemo(() =>
    lookupTickAtFraction(rawPrecisionTicks(), activeFraction())
  );

  const nearestWindowTickFraction = (): number | null => {
    const ticks = windowedTicks();
    if (ticks.length === 0) return null;
    const target = activeFraction();
    let best = ticks[0].fraction;
    let bestDist = Math.abs(best - target);
    for (const tick of ticks) {
      const dist = Math.abs(tick.fraction - target);
      if (dist < bestDist) {
        bestDist = dist;
        best = tick.fraction;
      }
    }
    return best;
  };

  const precisionTitle = () => {
    const frac = activeFraction();
    const tick = activeTick();
    if (props.formatPrecisionTitle) {
      return props.formatPrecisionTitle(frac, tick);
    }
    if (!tick) return props.ariaLabel?.trim() || "进度";
    const vol = typeof tick.volumeTitle === "string"
      ? tick.volumeTitle.trim()
      : "";
    const label = typeof tick.label === "string" ? tick.label.trim() : "";
    if (vol && label && label !== vol) return `${vol} · ${label}`;
    return label || vol || "进度";
  };

  const displayPercentText = () => `${(activeFraction() * 100).toFixed(1)}%`;

  const zoomLabel = () => {
    const zoom = precisionWindow().zoom;
    const rounded = Math.round(zoom * 10) / 10;
    return `${
      Number.isInteger(rounded) ? rounded : rounded.toFixed(1)
    }×`;
  };

  const canStep = (delta: -1 | 1): boolean => {
    const raw = rawPrecisionTicks();
    if (raw.length === 0) return false;
    const current = lookupTickAtFraction(raw, activeFraction());
    const next = stepTickIndex(raw, activeFraction(), delta);
    return !!next && next !== current;
  };

  function applyPreviewFraction(fraction: number, notifyInput = true): void {
    const frac = clamp01(fraction);
    setPreviewFraction(frac);
    if (notifyInput) props.onInput?.(valueFromFraction(frac));
  }

  function stopMagPanLoop(): void {
    if (magPanRaf !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(magPanRaf);
      }
      magPanRaf = null;
    }
  }

  function endMagDrag(releaseCapture = true): void {
    const drag = magDrag;
    magDrag = null;
    if (releaseCapture && drag && magTrackRef) {
      try {
        magTrackRef.releasePointerCapture(drag.pointerId);
      } catch {
        // Pointer capture may already be released.
      }
    }
    stopMagPanLoop();
  }

  function dismissPrecision(notifyBlur: boolean): void {
    if (barDrag && rootRef) {
      try {
        rootRef.releasePointerCapture(barDrag.pointerId);
      } catch {
        // Ignore capture release failures.
      }
    }
    barDrag = null;
    endMagDrag();
    setPinned(false);
    setDragActive(false);
    setDragFine(false);
    setPreviewFraction(null);
    setZoomOverride(null);
    if (notifyBlur) props.onBlur?.();
  }

  function openPinnedAt(fraction: number): void {
    const frac = clamp01(fraction);
    setDragActive(false);
    setDragFine(false);
    setZoomOverride(null);
    setWindowCenter(frac);
    setPreviewFraction(frac);
    setPinned(true);
    props.onInput?.(valueFromFraction(frac));
    try {
      inputRef?.focus({ preventScroll: true });
    } catch {
      // Focus is best-effort only.
    }
  }

  function commitPrecision(): void {
    const value = valueFromFraction(activeFraction());
    endMagDrag();
    barDrag = null;
    setPinned(false);
    setDragActive(false);
    setDragFine(false);
    setPreviewFraction(null);
    setZoomOverride(null);
    props.onChange?.(value);
  }

  function stepPrecision(delta: -1 | 1): void {
    const tick = stepTickIndex(rawPrecisionTicks(), activeFraction(), delta);
    if (!tick) return;
    const snappedValue = valueFromTickFraction(tick.fraction);
    const frac = fractionFromValue(snappedValue);
    const win = precisionWindow();
    if (frac < win.start - 1e-6 || frac > win.end + 1e-6) {
      setWindowCenter(frac);
    }
    setPreviewFraction(frac);
    props.onInput?.(snappedValue);
  }

  function cycleZoom(): void {
    const current = zoomOverride();
    if (current === null) setZoomOverride(5);
    else if (current < 10) setZoomOverride(10);
    else if (current < 20) setZoomOverride(20);
    else setZoomOverride(null);
  }

  function fractionFromBarEvent(clientX: number): number | null {
    const target = visualRef ?? rootRef;
    if (!target) return null;
    const rect = target.getBoundingClientRect();
    if (!(rect.width > 0)) return null;
    return clamp01((clientX - rect.left) / rect.width);
  }

  function handleBarPointerDown(event: PointerEvent): void {
    if (props.disabled) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const target = event.target as Node | null;
    if (popoverRef && target && popoverRef.contains(target)) return;
    const fraction = fractionFromBarEvent(event.clientX);
    if (fraction === null) return;
    if (pinned()) dismissPrecision(true);
    const rect = (visualRef ?? rootRef)?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : 1;
    setDragActive(false);
    setDragFine(false);
    barDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startFraction: fraction,
      currentFraction: fraction,
      lastX: event.clientX,
      moved: false,
      fine: false,
      width,
    };
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
    try {
      inputRef?.focus({ preventScroll: true });
    } catch {
      // Focus is best-effort only.
    }
  }

  function handleBarPointerMove(event: PointerEvent): void {
    const drag = barDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const fineNow = drag.startY - event.clientY >= 28;
    if (fineNow !== drag.fine) {
      drag.fine = fineNow;
      setDragFine(fineNow);
    }
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.startX) < 6) return;
      drag.moved = true;
      setDragActive(true);
      const sens = drag.fine ? 0.2 : 1;
      drag.currentFraction = clamp01(
        drag.startFraction +
          ((event.clientX - drag.startX) / drag.width) * sens,
      );
      drag.lastX = event.clientX;
      setWindowCenter(drag.currentFraction);
      applyPreviewFraction(drag.currentFraction);
      return;
    }
    const deltaX = event.clientX - drag.lastX;
    drag.lastX = event.clientX;
    const sens = drag.fine ? 0.2 : 1;
    drag.currentFraction = clamp01(
      drag.currentFraction + (deltaX / drag.width) * sens,
    );
    setWindowCenter(drag.currentFraction);
    applyPreviewFraction(drag.currentFraction);
  }

  function handleBarPointerUp(event: PointerEvent): void {
    const drag = barDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(
        event.pointerId,
      );
    } catch {
      // Ignore capture release failures.
    }
    barDrag = null;
    if (drag.moved) {
      const value = valueFromFraction(drag.currentFraction);
      setDragActive(false);
      setDragFine(false);
      setPreviewFraction(null);
      props.onChange?.(value);
      return;
    }
    if (!precisionEnabled()) {
      const value = valueFromFraction(drag.startFraction);
      setPreviewFraction(null);
      props.onChange?.(value);
      return;
    }
    openPinnedAt(drag.startFraction);
  }

  function handleBarPointerCancel(event: PointerEvent): void {
    const drag = barDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(
        event.pointerId,
      );
    } catch {
      // Ignore capture release failures.
    }
    barDrag = null;
    const hadDrag = drag.moved;
    setDragActive(false);
    setDragFine(false);
    setPreviewFraction(null);
    if (hadDrag) props.onBlur?.();
  }

  function fractionAtMagX(clientX: number, start: number, end: number): number {
    const drag = magDrag;
    if (!drag) return start;
    const width = Math.max(1, drag.rectWidth);
    const ratio = clamp01((clientX - drag.rectLeft) / width);
    return start + ratio * (end - start);
  }

  function applyMagPointer(clientX: number): void {
    if (!magDrag) return;
    const win = precisionWindow();
    const frac = fractionAtMagX(clientX, win.start, win.end);
    applyPreviewFraction(frac);
  }

  function magPanTick(): void {
    magPanRaf = null;
    const drag = magDrag;
    if (!drag) return;
    const width = Math.max(1, drag.rectWidth);
    const x = drag.clientX - drag.rectLeft;
    const edge = Math.min(28, Math.max(12, width * 0.12));
    let direction = 0;
    if (x < edge) direction = -1;
    else if (x > width - edge) direction = 1;
    if (direction !== 0) {
      const win = precisionWindow();
      const delta = direction * Math.max(0.002, win.span * 0.035);
      const nextCenter = clamp01(windowCenter() + delta);
      if (Math.abs(nextCenter - windowCenter()) > 1e-6) {
        setWindowCenter(nextCenter);
        applyMagPointer(drag.clientX);
      }
    }
    if (typeof requestAnimationFrame === "function") {
      magPanRaf = requestAnimationFrame(magPanTick);
    }
  }

  function startMagPanLoop(): void {
    stopMagPanLoop();
    if (typeof requestAnimationFrame === "function") {
      magPanRaf = requestAnimationFrame(magPanTick);
    }
  }

  function handleMagPointerDown(event: PointerEvent): void {
    if (props.disabled) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const track = magTrackRef;
    if (!track) return;
    event.preventDefault();
    const rect = track.getBoundingClientRect();
    magDrag = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      rectLeft: rect.left,
      rectWidth: rect.width > 0 ? rect.width : 1,
    };
    try {
      track.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
    applyMagPointer(event.clientX);
    startMagPanLoop();
  }

  function handleMagPointerMove(event: PointerEvent): void {
    const drag = magDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    drag.clientX = event.clientX;
    applyMagPointer(event.clientX);
  }

  function handleMagPointerUp(event: PointerEvent): void {
    const drag = magDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    endMagDrag();
  }

  function handleMagPointerCancel(event: PointerEvent): void {
    const drag = magDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    endMagDrag();
  }

  // Close pinned selector on outside pointerdown or Escape.
  createEffect(() => {
    if (!pinned()) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (popoverRef && target && popoverRef.contains(target)) return;
      if (rootRef && target && rootRef.contains(target)) return;
      dismissPrecision(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismissPrecision(true);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  // Close cleanly when disabled, hidden by the bottom bar, or un-ticked.
  createEffect(() => {
    const hidden = props.visible === false;
    const disabled = Boolean(props.disabled);
    const ticked = hasTicks();
    if (!hidden && !disabled && ticked) return;
    if (pinned() || dragActive() || previewFraction() !== null) {
      dismissPrecision(true);
    }
  });

  onCleanup(() => {
    stopMagPanLoop();
    barDrag = null;
    magDrag = null;
  });

  // -------------------------------------------------------------------------
  // Magnified precision track (shared by drag loupe and pinned popover)
  // -------------------------------------------------------------------------
  function MagnifiedTrackView(trackProps: { interactive: boolean }) {
    return (
      <div class="w-full select-none">
        <div
          ref={(el) => {
            if (trackProps.interactive) magTrackRef = el;
          }}
          class={`relative h-12 w-full touch-none border-b border-[var(--border-hairline)] ${
            trackProps.interactive ? "cursor-pointer" : ""
          }`}
          onPointerDown={trackProps.interactive
            ? handleMagPointerDown
            : undefined}
          onPointerMove={trackProps.interactive
            ? handleMagPointerMove
            : undefined}
          onPointerUp={trackProps.interactive ? handleMagPointerUp : undefined}
          onPointerCancel={trackProps.interactive
            ? handleMagPointerCancel
            : undefined}
        >
          <div class="absolute bottom-[12px] left-0 h-[2px] w-full bg-[var(--border-hairline)]" />
          <div
            class="absolute bottom-[12px] left-0 h-[2px] bg-[var(--ink-secondary)] opacity-75"
            style={{ width: `${activeWindowPct()}%` }}
          />
          <For each={windowedTicks()}>
            {(tick) => {
              const nearest = () => nearestWindowTickFraction();
              const highlighted = () =>
                nearest() !== null &&
                Math.abs(tick.fraction - nearest()!) < 1e-6;
              const isVolume = () => tick.kind === "volume";
              return (
                <span
                  class={`absolute -translate-x-1/2 ${
                    highlighted()
                      ? "bg-[var(--ink-primary)]"
                      : "bg-[var(--ink-secondary)]"
                  }`}
                  style={{
                    left: `${tick.windowFraction * 100}%`,
                    bottom: "19px",
                    width: isVolume() ? "2px" : "1px",
                    height: isVolume() ? "12px" : "7px",
                    opacity: highlighted() ? 1 : 0.85,
                  }}
                  aria-hidden="true"
                />
              );
            }}
          </For>
          <span
            class="absolute z-[2] -translate-x-1/2 -translate-y-1/2 bg-[var(--ink-primary)]"
            style={{
              left: `${activeWindowPct()}%`,
              top: "calc(100% - 13px)",
              width: "4px",
              height: "20px",
            }}
            aria-hidden="true"
          />
        </div>
        <div class="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-[var(--ink-muted)]">
          <span>{(precisionWindow().start * 100).toFixed(1)}%</span>
          <span>{(precisionWindow().end * 100).toFixed(1)}%</span>
        </div>
      </div>
    );
  }

  return (
    <Show
      when={hasTicks()}
      fallback={
        <div
          data-editorial-range="true"
          class={`relative flex h-7 w-full select-none items-center ${
            props.class ?? ""
          }`}
        >
          <input
            type="range"
            class={`editorial-range-input${
              props.disabled ? " cursor-not-allowed" : ""
            }`}
            min={props.min}
            max={props.max}
            step={props.step ?? 1}
            value={props.value}
            disabled={props.disabled}
            aria-label={props.ariaLabel}
            aria-valuetext={props.ariaValueText}
            onInput={(e) => {
              const value = Number(e.currentTarget.value);
              if (Number.isFinite(value)) props.onInput?.(value);
            }}
            onChange={(e) => {
              const value = Number(e.currentTarget.value);
              if (Number.isFinite(value)) props.onChange?.(value);
            }}
            onBlur={() => props.onBlur?.()}
          />
          <div class="editorial-range-visual pointer-events-none absolute inset-y-0 left-[6px] right-[6px] z-[1]">
            <div class="absolute left-0 top-1/2 h-[2px] w-full -translate-y-1/2 bg-[var(--border-hairline)]" />
            <div
              class="absolute left-0 top-1/2 h-[2px] -translate-y-1/2 bg-[var(--ink-secondary)] opacity-75"
              style={{ width: `${pct()}%` }}
            />
            <span
              class="editorial-range-thumb absolute top-1/2 h-[12px] w-[12px] bg-[var(--ink-primary)]"
              style={{ left: `${pct()}%` }}
              aria-hidden="true"
            />
          </div>
        </div>
      }
    >
      <div
        ref={rootRef}
        data-editorial-range="true"
        class={`editorial-range-ticked relative h-9 w-full touch-none select-none ${
          props.disabled ? "cursor-not-allowed" : "cursor-pointer"
        } ${props.class ?? ""}`}
        onPointerDown={handleBarPointerDown}
        onPointerMove={handleBarPointerMove}
        onPointerUp={handleBarPointerUp}
        onPointerCancel={handleBarPointerCancel}
      >
        <input
          ref={inputRef}
          type="range"
          class={`editorial-range-input editorial-range-input-ticked${
            props.disabled ? " cursor-not-allowed" : ""
          }`}
          min={props.min}
          max={props.max}
          step={props.step ?? 1}
          value={props.value}
          disabled={props.disabled}
          aria-label={props.ariaLabel}
          aria-valuetext={props.ariaValueText}
          onInput={(e) => {
            const value = Number(e.currentTarget.value);
            if (!Number.isFinite(value)) return;
            if (pinned()) setPreviewFraction(fractionFromValue(value));
            props.onInput?.(value);
          }}
          onChange={(e) => {
            const value = Number(e.currentTarget.value);
            if (Number.isFinite(value)) props.onChange?.(value);
          }}
          onBlur={() => {
            if (!pinned() && !dragActive()) props.onBlur?.();
          }}
        />
        <div
          ref={visualRef}
          class="editorial-range-visual pointer-events-none absolute inset-y-0 left-[4px] right-[4px] z-[1]"
        >
          <div class="absolute bottom-[9px] left-0 h-[2px] w-full bg-[var(--border-hairline)]" />
          <div
            class="absolute bottom-[9px] left-0 h-[2px] bg-[var(--ink-secondary)] opacity-75"
            style={{ width: `${activePct()}%` }}
          />
          <For each={props.ticks ?? []}>
            {(tick) => {
              const fraction = () => clamp01(Number(tick.fraction));
              const isVolume = () => tick.kind === "volume";
              return (
                <span
                  class="absolute -translate-x-1/2 bg-[var(--ink-secondary)]"
                  style={{
                    left: `${fraction() * 100}%`,
                    bottom: "15px",
                    width: isVolume() ? "2px" : "1px",
                    height: isVolume() ? "10px" : "5px",
                    opacity: 0.85,
                  }}
                  aria-hidden="true"
                />
              );
            }}
          </For>
          <span
            class="editorial-range-ticked-thumb absolute z-[2] -translate-x-1/2 bg-[var(--ink-primary)]"
            style={{
              left: `${activePct()}%`,
              bottom: "2px",
              width: "4px",
              height: "16px",
            }}
            aria-hidden="true"
          />
        </div>

        <Show when={dragActive() && !pinned() && precisionEnabled()}>
          <div
            class="pointer-events-none absolute left-1/2 z-50 w-[min(calc(100%+148px),520px)] max-w-[calc(100vw-24px)] -translate-x-1/2 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 shadow-[0_10px_28px_rgba(0,0,0,0.14)]"
            style={{
              bottom: `calc(100% + ${props.popoverOffsetPx ?? 12}px)`,
            }}
          >
            <div class="flex min-w-0 items-center gap-2 text-[12px]">
              <span
                class="min-w-0 flex-1 truncate text-[var(--ink-primary)]"
                title={precisionTitle()}
              >
                {precisionTitle()}
              </span>
              <Show when={dragFine()}>
                <span class="shrink-0 border border-[var(--border-hairline)] px-1 text-[10px] text-[var(--ink-secondary)]">
                  精细
                </span>
              </Show>
              <span class="shrink-0 tabular-nums text-[var(--ink-primary)]">
                {displayPercentText()}
              </span>
            </div>
            <div class="mt-2">
              <MagnifiedTrackView interactive={false} />
            </div>
          </div>
        </Show>

        <Show when={pinned() && precisionEnabled()}>
          <div
            ref={popoverRef}
            class="absolute left-1/2 z-50 w-[min(calc(100%+148px),520px)] max-w-[calc(100vw-24px)] -translate-x-1/2 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3 shadow-[0_10px_28px_rgba(0,0,0,0.14)]"
            style={{
              bottom: `calc(100% + ${props.popoverOffsetPx ?? 12}px)`,
            }}
            role="dialog"
            aria-label="精细定位"
          >
            <div class="flex min-w-0 items-center gap-2">
              <span
                class="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-primary)]"
                title={precisionTitle()}
              >
                {precisionTitle()}
              </span>
              <span class="shrink-0 tabular-nums text-[12px] text-[var(--ink-primary)]">
                {displayPercentText()}
              </span>
              <button
                type="button"
                onClick={cycleZoom}
                class="shrink-0 border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)]"
                title="切换放大倍率"
                aria-label="切换放大倍率"
              >
                {zoomLabel()}
              </button>
              <button
                type="button"
                onClick={() => dismissPrecision(true)}
                class="inline-flex h-6 w-6 shrink-0 items-center justify-center text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
                aria-label="关闭精细定位"
                title="关闭"
              >
                <X
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </button>
            </div>

            <div class="mt-2">
              <MagnifiedTrackView interactive={true} />
            </div>

            <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => stepPrecision(-1)}
                  disabled={!canStep(-1)}
                  class="inline-flex items-center gap-0.5 border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)] disabled:opacity-35"
                >
                  <ChevronLeft
                    size={13}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                  <span>上一章</span>
                </button>
                <button
                  type="button"
                  onClick={() => stepPrecision(1)}
                  disabled={!canStep(1)}
                  class="inline-flex items-center gap-0.5 border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)] disabled:opacity-35"
                >
                  <span>下一章</span>
                  <ChevronRight
                    size={13}
                    strokeWidth={1.5}
                    class="shrink-0"
                    aria-hidden="true"
                  />
                </button>
              </div>
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => dismissPrecision(true)}
                  class="px-2 py-1 text-[11px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={commitPrecision}
                  class="bg-[var(--ink-primary)] px-2.5 py-1 text-[11px] text-[var(--bg-canvas)] transition-opacity hover:opacity-85"
                >
                  跳转
                </button>
              </div>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export default EditorialRange;
