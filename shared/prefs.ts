// Reader preferences, Write.as cool/borderless/sharp-corner design tokens, and app settings.
// Shared between Deno server (state/settings.json) and SolidJS client (localStorage + CSS).

import type { LangKey } from "./models.ts";

export type ThemeId =
  | "cool-white"
  | "cool-slate"
  | "warm-paper"
  | "sage-mist"
  | "slate-dark"
  | "oled-black";

export type ReaderFlow = "paginated" | "scrolled";
export type ReaderColumns = "single" | "auto-dual";
export type BuiltinFontId = "serif" | "sans" | "kai" | "jp-mincho";
export type JpFontId = "auto-jp-mincho" | "follow-primary" | BuiltinFontId | `custom:${string}`;
export type PrimaryFontId = BuiltinFontId | `custom:${string}`;
export type TranslationPresetId = "zh" | "zh-jp" | "dual-zh" | "jp" | "custom";

export interface TranslationDisplayPrefs {
  layerOrder: [LangKey, LangKey, LangKey];
  enabled: Record<LangKey, boolean>;
  /** When true, displays only the highest-priority available Chinese translation (Sakura or GPT) per paragraph. */
  primaryZhOnly: boolean;
  secondaryOpacity: number; // 0.4 .. 1.0
  secondaryScale: 0.9 | 1.0;
  showSourceBadge: boolean;
  showFurigana: boolean;
}

export interface ReaderPreferences {
  theme: ThemeId;
  followThemeSitewide: boolean;
  flow: ReaderFlow;
  columns: ReaderColumns;
  primaryFont: PrimaryFontId;
  jpFont: JpFontId;
  fontSize: number; // 14..28 px
  lineHeight: number; // 1.4..2.2
  paragraphSpacing: number; // 0.2..1.6 em
  pairSpacing: number; // 0.1..0.8 em (gap between ZH and JP in same pair)
  textIndent: 0 | 1 | 2; // em
  maxWidth: number; // 560..1120 px
  showAmbientFooter: boolean;
  translation: TranslationDisplayPrefs;
}

export interface SyncSettings {
  autoSyncEnabled: boolean;
  autoSyncIntervalHours: number; // default 24 (1..720)
  jsonConcurrency: number; // default 2 (1..8)
  jsonRps: number; // default 2.0 (0.5..16.0)
  wenkuCooldownMs: number; // default 1500 (500..10000)
  /** Online Novelia Web favorite collection IDs excluded from full sync. */
  disabledRemoteWebFolders: string[];
  /** Online Novelia Wenku favorite collection IDs excluded from full sync. */
  disabledRemoteWenkuFolders: string[];
}

export interface UiSettings {
  libraryView: "list" | "grid";
  defaultSort: "last_read" | "updated" | "added" | "title";
}

export interface AppSettingsDiskState {
  schemaVersion: 1;
  readerPrefsUpdatedAt: number; // unix ms for LWW cross-device sync
  readerPrefs: ReaderPreferences;
  sync: SyncSettings;
  ui: UiSettings;
}

export interface ThemePalette {
  id: ThemeId;
  label: string;
  isDark: boolean;
  bgCanvas: string;
  bgSurface: string;
  bgSubtle: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  borderHairline: string;
  accentInk: string;
  accentBrand: string;
  inkGpt: string;
  inkSakura: string;
  selectionBg: string;
}

/**
 * Calibrated Write.as aesthetic:
 *   - Cool, crisp editorial white / slate-gray default
 *   - Borderless hierarchy driven by whitespace & quiet surface shifts
 *   - 0px sharp corners everywhere
 */
export const THEME_PALETTES: Record<ThemeId, ThemePalette> = {
  "cool-white": {
    id: "cool-white",
    label: "素白",
    isDark: false,
    bgCanvas: "#FFFFFF",
    bgSurface: "#F6F7F9",
    bgSubtle: "#EBEEF2",
    inkPrimary: "#111315",
    inkSecondary: "#4B525B",
    inkMuted: "#868E99",
    borderHairline: "#E5E8ED",
    accentInk: "#111315",
    accentBrand: "#2B4C7E",
    inkGpt: "#2F5E50",
    inkSakura: "#7B4B62",
    selectionBg: "#DCE4EF",
  },
  "cool-slate": {
    id: "cool-slate",
    label: "冷灰",
    isDark: false,
    bgCanvas: "#F1F3F6",
    bgSurface: "#E7EBF0",
    bgSubtle: "#DCE2EA",
    inkPrimary: "#14181F",
    inkSecondary: "#4C5563",
    inkMuted: "#7E8897",
    borderHairline: "#D7DDE6",
    accentInk: "#18202B",
    accentBrand: "#2C5282",
    inkGpt: "#2E5B52",
    inkSakura: "#764B63",
    selectionBg: "#CFD9E6",
  },
  "warm-paper": {
    id: "warm-paper",
    label: "暖纸",
    isDark: false,
    bgCanvas: "#F8F6F1",
    bgSurface: "#EFECE4",
    bgSubtle: "#E6E1D7",
    inkPrimary: "#1E1D1B",
    inkSecondary: "#57534E",
    inkMuted: "#8A847B",
    borderHairline: "#E2DDD3",
    accentInk: "#262421",
    accentBrand: "#5A6577",
    inkGpt: "#3C5E48",
    inkSakura: "#824D5C",
    selectionBg: "#E2DDD2",
  },
  "sage-mist": {
    id: "sage-mist",
    label: "青茗",
    isDark: false,
    bgCanvas: "#ECF1EE",
    bgSurface: "#E2EAE5",
    bgSubtle: "#D6E1DB",
    inkPrimary: "#16201B",
    inkSecondary: "#46584E",
    inkMuted: "#75897E",
    borderHairline: "#CFE0D6",
    accentInk: "#1C2E24",
    accentBrand: "#2F5D50",
    inkGpt: "#2A5B47",
    inkSakura: "#784C5E",
    selectionBg: "#C9DBD0",
  },
  "slate-dark": {
    id: "slate-dark",
    label: "冷炭",
    isDark: true,
    bgCanvas: "#141619",
    bgSurface: "#1B1E23",
    bgSubtle: "#242830",
    inkPrimary: "#DCE0E6",
    inkSecondary: "#959DA8",
    inkMuted: "#67707C",
    borderHairline: "#252932",
    accentInk: "#E6EAF0",
    accentBrand: "#6C93C4",
    inkGpt: "#75A897",
    inkSakura: "#BA869C",
    selectionBg: "#293445",
  },
  "oled-black": {
    id: "oled-black",
    label: "纯黑",
    isDark: true,
    bgCanvas: "#000000",
    bgSurface: "#0B0C0E",
    bgSubtle: "#16181C",
    inkPrimary: "#C8CDD4",
    inkSecondary: "#858C96",
    inkMuted: "#596069",
    borderHairline: "#1A1D22",
    accentInk: "#D8DCE2",
    accentBrand: "#6A8FBF",
    inkGpt: "#6B9D8C",
    inkSakura: "#AF7D92",
    selectionBg: "#1F2836",
  },
};

export const THEME_ORDER: ThemeId[] = [
  "cool-white",
  "cool-slate",
  "warm-paper",
  "sage-mist",
  "slate-dark",
  "oled-black",
];

export const DEFAULT_READER_PREFS: ReaderPreferences = {
  theme: "cool-white",
  followThemeSitewide: true,
  flow: "paginated",
  columns: "single",
  primaryFont: "serif",
  jpFont: "auto-jp-mincho",
  fontSize: 18,
  lineHeight: 1.8,
  paragraphSpacing: 0.75,
  pairSpacing: 0.25,
  textIndent: 2,
  maxWidth: 720,
  showAmbientFooter: true,
  translation: {
    layerOrder: ["sakura", "gpt", "jp"],
    enabled: { sakura: true, gpt: true, jp: false },
    primaryZhOnly: true,
    secondaryOpacity: 0.7,
    secondaryScale: 0.9,
    showSourceBadge: false,
    showFurigana: true,
  },
};

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  autoSyncEnabled: true,
  autoSyncIntervalHours: 24,
  jsonConcurrency: 2,
  jsonRps: 2.0,
  wenkuCooldownMs: 1500,
  disabledRemoteWebFolders: [],
  disabledRemoteWenkuFolders: [],
};

export const DEFAULT_UI_SETTINGS: UiSettings = {
  libraryView: "list",
  defaultSort: "last_read",
};

export function createDefaultAppSettings(): AppSettingsDiskState {
  return {
    schemaVersion: 1,
    readerPrefsUpdatedAt: 0,
    readerPrefs: structuredClone(DEFAULT_READER_PREFS),
    sync: {
      ...DEFAULT_SYNC_SETTINGS,
      disabledRemoteWebFolders: [],
      disabledRemoteWenkuFolders: [],
    },
    ui: { ...DEFAULT_UI_SETTINGS },
  };
}

export function detectTranslationPreset(t: TranslationDisplayPrefs): TranslationPresetId {
  const { enabled, primaryZhOnly } = t;
  if (enabled.sakura && enabled.gpt && !enabled.jp && primaryZhOnly) return "zh";
  if (enabled.sakura && enabled.gpt && enabled.jp && primaryZhOnly) return "zh-jp";
  if (enabled.sakura && enabled.gpt && !enabled.jp && !primaryZhOnly) return "dual-zh";
  if (!enabled.sakura && !enabled.gpt && enabled.jp) return "jp";
  return "custom";
}

export function applyTranslationPreset(
  current: TranslationDisplayPrefs,
  preset: Exclude<TranslationPresetId, "custom">,
): TranslationDisplayPrefs {
  switch (preset) {
    case "zh":
      return { ...current, enabled: { sakura: true, gpt: true, jp: false }, primaryZhOnly: true };
    case "zh-jp":
      return { ...current, enabled: { sakura: true, gpt: true, jp: true }, primaryZhOnly: true };
    case "dual-zh":
      return { ...current, enabled: { sakura: true, gpt: true, jp: false }, primaryZhOnly: false };
    case "jp":
      return { ...current, enabled: { sakura: false, gpt: false, jp: true }, primaryZhOnly: false };
  }
}

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}

function sanitizeStringIdList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sanitizeSyncSettings(input: unknown): SyncSettings {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<SyncSettings>;
  const intervalRaw = Number(raw.autoSyncIntervalHours);
  const concRaw = Number(raw.jsonConcurrency);
  const rpsRaw = Number(raw.jsonRps);
  const cooldownRaw = Number(raw.wenkuCooldownMs);

  return {
    autoSyncEnabled: typeof raw.autoSyncEnabled === "boolean"
      ? raw.autoSyncEnabled
      : DEFAULT_SYNC_SETTINGS.autoSyncEnabled,
    autoSyncIntervalHours: Number.isFinite(intervalRaw)
      ? Math.round(clamp(intervalRaw, 1, 720))
      : DEFAULT_SYNC_SETTINGS.autoSyncIntervalHours,
    jsonConcurrency: Number.isFinite(concRaw)
      ? Math.round(clamp(concRaw, 1, 8))
      : DEFAULT_SYNC_SETTINGS.jsonConcurrency,
    jsonRps: Number.isFinite(rpsRaw)
      ? Math.round(clamp(rpsRaw, 0.5, 16) * 10) / 10
      : DEFAULT_SYNC_SETTINGS.jsonRps,
    wenkuCooldownMs: Number.isFinite(cooldownRaw)
      ? Math.round(clamp(cooldownRaw, 500, 10_000))
      : DEFAULT_SYNC_SETTINGS.wenkuCooldownMs,
    disabledRemoteWebFolders: sanitizeStringIdList(raw.disabledRemoteWebFolders),
    disabledRemoteWenkuFolders: sanitizeStringIdList(raw.disabledRemoteWenkuFolders),
  };
}

export function sanitizeReaderPreferences(input: unknown): ReaderPreferences {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<ReaderPreferences>;
  const theme: ThemeId =
    typeof raw.theme === "string" && raw.theme in THEME_PALETTES
      ? (raw.theme as ThemeId)
      : DEFAULT_READER_PREFS.theme;
  const rawT = (raw.translation && typeof raw.translation === "object"
    ? raw.translation
    : {}) as Partial<TranslationDisplayPrefs>;

  const validLangs: LangKey[] = ["sakura", "gpt", "jp"];
  let layerOrder: [LangKey, LangKey, LangKey] = [...DEFAULT_READER_PREFS.translation.layerOrder];
  if (Array.isArray(rawT.layerOrder) && rawT.layerOrder.length === 3) {
    const uniq = new Set(rawT.layerOrder);
    if (uniq.size === 3 && validLangs.every((k) => uniq.has(k))) {
      layerOrder = [rawT.layerOrder[0], rawT.layerOrder[1], rawT.layerOrder[2]];
    }
  }

  const enabled: Record<LangKey, boolean> = {
    sakura: typeof rawT.enabled?.sakura === "boolean" ? rawT.enabled.sakura : DEFAULT_READER_PREFS.translation.enabled.sakura,
    gpt: typeof rawT.enabled?.gpt === "boolean" ? rawT.enabled.gpt : DEFAULT_READER_PREFS.translation.enabled.gpt,
    jp: typeof rawT.enabled?.jp === "boolean" ? rawT.enabled.jp : DEFAULT_READER_PREFS.translation.enabled.jp,
  };
  if (!enabled.sakura && !enabled.gpt && !enabled.jp) {
    enabled.sakura = true;
  }

  return {
    theme,
    followThemeSitewide: typeof raw.followThemeSitewide === "boolean" ? raw.followThemeSitewide : DEFAULT_READER_PREFS.followThemeSitewide,
    flow: raw.flow === "scrolled" ? "scrolled" : "paginated",
    columns: raw.columns === "auto-dual" ? "auto-dual" : "single",
    primaryFont: typeof raw.primaryFont === "string" && raw.primaryFont.length > 0
      ? (raw.primaryFont as PrimaryFontId)
      : DEFAULT_READER_PREFS.primaryFont,
    jpFont: typeof raw.jpFont === "string" && raw.jpFont.length > 0
      ? (raw.jpFont as JpFontId)
      : DEFAULT_READER_PREFS.jpFont,
    fontSize: Math.round(clamp(Number(raw.fontSize ?? DEFAULT_READER_PREFS.fontSize), 14, 28)),
    lineHeight: Math.round(clamp(Number(raw.lineHeight ?? DEFAULT_READER_PREFS.lineHeight), 1.4, 2.2) * 20) / 20,
    paragraphSpacing: Math.round(clamp(Number(raw.paragraphSpacing ?? DEFAULT_READER_PREFS.paragraphSpacing), 0.2, 1.6) * 20) / 20,
    pairSpacing: Math.round(clamp(Number(raw.pairSpacing ?? DEFAULT_READER_PREFS.pairSpacing), 0.1, 0.8) * 20) / 20,
    textIndent: raw.textIndent === 0 || raw.textIndent === 1 || raw.textIndent === 2 ? raw.textIndent : DEFAULT_READER_PREFS.textIndent,
    maxWidth: Math.round(clamp(Number(raw.maxWidth ?? DEFAULT_READER_PREFS.maxWidth), 560, 1120) / 20) * 20,
    showAmbientFooter: typeof raw.showAmbientFooter === "boolean" ? raw.showAmbientFooter : DEFAULT_READER_PREFS.showAmbientFooter,
    translation: {
      layerOrder,
      enabled,
      primaryZhOnly: typeof rawT.primaryZhOnly === "boolean" ? rawT.primaryZhOnly : DEFAULT_READER_PREFS.translation.primaryZhOnly,
      secondaryOpacity: Math.round(clamp(Number(rawT.secondaryOpacity ?? DEFAULT_READER_PREFS.translation.secondaryOpacity), 0.4, 1.0) * 100) / 100,
      secondaryScale: rawT.secondaryScale === 1.0 ? 1.0 : 0.9,
      showSourceBadge: typeof rawT.showSourceBadge === "boolean" ? rawT.showSourceBadge : DEFAULT_READER_PREFS.translation.showSourceBadge,
      showFurigana: typeof rawT.showFurigana === "boolean" ? rawT.showFurigana : DEFAULT_READER_PREFS.translation.showFurigana,
    },
  };
}
