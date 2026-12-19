// Reactive reader-preferences store with offline-first localStorage persistence,
// debounced LWW sync to /api/prefs, local-only device font size override,
// and custom font list hydration.

import {
  createMemo,
  createRoot,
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
  readDeviceFontSizeOverride,
  readLocalPrefs,
  writeDeviceFontSizeOverride,
  writeLocalPrefs,
} from "../lib/prefs_sync.ts";

export type ReaderPrefsPatch =
  & Partial<Omit<ReaderPreferences, "translation">>
  & { translation?: Partial<TranslationDisplayPrefs> };

const SAVE_DEBOUNCE_MS = 400;

const initialLocal = readLocalPrefs();

const [prefs, setPrefsSignal] = createSignal<ReaderPreferences>(
  initialLocal.readerPrefs,
);
const [prefsUpdatedAt, setPrefsUpdatedAt] = createSignal<number>(
  initialLocal.readerPrefsUpdatedAt,
);
const [deviceFontSizeOverride, setDeviceFontSizeOverrideSignal] = createSignal<
  number | null
>(readDeviceFontSizeOverride());
const [fonts, setFonts] = createSignal<FontInfo[]>([]);
const [skippedFonts, setSkippedFonts] = createSignal<SkippedFontInfo[]>([]);
const [loading, setLoading] = createSignal<boolean>(false);

// Apply the persisted theme immediately (theme-init.js already ran, keep in sync).
applyDocumentTheme(initialLocal.readerPrefs);

const effectivePrefs: Accessor<ReaderPreferences> = createRoot(() =>
  createMemo<ReaderPreferences>(() => {
    const base = prefs();
    const override = deviceFontSizeOverride();
    if (override === null) return base;
    return { ...base, fontSize: override };
  })
);

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPut: { readerPrefs: ReaderPreferences; readerPrefsUpdatedAt: number } | null =
  null;
let saveSeq = 0;

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, val] of Object.entries(value)) {
    if (val !== undefined) {
      (out as Record<string, unknown>)[key] = val;
    }
  }
  return out;
}

function applyRemotePrefs(remote: ReaderPreferences, updatedAt: number): void {
  const sanitized = sanitizeReaderPreferences(remote);
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  pendingPut = null;
  saveSeq++;
  setPrefsSignal(sanitized);
  setPrefsUpdatedAt(updatedAt);
  writeLocalPrefs(sanitized, updatedAt);
  applyDocumentTheme(sanitized);
}

function flushSave(): void {
  saveTimer = null;
  const body = pendingPut;
  pendingPut = null;
  if (!body) return;
  const seq = ++saveSeq;
  api.putPrefs(body).then((res) => {
    if (seq !== saveSeq) return;
    if (
      res &&
      typeof res.readerPrefsUpdatedAt === "number" &&
      res.readerPrefsUpdatedAt > body.readerPrefsUpdatedAt &&
      pendingPut === null &&
      prefsUpdatedAt() === body.readerPrefsUpdatedAt
    ) {
      // Another device won LWW: adopt the newer server preferences.
      applyRemotePrefs(res.readerPrefs, res.readerPrefsUpdatedAt);
    }
  }).catch(() => {
    // Offline / server error: keep local state; next hydrate will reconcile.
  });
}

function scheduleSave(
  next: ReaderPreferences,
  updatedAt: number,
): void {
  pendingPut = { readerPrefs: next, readerPrefsUpdatedAt: updatedAt };
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, SAVE_DEBOUNCE_MS);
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
  scheduleSave(merged, updatedAt);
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

function setDeviceFontSizeOverride(size: number | null): void {
  writeDeviceFontSizeOverride(size);
  setDeviceFontSizeOverrideSignal(readDeviceFontSizeOverride());
}

async function refreshFonts(): Promise<void> {
  const res: FontsListResponse = await api.listFonts();
  setFonts(Array.isArray(res.fonts) ? res.fonts : []);
  setSkippedFonts(Array.isArray(res.skipped) ? res.skipped : []);
}

async function hydrateFromServer(): Promise<void> {
  setLoading(true);
  try {
    const [prefsResult, fontsResult] = await Promise.allSettled([
      api.getPrefs(),
      api.listFonts(),
    ]);

    if (fontsResult.status === "fulfilled") {
      const fontsRes = fontsResult.value;
      setFonts(Array.isArray(fontsRes.fonts) ? fontsRes.fonts : []);
      setSkippedFonts(
        Array.isArray(fontsRes.skipped) ? fontsRes.skipped : [],
      );
    }

    if (prefsResult.status === "fulfilled") {
      const server = prefsResult.value;
      const localTs = prefsUpdatedAt();
      const serverTs = typeof server.readerPrefsUpdatedAt === "number"
        ? server.readerPrefsUpdatedAt
        : 0;
      if (serverTs > localTs) {
        applyRemotePrefs(server.readerPrefs, serverTs);
      } else if (localTs > serverTs) {
        const body = { readerPrefs: prefs(), readerPrefsUpdatedAt: localTs };
        try {
          const pushed = await api.putPrefs(body);
          if (
            pushed &&
            typeof pushed.readerPrefsUpdatedAt === "number" &&
            pushed.readerPrefsUpdatedAt > localTs &&
            prefsUpdatedAt() === localTs
          ) {
            applyRemotePrefs(pushed.readerPrefs, pushed.readerPrefsUpdatedAt);
          }
        } catch {
          // Keep local prefs; they remain persisted in localStorage.
        }
      } else {
        applyDocumentTheme(prefs());
      }
    } else {
      applyDocumentTheme(prefs());
    }
  } finally {
    setLoading(false);
  }
}

const prefsStore = {
  prefs,
  effectivePrefs,
  deviceFontSizeOverride,
  fonts,
  skippedFonts,
  loading,
  updatePrefs,
  updateTranslation,
  setDeviceFontSizeOverride,
  refreshFonts,
  hydrateFromServer,
};

export type PrefsStore = typeof prefsStore;

export function usePrefs(): PrefsStore {
  return prefsStore;
}
