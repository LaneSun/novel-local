// Pure Foliate-style editorial range tick helpers (no Solid/JSX imports so
// Deno unit tests can import this module directly).

import type { ChapterManifestEntry } from "../../../shared/api.ts";

export interface EditorialRangeTick {
  fraction: number; // clamped [0, 1]
  kind: "volume" | "chapter";
  label?: string;
  volumeTitle?: string | null;
  sectionIndex?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function trimToNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeFraction(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? clamp01(value)
    : 0;
}

function positiveInt(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(1, Math.floor(num));
}

function positiveNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return num;
}

function nonNegativeNumber(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function strideKeep<T>(items: readonly T[], maxCount: number): T[] {
  const n = items.length;
  if (maxCount <= 0) return [];
  if (n <= maxCount) return items.slice();
  if (maxCount === 1) return [items[0]];
  const kept: T[] = [];
  const seen = new Set<number>();
  for (let k = 0; k < maxCount; k++) {
    const idx = Math.round((k * (n - 1)) / (maxCount - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      kept.push(items[idx]);
    }
  }
  return kept;
}

export function computeManifestRangeTicks(
  sections: readonly ChapterManifestEntry[],
): EditorialRangeTick[] {
  if (!Array.isArray(sections) || sections.length === 0) return [];
  const sizes = sections.map((section) =>
    Math.max(
      256,
      Number.isFinite(section?.size) && section.size > 0 ? section.size : 256,
    )
  );
  let total = 0;
  for (const size of sizes) total += size;
  if (!(total > 0)) return [];

  const ticks: EditorialRangeTick[] = [];
  let sumBefore = 0;
  let prevVolKey: string | null = null;
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const fraction = clamp01(sumBefore / total);
    sumBefore += sizes[i];

    const volKey =
      trimToNull(section.volumeKey) ??
        trimToNull(section.volumeTitleZh) ??
        trimToNull(section.volumeTitle);
    const volumeLabel =
      trimToNull(section.volumeTitleZh) ?? trimToNull(section.volumeTitle);
    const sectionIndex = Number.isFinite(section.sectionIndex)
      ? section.sectionIndex
      : i;
    const chapterLabel =
      trimToNull(section.titleZh) ??
        trimToNull(section.titleJp) ??
        `第 ${sectionIndex + 1} 章`;
    const isVolumeStart = volKey !== null &&
      (i === 0 || volKey !== prevVolKey);

    ticks.push({
      fraction,
      kind: isVolumeStart ? "volume" : "chapter",
      label: chapterLabel,
      volumeTitle: volumeLabel,
      sectionIndex: sectionIndex,
    });
    prevVolKey = volKey;
  }
  return ticks;
}

export function computeEpubRangeTicks(
  sectionFractions: readonly number[],
  tocLabels?: ReadonlyMap<number, string>,
): EditorialRangeTick[] {
  if (!Array.isArray(sectionFractions) || sectionFractions.length === 0) {
    return [];
  }
  const ticks: EditorialRangeTick[] = [];
  const lastIndex = sectionFractions.length - 1;
  for (let i = 0; i < sectionFractions.length; i++) {
    const raw = sectionFractions[i];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    if (i === lastIndex && raw >= 0.9999) continue;
    const fraction = clamp01(raw);
    const rawLabel = tocLabels?.get(i);
    const label = typeof rawLabel === "string" ? rawLabel.trim() : "";
    ticks.push({
      fraction,
      kind: "chapter",
      label: label.length > 0 ? label : `第 ${i + 1} 节`,
      sectionIndex: i,
    });
  }
  return ticks;
}

export function decimateRangeTicks(
  rawTicks: readonly EditorialRangeTick[],
  opts: {
    maxChapterTicks?: number;
    minChapterGap?: number;
    maxVolumeTicks?: number;
    volumeCollisionGap?: number;
  } = {},
): EditorialRangeTick[] {
  if (!Array.isArray(rawTicks) || rawTicks.length === 0) return [];

  const maxChapterTicks = positiveInt(opts.maxChapterTicks, 80);
  const minChapterGap = positiveNumber(opts.minChapterGap, 0.012);
  const maxVolumeTicks = positiveInt(opts.maxVolumeTicks, 60);
  const volumeCollisionGap = nonNegativeNumber(opts.volumeCollisionGap, 0.008);

  const indexed = rawTicks.map((tick, index) => ({ tick, index }));
  const volumeEntries = indexed
    .filter((entry) => entry.tick.kind === "volume")
    .sort((a, b) =>
      safeFraction(a.tick.fraction) - safeFraction(b.tick.fraction) ||
      a.index - b.index
    );
  const chapterEntries = indexed
    .filter((entry) => entry.tick.kind !== "volume")
    .sort((a, b) =>
      safeFraction(a.tick.fraction) - safeFraction(b.tick.fraction) ||
      a.index - b.index
    );

  const keptVolumes = strideKeep(volumeEntries, maxVolumeTicks).map((entry) =>
    entry.tick
  );

  const remainingChapters = chapterEntries
    .filter((entry) => {
      const frac = safeFraction(entry.tick.fraction);
      return keptVolumes.every((volume) =>
        Math.abs(frac - safeFraction(volume.fraction)) >= volumeCollisionGap
      );
    })
    .map((entry) => entry.tick);

  const effectiveGap = Math.max(minChapterGap, 1 / maxChapterTicks);
  let needsSpacing = remainingChapters.length > maxChapterTicks;
  if (!needsSpacing) {
    for (let i = 1; i < remainingChapters.length; i++) {
      const gap = safeFraction(remainingChapters[i].fraction) -
        safeFraction(remainingChapters[i - 1].fraction);
      if (gap < minChapterGap) {
        needsSpacing = true;
        break;
      }
    }
  }

  let keptChapters: EditorialRangeTick[];
  if (!needsSpacing) {
    keptChapters = remainingChapters;
  } else {
    keptChapters = [];
    let lastKeptFraction = -Infinity;
    for (const tick of remainingChapters) {
      const frac = safeFraction(tick.fraction);
      if (
        keptChapters.length === 0 ||
        frac - lastKeptFraction >= effectiveGap
      ) {
        keptChapters.push(tick);
        lastKeptFraction = frac;
      }
    }
    if (keptChapters.length > maxChapterTicks) {
      keptChapters = strideKeep(keptChapters, maxChapterTicks);
    }
  }

  // Stable ascending sort; on exact ties chapter ticks come first so volume
  // ticks paint last (on top).
  const combined = [...keptChapters, ...keptVolumes];
  const order = new Map<EditorialRangeTick, number>();
  for (const entry of indexed) {
    if (!order.has(entry.tick)) order.set(entry.tick, entry.index);
  }
  combined.sort((a, b) => {
    const fracDiff = safeFraction(a.fraction) - safeFraction(b.fraction);
    if (fracDiff !== 0) return fracDiff;
    const kindRank = (tick: EditorialRangeTick) =>
      tick.kind === "volume" ? 1 : 0;
    const rankDiff = kindRank(a) - kindRank(b);
    if (rankDiff !== 0) return rankDiff;
    return (order.get(a) ?? 0) - (order.get(b) ?? 0);
  });
  return combined;
}

export function lookupTickAtFraction(
  rawTicks: readonly EditorialRangeTick[],
  fraction: number,
): EditorialRangeTick | null {
  if (!Array.isArray(rawTicks) || rawTicks.length === 0) return null;
  const target = clamp01(fraction) + 1e-6;
  let found: EditorialRangeTick | null = null;
  for (const tick of rawTicks) {
    if (tick.fraction <= target) found = tick;
  }
  return found ?? rawTicks[0] ?? null;
}

export interface PrecisionWindow {
  start: number;
  end: number;
  span: number;
  zoom: number;
}

export function computePrecisionWindow(
  centerFraction: number,
  rawTicks: readonly EditorialRangeTick[],
  zoomOverride?: number,
): PrecisionWindow {
  let zoom: number;
  if (
    typeof zoomOverride === "number" && Number.isFinite(zoomOverride) &&
    zoomOverride > 1
  ) {
    zoom = Math.min(40, Math.max(2, zoomOverride));
  } else if (Array.isArray(rawTicks) && rawTicks.length > 0) {
    const adaptive = Math.min(25, Math.max(4, rawTicks.length / 12));
    zoom = Math.round(adaptive * 10) / 10;
  } else {
    zoom = 8;
  }
  const span = Math.min(0.5, Math.max(0.025, 1 / zoom));
  if (span >= 1) {
    return { start: 0, end: 1, span: 1, zoom };
  }
  const center = clamp01(centerFraction);
  let start = center - span / 2;
  if (start < 0) start = 0;
  if (start + span > 1) start = 1 - span;
  start = Math.max(0, Math.min(1 - span, start));
  const end = Math.min(1, start + span);
  return { start, end, span, zoom };
}

export interface WindowedRangeTick extends EditorialRangeTick {
  windowFraction: number;
}

export function filterTicksInWindow(
  rawTicks: readonly EditorialRangeTick[],
  window: Pick<PrecisionWindow, "start" | "end">,
): WindowedRangeTick[] {
  if (!Array.isArray(rawTicks) || rawTicks.length === 0) return [];
  const start = Number.isFinite(window.start) ? window.start : 0;
  const end = Number.isFinite(window.end) ? window.end : 1;
  const span = Math.max(1e-6, end - start);
  const out: WindowedRangeTick[] = [];
  for (const tick of rawTicks) {
    const fraction = Number.isFinite(tick.fraction) ? tick.fraction : 0;
    if (fraction >= start - 1e-6 && fraction <= end + 1e-6) {
      out.push({
        ...tick,
        windowFraction: clamp01((fraction - start) / span),
      });
    }
  }
  return out;
}

export function stepTickIndex(
  rawTicks: readonly EditorialRangeTick[],
  currentFraction: number,
  delta: -1 | 1,
): EditorialRangeTick | null {
  if (!Array.isArray(rawTicks) || rawTicks.length === 0) return null;
  const target = clamp01(currentFraction) + 1e-6;
  let activeIndex = 0;
  for (let i = 0; i < rawTicks.length; i++) {
    const fraction = Number.isFinite(rawTicks[i].fraction)
      ? rawTicks[i].fraction
      : 0;
    if (fraction <= target) activeIndex = i;
  }
  const nextIndex = Math.max(
    0,
    Math.min(rawTicks.length - 1, activeIndex + delta),
  );
  return rawTicks[nextIndex] ?? null;
}
