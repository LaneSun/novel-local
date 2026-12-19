// Sharp Write.as editorial range control with Foliate-style ticks.
// Native <input type="range"> provides full keyboard/touch/a11y; visual rail,
// progress fill, tick marks and solid square thumb are rendered beneath it.

import { For } from "solid-js";
import type { EditorialRangeTick } from "../../reader/range_ticks.ts";

export interface EditorialRangeProps {
  min: number;
  max: number;
  step?: number;
  value: number;
  disabled?: boolean;
  ticks?: readonly EditorialRangeTick[];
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

export function EditorialRange(props: EditorialRangeProps) {
  const pct = () => {
    const min = Number.isFinite(props.min) ? props.min : 0;
    const max = Number.isFinite(props.max) ? props.max : 0;
    const span = max - min;
    if (!(span > 0)) return 0;
    const value = Number.isFinite(props.value) ? props.value : min;
    return clamp01((value - min) / span) * 100;
  };

  return (
    <div
      data-editorial-range="true"
      class={`relative flex h-7 w-full select-none items-center ${
        props.class ?? ""
      }`}
    >
      <input
        type="range"
        class={`editorial-range-input${props.disabled ? " cursor-not-allowed" : ""}`}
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
        <For each={props.ticks ?? []}>
          {(tick) => {
            const fraction = () => clamp01(Number(tick.fraction));
            const isVolume = () => tick.kind === "volume";
            return (
              <span
                class={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 ${
                  isVolume()
                    ? "bg-[var(--ink-primary)] opacity-85"
                    : "bg-[var(--ink-muted)] opacity-65"
                }`}
                style={{
                  left: `${fraction() * 100}%`,
                  width: isVolume() ? "2px" : "1px",
                  height: isVolume() ? "13px" : "7px",
                  opacity: isVolume() ? 0.85 : 0.65,
                }}
                aria-hidden="true"
              />
            );
          }}
        </For>
        <span
          class="editorial-range-thumb absolute top-1/2 h-[12px] w-[12px] bg-[var(--ink-primary)]"
          style={{ left: `${pct()}%` }}
          aria-hidden="true"
        />
      </div>
    </div>
  );
}

export default EditorialRange;
