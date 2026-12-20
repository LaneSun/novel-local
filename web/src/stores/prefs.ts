// Reactive reader-preferences store with local-only localStorage persistence,
// zero-flash theme application, cross-tab sync, and custom font list hydration.

import {
  createSignal,
  type Accessor,
} from "solid-js";
import type { FontsListResponse } from "@shared/api.ts";
import type { FontInfo, SkippedFontInfo } from "@shared/models.ts";
import {
  applyTranslationPreset,
  sanitizeReaderPreferences,
  type ReaderPreferences,
  type TranslationDisplayPrefs,
  type TranslationPresetId,
} from "@shared/prefs.ts";
import { api } from "../lib/api_client.ts";
import {
  applyDocumentTheme,
  migrateLegacyDeviceFontSize,
  PREFS_STORAGE_KEY,
  readLocalPrefs,
  writeLocalPrefs,
} from "../lib/prefs_sync.ts";

export type ReaderPrefsPatch =
  & Partial<Omit<ReaderPreferences, "translation">>
  & { translation?: Partial<TranslationDisplayPrefs> };

const initialLocal = migrateLegacyDeviceFontSize(readLocalPrefs());

const [prefs, setPrefsSignal] = createSignal<ReaderPreferences>(
  initialLocal.readerPrefs,
);
const [prefsUpdatedAt, setPrefsUpdatedAt] = createSignal<number>(
  initialLocal.readerPrefsUpdatedAt,
);
const [fonts, setFonts] = createSignal<FontInfo[]>([]);
const [skippedFonts, setSkippedFonts] = createSignal<SkippedFontInfo[]>([]);
const [loading, setLoading] = createSignal<boolean>(false);

// Apply the persisted theme immediately (theme-init.js already ran, keep in sync).
applyDocumentTheme(initialLocal.readerPrefs);

// All reader/theme preferences are client-only; effectivePrefs mirrors the local store.
const effectivePrefs: Accessor<ReaderPreferences> = prefs;

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, val] of Object.entries(value)) {
    if (val !== undefined) {
      (out as Record<string, unknown>)[key] = val;
    }
  }
  return out;
}

// Keep multiple tabs in the same browser in sync without any server calls.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== PREFS_STORAGE_KEY) return;
    const local = readLocalPrefs();
    setPrefsSignal(local.readerPrefs);
    setPrefsUpdatedAt(local.readerPrefsUpdatedAt);
    applyDocumentTheme(local.readerPrefs);
  });
}

function updatePrefs(
  patchOrFn: ReaderPrefsPatch | ((prev: ReaderPreferences) => ReaderPreferences),
): ReaderPreferences {
  const current = prefs();
  let merged: ReaderPreferences;
  if (typeof patchOrFn === "function") {
    merged = sanitizeReaderPreferences(patchOrFn(current));
  } else {
    const cleanPatch = stripUndefined(patchOrFn);
    const patchTranslation = patchOrFn.translation;
    let nextTranslation: TranslationDisplayPrefs = current.translation;
    if (patchTranslation) {
      const cleanTranslation = stripUndefined(patchTranslation);
      nextTranslation = {
        ...current.translation,
        ...cleanTranslation,
        ...(patchTranslation.enabled
          ? { enabled: { ...current.translation.enabled, ...patchTranslation.enabled } }
          : {}),
      };
    }
    merged = sanitizeReaderPreferences({
      ...current,
      ...cleanPatch,
      translation: nextTranslation,
    });
  }
  const updatedAt = Date.now();
  setPrefsSignal(merged);
  setPrefsUpdatedAt(updatedAt);
  writeLocalPrefs(merged, updatedAt);
  applyDocumentTheme(merged);
  return merged;
}

function updateTranslation(
  patchOrPreset:
    | Partial<TranslationDisplayPrefs>
    | TranslationPresetId
    | ((prev: TranslationDisplayPrefs) => TranslationDisplayPrefs),
): ReaderPreferences {
  if (typeof patchOrPreset === "function") {
    return updatePrefs({ translation: patchOrPreset(prefs().translation) });
  }
  if (typeof patchOrPreset === "string") {
    if (patchOrPreset === "custom") return prefs();
    const nextTranslation = applyTranslationPreset(
      prefs().translation,
      patchOrPreset,
    );
    return updatePrefs({ translation: nextTranslation });
  }
  return updatePrefs({ translation: patchOrPreset });
}

async function refreshFonts(): Promise<void> {
  const res: FontsListResponse = await api.listFonts();
  setFonts(Array.isArray(res.fonts) ? res.fonts : []);
  setSkippedFonts(Array.isArray(res.skipped) ? res.skipped : []);
}

async function hydrateFromServer(): Promise<void> {
  setLoading(true);
  try {
    const fontsRes = await api.listFonts();
    setFonts(Array.isArray(fontsRes.fonts) ? fontsRes.fonts : []);
    setSkippedFonts(
      Array.isArray(fontsRes.skipped) ? fontsRes.skipped : [],
    );
  } catch {
    // Offline / server error: keep local fonts list; preferences stay local.
  } finally {
    applyDocumentTheme(prefs());
    setLoading(false);
  }
}

const prefsStore = {
  prefs,
  effectivePrefs,
  fonts,
  skippedFonts,
  loading,
  updatePrefs,
  updateTranslation,
  refreshFonts,
  hydrateFromServer,
};

export type PrefsStore = typeof prefsStore;

export function usePrefs(): PrefsStore {
  return prefsStore;
}
