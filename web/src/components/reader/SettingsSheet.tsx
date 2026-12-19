// Write.as reading settings drawer: non-occluding right sheet with 3 hairline
// tabs (译文 / 排版 / 外观), 0px corners, live updates via the prefs store.

import {
  For,
  Show,
  createEffect,
  createSignal,
  on,
  type JSX,
} from "solid-js";
import { ArrowDown, ArrowUp, Minus, Plus } from "lucide-solid";
import type { LangKey } from "@shared/models.ts";
import {
  THEME_ORDER,
  THEME_PALETTES,
  detectTranslationPreset,
  type JpFontId,
  type PrimaryFontId,
  type TranslationPresetId,
} from "@shared/prefs.ts";
import { usePrefs } from "../../stores/prefs.ts";
import { AdaptiveSheet } from "../layout/AdaptiveSheet.tsx";
import { EditorialRange } from "../ui/EditorialRange.tsx";

export interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;
  isMultiLang: boolean;
}

type SettingsTab = "translation" | "layout" | "appearance";

const TABS: { id: SettingsTab; label: string }[] = [
  { id: "translation", label: "译文" },
  { id: "layout", label: "排版" },
  { id: "appearance", label: "外观" },
];

const PRESETS: {
  id: Exclude<TranslationPresetId, "custom">;
  label: string;
}[] = [
  { id: "zh", label: "仅中文" },
  { id: "zh-jp", label: "中+日对照" },
  { id: "dual-zh", label: "双译对比" },
  { id: "jp", label: "仅日文" },
];

const LANG_LABELS: Record<LangKey, string> = {
  sakura: "Sakura",
  gpt: "GPT",
  jp: "原文 JP",
};

const LANG_COLORS: Partial<Record<LangKey, string>> = {
  sakura: "var(--ink-sakura)",
  gpt: "var(--ink-gpt)",
};

const SELECT_CLASS =
  "w-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1.5 text-[12px] text-[var(--ink-primary)] outline-none transition-colors focus:border-[var(--ink-primary)]";

const SEG_BASE = "flex-1 px-2 py-1.5 text-[12px] transition-colors";

const SEG_ACTIVE = "bg-[var(--ink-primary)] text-[var(--bg-canvas)]";
const SEG_IDLE =
  "text-[var(--ink-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)]";

function SheetSection(props: { label?: string; children: JSX.Element }) {
  return (
    <section class="border-b border-[var(--border-hairline)] px-4 py-4 sm:px-5">
      <Show when={props.label}>
        <div class="mb-2.5 text-[11px] font-medium tracking-[0.08em] text-[var(--ink-muted)]">
          {props.label}
        </div>
      </Show>
      {props.children}
    </section>
  );
}

function ToggleRow(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  note?: string;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <label
      class={`flex items-start justify-between gap-3 py-1 text-[12px] ${
        props.disabled ? "opacity-40" : "cursor-pointer"
      }`}
      title={props.title}
    >
      <span class="min-w-0">
        <span class="block text-[var(--ink-primary)]">{props.label}</span>
        <Show when={props.note}>
          <span class="mt-0.5 block text-[11px] leading-snug text-[var(--ink-muted)]">
            {props.note}
          </span>
        </Show>
      </span>
      <input
        type="checkbox"
        class="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--ink-primary)] disabled:cursor-not-allowed"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.currentTarget.checked)}
      />
    </label>
  );
}

function SliderRow(props: {
  label: string;
  valueText: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onInput: (value: number) => void;
}) {
  return (
    <div class="py-1">
      <div class="flex items-center justify-between gap-2 text-[12px]">
        <span class="text-[var(--ink-primary)]">{props.label}</span>
        <span class="shrink-0 tabular-nums text-[11px] text-[var(--ink-muted)]">
          {props.valueText}
        </span>
      </div>
      <EditorialRange
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        ariaLabel={props.label}
        ariaValueText={props.valueText}
        onInput={(value) => props.onInput(value)}
        class="mt-1.5"
      />
    </div>
  );
}

export function SettingsSheet(props: SettingsSheetProps) {
  const prefsStore = usePrefs();
  const {
    prefs,
    effectivePrefs,
    fonts,
    updatePrefs,
    updateTranslation,
    deviceFontSizeOverride,
    setDeviceFontSizeOverride,
  } = prefsStore;

  const [tab, setTab] = createSignal<SettingsTab>(
    props.isMultiLang ? "translation" : "layout",
  );
  let userPickedTab = false;

  // Re-open defaults to 译文 for multi-language books, otherwise 排版.
  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) return;
        userPickedTab = false;
        setTab(props.isMultiLang ? "translation" : "layout");
      },
    ),
  );

  // Gracefully follow the book type if it resolves while the sheet is open.
  createEffect(
    on(
      () => props.isMultiLang,
      (multi, prev) => {
        if (!multi) {
          if (tab() === "translation") setTab("layout");
        } else if (prev === false && !userPickedTab) {
          setTab("translation");
        }
      },
    ),
  );

  const activePreset = () => detectTranslationPreset(prefs().translation);

  const enabledCount = () => {
    const en = prefs().translation.enabled;
    return Number(en.sakura) + Number(en.gpt) + Number(en.jp);
  };

  const fontSize = () => effectivePrefs().fontSize;

  function setFontSize(next: number): void {
    const clamped = Math.min(28, Math.max(14, Math.round(next)));
    if (deviceFontSizeOverride() !== null) {
      setDeviceFontSizeOverride(clamped);
    } else {
      updatePrefs({ fontSize: clamped });
    }
  }

  function toggleLayer(lang: LangKey, checked: boolean): void {
    if (!checked && prefs().translation.enabled[lang] && enabledCount() <= 1) {
      return;
    }
    updateTranslation({
      enabled: { ...prefs().translation.enabled, [lang]: checked },
    });
  }

  function moveLayer(index: number, delta: -1 | 1): void {
    const current = prefs().translation.layerOrder;
    const target = index + delta;
    if (target < 0 || target >= current.length) return;
    const next = [...current] as [LangKey, LangKey, LangKey];
    const tmp = next[index];
    next[index] = next[target];
    next[target] = tmp;
    updateTranslation({ layerOrder: next });
  }

  function fontLabel(
    font: { familyName?: string | null; filename?: string | null; id: string },
  ): string {
    const family = typeof font.familyName === "string"
      ? font.familyName.trim()
      : "";
    if (family.length > 0) return family;
    const filename = typeof font.filename === "string"
      ? font.filename.trim()
      : "";
    return filename.length > 0 ? filename : font.id;
  }

  function primaryFontOptions(): { value: string; label: string }[] {
    const list: { value: string; label: string }[] = [
      { value: "serif", label: "思源宋体" },
      { value: "sans", label: "思源黑体" },
      { value: "kai", label: "楷体" },
    ];
    for (const font of fonts()) {
      list.push({ value: `custom:${font.id}`, label: fontLabel(font) });
    }
    const current = prefs().primaryFont;
    if (!list.some((opt) => opt.value === current)) {
      list.push({ value: current, label: current });
    }
    return list;
  }

  function jpFontOptions(): { value: string; label: string }[] {
    const list: { value: string; label: string }[] = [
      { value: "auto-jp-mincho", label: "明朝体" },
      { value: "follow-primary", label: "跟随正文" },
    ];
    for (const font of fonts()) {
      list.push({ value: `custom:${font.id}`, label: fontLabel(font) });
    }
    const current = prefs().jpFont;
    if (!list.some((opt) => opt.value === current)) {
      list.push({ value: current, label: current });
    }
    return list;
  }

  return (
    <AdaptiveSheet
      open={props.open}
      onClose={props.onClose}
      title="阅读设置"
      side="right"
      nonOccluding={true}
      widthClass="md:w-[360px]"
    >
      <div class="pb-8">
        <div
          class="sticky top-0 z-10 flex border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]"
          role="tablist"
          aria-label="阅读设置分类"
        >
          <For each={TABS}>
            {(item) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab() === item.id}
                onClick={() => {
                  userPickedTab = true;
                  setTab(item.id);
                }}
                class={`relative flex-1 py-2.5 text-[12px] transition-colors ${
                  tab() === item.id
                    ? "font-medium text-[var(--ink-primary)]"
                    : "text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {item.label}
                <Show when={tab() === item.id}>
                  <span
                    class="absolute bottom-[-1px] left-0 right-0 h-[2px] bg-[var(--ink-primary)]"
                    aria-hidden="true"
                  />
                </Show>
              </button>
            )}
          </For>
        </div>

        {/* ------------------------------------------------------------ */}
        {/* 译文                                                          */}
        {/* ------------------------------------------------------------ */}
        <Show when={tab() === "translation"}>
          <Show
            when={props.isMultiLang}
            fallback={
              <div class="px-4 py-6 text-[12px] leading-relaxed text-[var(--ink-muted)] sm:px-5">
                本地单语书籍只有一层正文，无需译文设置。可在「排版」或「外观」中调整阅读样式。
              </div>
            }
          >
            <SheetSection label="译文预设">
              <div class="grid grid-cols-2 gap-1.5">
                <For each={PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      aria-pressed={activePreset() === preset.id}
                      onClick={() => updateTranslation(preset.id)}
                      class={`border px-2 py-2 text-[12px] transition-colors ${
                        activePreset() === preset.id
                          ? "border-[var(--ink-primary)] bg-[var(--bg-surface)] font-medium text-[var(--ink-primary)]"
                          : "border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:border-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      {preset.label}
                    </button>
                  )}
                </For>
              </div>
            </SheetSection>

            <SheetSection label="图层顺序与显示">
              <div>
                <For each={prefs().translation.layerOrder}>
                  {(lang, index) => {
                    const enabled = () => prefs().translation.enabled[lang];
                    const onlyEnabled = () => enabled() && enabledCount() <= 1;
                    return (
                      <div class="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] py-2 first:pt-0 last:border-b-0 last:pb-0">
                        <label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[12px]">
                          <input
                            type="checkbox"
                            class="h-3.5 w-3.5 shrink-0 accent-[var(--ink-primary)] disabled:cursor-not-allowed"
                            checked={enabled()}
                            disabled={onlyEnabled()}
                            title={onlyEnabled()
                              ? "至少保留一层显示"
                              : undefined}
                            onChange={(e) =>
                              toggleLayer(lang, e.currentTarget.checked)}
                          />
                          <span
                            class="truncate"
                            style={LANG_COLORS[lang]
                              ? { color: LANG_COLORS[lang] }
                              : undefined}
                          >
                            {LANG_LABELS[lang]}
                          </span>
                          <Show when={onlyEnabled()}>
                            <span class="shrink-0 text-[10px] text-[var(--ink-muted)]">
                              至少保留一层
                            </span>
                          </Show>
                        </label>
                        <div class="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={`上移 ${LANG_LABELS[lang]}`}
                            title="上移"
                            disabled={index() === 0}
                            onClick={() => moveLayer(index(), -1)}
                            class="inline-flex h-6 w-6 items-center justify-center text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <ArrowUp
                              size={13}
                              strokeWidth={1.5}
                              class="shrink-0"
                              aria-hidden="true"
                            />
                          </button>
                          <button
                            type="button"
                            aria-label={`下移 ${LANG_LABELS[lang]}`}
                            title="下移"
                            disabled={index() ===
                              prefs().translation.layerOrder.length - 1}
                            onClick={() => moveLayer(index(), 1)}
                            class="inline-flex h-6 w-6 items-center justify-center text-[12px] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--bg-surface)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-30"
                          >
                            <ArrowDown
                              size={13}
                              strokeWidth={1.5}
                              class="shrink-0"
                              aria-hidden="true"
                            />
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
              <div class="mt-2.5 border-t border-[var(--border-hairline)] pt-1">
                <ToggleRow
                  label="缺译自动回退（单一中文）"
                  checked={prefs().translation.primaryZhOnly}
                  onChange={(checked) =>
                    updateTranslation({ primaryZhOnly: checked })}
                />
              </div>
            </SheetSection>

            <SheetSection label="次要层样式">
              <SliderRow
                label="次要层透明度"
                valueText={`${
                  Math.round(prefs().translation.secondaryOpacity * 100)
                }%`}
                min={40}
                max={100}
                step={1}
                value={Math.round(
                  prefs().translation.secondaryOpacity * 100,
                )}
                onInput={(value) =>
                  updateTranslation({ secondaryOpacity: value / 100 })}
              />
              <div class="py-1.5">
                <div class="text-[12px] text-[var(--ink-primary)]">
                  次要层字号
                </div>
                <div class="mt-1.5 flex border border-[var(--border-hairline)]">
                  <For
                    each={[
                      { value: 0.9 as const, label: "90%" },
                      { value: 1.0 as const, label: "100%" },
                    ]}
                  >
                    {(opt) => (
                      <button
                        type="button"
                        aria-pressed={prefs().translation.secondaryScale ===
                          opt.value}
                        onClick={() =>
                          updateTranslation({ secondaryScale: opt.value })}
                        class={`${SEG_BASE} ${
                          prefs().translation.secondaryScale === opt.value
                            ? SEG_ACTIVE
                            : SEG_IDLE
                        }`}
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="mt-1 space-y-1">
                <ToggleRow
                  label="显示译文来源标记"
                  checked={prefs().translation.showSourceBadge}
                  onChange={(checked) =>
                    updateTranslation({ showSourceBadge: checked })}
                />
                <ToggleRow
                  label="日文注音假名 (Furigana)"
                  checked={prefs().translation.showFurigana}
                  onChange={(checked) =>
                    updateTranslation({ showFurigana: checked })}
                />
              </div>
            </SheetSection>
          </Show>
        </Show>

        {/* ------------------------------------------------------------ */}
        {/* 排版                                                          */}
        {/* ------------------------------------------------------------ */}
        <Show when={tab() === "layout"}>
          <SheetSection label="阅读模式">
            <div class="flex border border-[var(--border-hairline)]">
              <For
                each={[
                  { value: "paginated" as const, label: "分页翻页" },
                  { value: "scrolled" as const, label: "上下滚动" },
                ]}
              >
                {(opt) => (
                  <button
                    type="button"
                    aria-pressed={prefs().flow === opt.value}
                    onClick={() => updatePrefs({ flow: opt.value })}
                    class={`${SEG_BASE} ${
                      prefs().flow === opt.value ? SEG_ACTIVE : SEG_IDLE
                    }`}
                  >
                    {opt.label}
                  </button>
                )}
              </For>
            </div>
            <Show when={prefs().flow === "paginated"}>
              <div class="mt-3">
                <div class="mb-1.5 text-[12px] text-[var(--ink-primary)]">
                  分栏
                </div>
                <div class="flex border border-[var(--border-hairline)]">
                  <For
                    each={[
                      { value: "single" as const, label: "单栏" },
                      { value: "auto-dual" as const, label: "宽屏双栏" },
                    ]}
                  >
                    {(opt) => (
                      <button
                        type="button"
                        aria-pressed={prefs().columns === opt.value}
                        onClick={() => updatePrefs({ columns: opt.value })}
                        class={`${SEG_BASE} ${
                          prefs().columns === opt.value ? SEG_ACTIVE : SEG_IDLE
                        }`}
                      >
                        {opt.label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>
          </SheetSection>

          <SheetSection label="正文大小">
            <div class="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setFontSize(fontSize() - 1)}
                disabled={fontSize() <= 14}
                aria-label="减小字号"
                class="inline-flex h-8 w-8 shrink-0 items-center justify-center border border-[var(--border-hairline)] text-[14px] leading-none text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-35"
              >
                <Minus
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </button>
              <span class="min-w-[64px] flex-1 text-center tabular-nums text-[13px] text-[var(--ink-primary)]">
                {fontSize()} px
              </span>
              <button
                type="button"
                onClick={() => setFontSize(fontSize() + 1)}
                disabled={fontSize() >= 28}
                aria-label="增大字号"
                class="inline-flex h-8 w-8 shrink-0 items-center justify-center border border-[var(--border-hairline)] text-[14px] leading-none text-[var(--ink-secondary)] transition-colors hover:border-[var(--ink-primary)] hover:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-35"
              >
                <Plus
                  size={14}
                  strokeWidth={1.5}
                  class="shrink-0"
                  aria-hidden="true"
                />
              </button>
            </div>
            <EditorialRange
              min={14}
              max={28}
              step={1}
              value={fontSize()}
              ariaLabel="字号"
              ariaValueText={`${fontSize()} px`}
              onInput={(value) => setFontSize(value)}
              class="mt-2"
            />
            <div class="mt-2">
              <ToggleRow
                label="本设备独立字号"
                note="仅保存在当前设备，不随共享偏好同步"
                checked={deviceFontSizeOverride() !== null}
                onChange={(checked) => {
                  if (checked) setDeviceFontSizeOverride(prefs().fontSize);
                  else setDeviceFontSizeOverride(null);
                }}
              />
            </div>
          </SheetSection>

          <SheetSection label="行距与段落">
            <SliderRow
              label="行高"
              valueText={prefs().lineHeight.toFixed(2)}
              value={prefs().lineHeight}
              min={1.4}
              max={2.2}
              step={0.05}
              onInput={(value) =>
                updatePrefs({ lineHeight: Number(value.toFixed(2)) })}
            />
            <SliderRow
              label="段间距"
              valueText={`${prefs().paragraphSpacing.toFixed(2)}em`}
              value={prefs().paragraphSpacing}
              min={0.2}
              max={1.6}
              step={0.05}
              onInput={(value) =>
                updatePrefs({ paragraphSpacing: Number(value.toFixed(2)) })}
            />
            <Show when={props.isMultiLang}>
              <SliderRow
                label="对照行距"
                valueText={`${prefs().pairSpacing.toFixed(2)}em`}
                value={prefs().pairSpacing}
                min={0.1}
                max={0.8}
                step={0.05}
                onInput={(value) =>
                  updatePrefs({ pairSpacing: Number(value.toFixed(2)) })}
              />
            </Show>
            <div class="py-1.5">
              <div class="mb-1.5 text-[12px] text-[var(--ink-primary)]">
                首行缩进
              </div>
              <div class="flex border border-[var(--border-hairline)]">
                <For
                  each={[
                    { value: 0 as const, label: "0 字" },
                    { value: 1 as const, label: "1 字" },
                    { value: 2 as const, label: "2 字" },
                  ]}
                >
                  {(opt) => (
                    <button
                      type="button"
                      aria-pressed={prefs().textIndent === opt.value}
                      onClick={() => updatePrefs({ textIndent: opt.value })}
                      class={`${SEG_BASE} ${
                        prefs().textIndent === opt.value
                          ? SEG_ACTIVE
                          : SEG_IDLE
                      }`}
                    >
                      {opt.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </SheetSection>

          <SheetSection label="版心与字体">
            <SliderRow
              label="正文最大宽度"
              valueText={`${prefs().maxWidth}px`}
              value={prefs().maxWidth}
              min={560}
              max={1120}
              step={20}
              onInput={(value) =>
                updatePrefs({ maxWidth: Math.round(value / 20) * 20 })}
            />
            <div class="mt-3">
              <label class="mb-1.5 block text-[12px] text-[var(--ink-primary)]">
                正文字体
              </label>
              <select
                value={prefs().primaryFont}
                onChange={(e) =>
                  updatePrefs({
                    primaryFont: e.currentTarget.value as PrimaryFontId,
                  })}
                class={SELECT_CLASS}
              >
                <For each={primaryFontOptions()}>
                  {(opt) => <option value={opt.value}>{opt.label}</option>}
                </For>
              </select>
            </div>
            <div class="mt-3">
              <label class="mb-1.5 block text-[12px] text-[var(--ink-primary)]">
                日文字体
              </label>
              <select
                value={prefs().jpFont}
                onChange={(e) =>
                  updatePrefs({ jpFont: e.currentTarget.value as JpFontId })}
                class={SELECT_CLASS}
              >
                <For each={jpFontOptions()}>
                  {(opt) => <option value={opt.value}>{opt.label}</option>}
                </For>
              </select>
            </div>
          </SheetSection>
        </Show>

        {/* ------------------------------------------------------------ */}
        {/* 外观                                                          */}
        {/* ------------------------------------------------------------ */}
        <Show when={tab() === "appearance"}>
          <SheetSection label="主题">
            <div class="grid grid-cols-3 gap-2">
              <For each={THEME_ORDER}>
                {(id) => {
                  const palette = THEME_PALETTES[id];
                  const active = () => prefs().theme === id;
                  return (
                    <button
                      type="button"
                      aria-pressed={active()}
                      onClick={() => updatePrefs({ theme: id })}
                      class="relative block border border-[var(--border-hairline)] p-1.5 text-left transition-colors hover:border-[var(--ink-muted)]"
                    >
                      <span
                        class="flex h-7 w-full overflow-hidden border border-[var(--border-hairline)]"
                        aria-hidden="true"
                      >
                        <span
                          class="flex-1"
                          style={{ "background-color": palette.bgCanvas }}
                        />
                        <span
                          class="w-1/4"
                          style={{ "background-color": palette.bgSurface }}
                        />
                        <span
                          class="w-1/5"
                          style={{ "background-color": palette.inkPrimary }}
                        />
                      </span>
                      <span class="mt-1.5 block truncate text-[11px] text-[var(--ink-primary)]">
                        {palette.label}
                      </span>
                      <Show when={active()}>
                        <span
                          class="pointer-events-none absolute inset-0 border-2 border-[var(--ink-primary)]"
                          aria-hidden="true"
                        />
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </SheetSection>

          <SheetSection label="界面">
            <div class="space-y-1">
              <ToggleRow
                label="全站跟随阅读器主题"
                checked={prefs().followThemeSitewide}
                onChange={(checked) =>
                  updatePrefs({ followThemeSitewide: checked })}
              />
              <ToggleRow
                label="底部极简页脚"
                checked={prefs().showAmbientFooter}
                onChange={(checked) =>
                  updatePrefs({ showAmbientFooter: checked })}
              />
            </div>
          </SheetSection>
        </Show>
      </div>
    </AdaptiveSheet>
  );
}

export default SettingsSheet;
