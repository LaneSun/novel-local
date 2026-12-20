// Local device persistence + zero-flash theme application.
// Storage keys MUST match web/public/theme-init.js:
//   - "novel:prefs:v1"          -> { readerPrefs, readerPrefsUpdatedAt }
//   - "novel:device:fontSize:v1" -> legacy local-only font size override (14..28)
//   - "novel:ui:v1"             -> client-only library UI defaults

import {
  DEFAULT_READER_PREFS,
  DEFAULT_UI_SETTINGS,
  sanitizeReaderPreferences,
  THEME_PALETTES,
  type ReaderPreferences,
  type ThemeId,
  type UiSettings,
} from "@shared/prefs.ts";

export const PREFS_STORAGE_KEY = "novel:prefs:v1";
export const DEVICE_FONT_SIZE_STORAGE_KEY = "novel:device:fontSize:v1";
export const UI_STORAGE_KEY = "novel:ui:v1";

export const FONT_SIZE_MIN = 14;
export const FONT_SIZE_MAX = 28;

export interface LocalPrefsSnapshot {
  readerPrefs: ReaderPreferences;
  readerPrefsUpdatedAt: number;
}

function defaultLocalPrefs(): LocalPrefsSnapshot {
  return {
    readerPrefs: structuredClone(DEFAULT_READER_PREFS),
    readerPrefsUpdatedAt: 0,
  };
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_READER_PREFS.fontSize;
  const rounded = Math.round(value);
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, rounded));
}

export function readLocalPrefs(): LocalPrefsSnapshot {
  const storage = getStorage();
  if (!storage) return defaultLocalPrefs();
  try {
    const raw = storage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return defaultLocalPrefs();
    const parsed = JSON.parse(raw) as
      | { readerPrefs?: unknown; readerPrefsUpdatedAt?: unknown }
      | unknown;
    if (!parsed || typeof parsed !== "object") return defaultLocalPrefs();
    const obj = parsed as {
      readerPrefs?: unknown;
      readerPrefsUpdatedAt?: unknown;
    };
    // theme-init.js tolerates both wrapped { readerPrefs } and bare prefs objects.
    const rawPrefs = obj.readerPrefs !== undefined ? obj.readerPrefs : parsed;
    const updatedAt =
      typeof obj.readerPrefsUpdatedAt === "number" &&
        Number.isFinite(obj.readerPrefsUpdatedAt) &&
        obj.readerPrefsUpdatedAt >= 0
        ? obj.readerPrefsUpdatedAt
        : 0;
    return {
      readerPrefs: sanitizeReaderPreferences(rawPrefs),
      readerPrefsUpdatedAt: updatedAt,
    };
  } catch {
    return defaultLocalPrefs();
  }
}

export function writeLocalPrefs(
  prefs: ReaderPreferences,
  updatedAt: number,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const payload = {
      readerPrefs: prefs,
      readerPrefsUpdatedAt:
        typeof updatedAt === "number" && Number.isFinite(updatedAt)
          ? updatedAt
          : Date.now(),
    };
    storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage might be full or disabled (private mode); in-memory state still works.
  }
}

export function sanitizeUiSettings(input: unknown): UiSettings {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<
    UiSettings
  >;
  return {
    libraryView: raw.libraryView === "grid" ? "grid" : "list",
    defaultSort:
      raw.defaultSort === "updated" ||
        raw.defaultSort === "added" ||
        raw.defaultSort === "title"
        ? raw.defaultSort
        : "last_read",
  };
}

export function readLocalUiSettings(): UiSettings {
  const storage = getStorage();
  if (!storage) return { ...DEFAULT_UI_SETTINGS };
  try {
    const raw = storage.getItem(UI_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_SETTINGS };
    return sanitizeUiSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_UI_SETTINGS };
  }
}

export function writeLocalUiSettings(
  ui: Partial<UiSettings>,
): UiSettings {
  const next = sanitizeUiSettings({
    ...readLocalUiSettings(),
    ...ui,
  });
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(UI_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage might be full or disabled (private mode); in-memory state still works.
    }
  }
  return next;
}

export function migrateLegacyDeviceFontSize(
  snapshot: LocalPrefsSnapshot,
): LocalPrefsSnapshot {
  const storage = getStorage();
  if (!storage) return snapshot;
  try {
    const raw = storage.getItem(DEVICE_FONT_SIZE_STORAGE_KEY);
    if (raw === null || raw === "") return snapshot;
    const parsed = Number(raw);
    if (
      !Number.isFinite(parsed) ||
      parsed < FONT_SIZE_MIN ||
      parsed > FONT_SIZE_MAX
    ) {
      return snapshot;
    }
    const override = clampFontSize(parsed);
    const updated: LocalPrefsSnapshot = {
      readerPrefs: {
        ...snapshot.readerPrefs,
        fontSize: override,
      },
      readerPrefsUpdatedAt: snapshot.readerPrefsUpdatedAt,
    };
    writeLocalPrefs(updated.readerPrefs, updated.readerPrefsUpdatedAt);
    storage.removeItem(DEVICE_FONT_SIZE_STORAGE_KEY);
    return updated;
  } catch {
    return snapshot;
  }
}

export function readDeviceFontSizeOverride(): number | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(DEVICE_FONT_SIZE_STORAGE_KEY);
    if (raw === null || raw === "") return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return null;
    return clampFontSize(parsed);
  } catch {
    return null;
  }
}

export function writeDeviceFontSizeOverride(size: number | null): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (size === null || !Number.isFinite(size)) {
      storage.removeItem(DEVICE_FONT_SIZE_STORAGE_KEY);
      return;
    }
    storage.setItem(
      DEVICE_FONT_SIZE_STORAGE_KEY,
      String(clampFontSize(size)),
    );
  } catch {
    // Ignore storage failures.
  }
}

export function resolveSiteTheme(prefs: ReaderPreferences): ThemeId {
  if (prefs.followThemeSitewide === false) return "cool-white";
  return prefs.theme in THEME_PALETTES ? prefs.theme : "cool-white";
}

/**
 * Apply the site-wide theme to the document root.
 * When `followThemeSitewide === false`, the site stays on cool-white while the
 * reader iframe still uses `prefs.theme` (handled by reader_styles.ts).
 */
export function applyDocumentTheme(prefs: ReaderPreferences): void {
  if (typeof document === "undefined") return;
  const themeId = resolveSiteTheme(prefs);
  const palette = THEME_PALETTES[themeId] ?? THEME_PALETTES["cool-white"];
  const root = document.documentElement;
  if (root) {
    root.dataset.theme = themeId;
  }
  try {
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head?.appendChild(meta);
    }
    meta.setAttribute("content", palette.bgCanvas);
  } catch {
    // Head may not be ready in unusual embeds; dataset theme is still applied.
  }
}
