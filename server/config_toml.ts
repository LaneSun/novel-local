// Unified application TOML configuration & runtime settings module.
// Uses @std/toml for spec-compliant parsing and formats clean, human-editable
// TOML with atomic same-directory writes (safe across distinct filesystem mounts).

import { dirname, join } from "@std/path";
import { parse as parseToml } from "@std/toml";
import type { LangKey } from "@shared/models.ts";
import {
  DEFAULT_READER_PREFS,
  DEFAULT_SYNC_SETTINGS,
  DEFAULT_UI_SETTINGS,
  createDefaultAppSettings,
  sanitizeReaderPreferences,
  type AppSettingsDiskState,
  type ReaderPreferences,
  type SyncSettings,
  type TranslationDisplayPrefs,
  type UiSettings,
} from "@shared/prefs.ts";

export interface RawServerTomlSections {
  server: {
    host: string;
    port: number;
    webDistDir: string;
  };
  storage: {
    dataRoot: string;
    cacheDir: string;
    runtimeDir: string;
  };
  auth: {
    envFile: string;
  };
}

export interface ParsedConfigToml {
  server: Partial<RawServerTomlSections["server"]>;
  storage: Partial<RawServerTomlSections["storage"]>;
  auth: Partial<RawServerTomlSections["auth"]>;
  hasAppSettings: boolean;
  appSettings: AppSettingsDiskState;
}

export const DEFAULT_SERVER_TOML_SECTIONS: RawServerTomlSections = {
  server: {
    host: "0.0.0.0",
    port: 8787,
    webDistDir: "dist/web",
  },
  storage: {
    dataRoot: "./NovelStore",
    cacheDir: "",
    runtimeDir: ".runtime",
  },
  auth: {
    envFile: ".env",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function parseSyncSection(raw: unknown): { value: SyncSettings; present: boolean } {
  if (!isRecord(raw)) {
    return { value: { ...DEFAULT_SYNC_SETTINGS }, present: false };
  }
  const autoSyncEnabled = asBoolean(raw.auto_sync_enabled) ??
    asBoolean(raw.autoSyncEnabled) ??
    DEFAULT_SYNC_SETTINGS.autoSyncEnabled;
  const intervalRaw = asFiniteNumber(raw.auto_sync_interval_hours) ??
    asFiniteNumber(raw.autoSyncIntervalHours);
  const autoSyncIntervalHours = intervalRaw !== undefined
    ? clamp(Math.round(intervalRaw), 1, 720)
    : DEFAULT_SYNC_SETTINGS.autoSyncIntervalHours;
  const concRaw = asFiniteNumber(raw.json_concurrency) ??
    asFiniteNumber(raw.jsonConcurrency);
  const jsonConcurrency = concRaw !== undefined
    ? clamp(Math.round(concRaw), 1, 4)
    : DEFAULT_SYNC_SETTINGS.jsonConcurrency;
  const rpsRaw = asFiniteNumber(raw.json_rps) ?? asFiniteNumber(raw.jsonRps);
  const jsonRps = rpsRaw !== undefined
    ? Math.round(clamp(rpsRaw, 0.5, 4) * 10) / 10
    : DEFAULT_SYNC_SETTINGS.jsonRps;
  const cooldownRaw = asFiniteNumber(raw.wenku_cooldown_ms) ??
    asFiniteNumber(raw.wenkuCooldownMs);
  const wenkuCooldownMs = cooldownRaw !== undefined
    ? clamp(Math.round(cooldownRaw), 500, 10_000)
    : DEFAULT_SYNC_SETTINGS.wenkuCooldownMs;

  return {
    present: true,
    value: {
      autoSyncEnabled,
      autoSyncIntervalHours,
      jsonConcurrency,
      jsonRps,
      wenkuCooldownMs,
    },
  };
}

function parseUiSection(raw: unknown): { value: UiSettings; present: boolean } {
  if (!isRecord(raw)) {
    return { value: { ...DEFAULT_UI_SETTINGS }, present: false };
  }
  const viewRaw = asString(raw.library_view) ?? asString(raw.libraryView);
  const libraryView: UiSettings["libraryView"] =
    viewRaw === "list" || viewRaw === "grid"
      ? viewRaw
      : DEFAULT_UI_SETTINGS.libraryView;
  const sortRaw = asString(raw.default_sort) ?? asString(raw.defaultSort);
  const defaultSort: UiSettings["defaultSort"] =
    sortRaw === "last_read" ||
      sortRaw === "updated" ||
      sortRaw === "added" ||
      sortRaw === "title"
      ? sortRaw
      : DEFAULT_UI_SETTINGS.defaultSort;

  return {
    present: true,
    value: { libraryView, defaultSort },
  };
}

function parseReaderSection(
  raw: unknown,
): { prefs: ReaderPreferences; updatedAt: number; present: boolean } {
  if (!isRecord(raw)) {
    return {
      prefs: sanitizeReaderPreferences(DEFAULT_READER_PREFS),
      updatedAt: 0,
      present: false,
    };
  }

  const transRaw = isRecord(raw.translation) ? raw.translation : undefined;
  const enabledRaw = transRaw && isRecord(transRaw.enabled)
    ? transRaw.enabled
    : undefined;

  const translationPatch: Partial<TranslationDisplayPrefs> | undefined =
    transRaw
      ? {
        layerOrder: (Array.isArray(transRaw.layer_order)
          ? transRaw.layer_order
          : Array.isArray(transRaw.layerOrder)
          ? transRaw.layerOrder
          : undefined) as [LangKey, LangKey, LangKey] | undefined,
        enabled: enabledRaw
          ? {
            sakura: asBoolean(enabledRaw.sakura) ??
              DEFAULT_READER_PREFS.translation.enabled.sakura,
            gpt: asBoolean(enabledRaw.gpt) ??
              DEFAULT_READER_PREFS.translation.enabled.gpt,
            jp: asBoolean(enabledRaw.jp) ??
              DEFAULT_READER_PREFS.translation.enabled.jp,
          }
          : undefined,
        primaryZhOnly: asBoolean(transRaw.primary_zh_only) ??
          asBoolean(transRaw.primaryZhOnly),
        secondaryOpacity: asFiniteNumber(transRaw.secondary_opacity) ??
          asFiniteNumber(transRaw.secondaryOpacity),
        secondaryScale: (asFiniteNumber(transRaw.secondary_scale) ??
          asFiniteNumber(transRaw.secondaryScale)) as 0.9 | 1.0 | undefined,
        showSourceBadge: asBoolean(transRaw.show_source_badge) ??
          asBoolean(transRaw.showSourceBadge),
        showFurigana: asBoolean(transRaw.show_furigana) ??
          asBoolean(transRaw.showFurigana),
      }
      : undefined;

  const prefsInput: Record<string, unknown> = {
    theme: raw.theme,
    followThemeSitewide: raw.follow_theme_sitewide ?? raw.followThemeSitewide,
    flow: raw.flow,
    columns: raw.columns,
    primaryFont: raw.primary_font ?? raw.primaryFont,
    jpFont: raw.jp_font ?? raw.jpFont,
    fontSize: raw.font_size ?? raw.fontSize,
    lineHeight: raw.line_height ?? raw.lineHeight,
    paragraphSpacing: raw.paragraph_spacing ?? raw.paragraphSpacing,
    pairSpacing: raw.pair_spacing ?? raw.pairSpacing,
    textIndent: raw.text_indent ?? raw.textIndent,
    maxWidth: raw.max_width ?? raw.maxWidth,
    showAmbientFooter: raw.show_ambient_footer ?? raw.showAmbientFooter,
    translation: translationPatch,
  };

  const updatedAtRaw = asFiniteNumber(raw.updated_at) ??
    asFiniteNumber(raw.updatedAt);
  const updatedAt = updatedAtRaw !== undefined && updatedAtRaw >= 0
    ? Math.trunc(updatedAtRaw)
    : 0;

  return {
    present: true,
    prefs: sanitizeReaderPreferences(
      prefsInput as Partial<ReaderPreferences>,
    ),
    updatedAt,
  };
}

export function parseConfigToml(text: string): ParsedConfigToml {
  const parsed = parseToml(text);
  const root: Record<string, unknown> = isRecord(parsed) ? parsed : {};

  const serverRaw = isRecord(root.server) ? root.server : {};
  const storageRaw = isRecord(root.storage) ? root.storage : {};
  const authRaw = isRecord(root.auth) ? root.auth : {};

  const server: ParsedConfigToml["server"] = {};
  const host = asNonEmptyString(serverRaw.host);
  if (host !== undefined) server.host = host;
  const port = asFiniteNumber(serverRaw.port);
  if (port !== undefined && port > 0 && port <= 65535) {
    server.port = Math.trunc(port);
  }
  const webDistDir = asNonEmptyString(serverRaw.web_dist_dir) ??
    asNonEmptyString(serverRaw.webDistDir);
  if (webDistDir !== undefined) server.webDistDir = webDistDir;

  const storage: ParsedConfigToml["storage"] = {};
  const dataRoot = asNonEmptyString(storageRaw.data_root) ??
    asNonEmptyString(storageRaw.dataRoot);
  if (dataRoot !== undefined) storage.dataRoot = dataRoot;
  const cacheDir = asString(storageRaw.cache_dir) ??
    asString(storageRaw.cacheDir);
  if (cacheDir !== undefined) storage.cacheDir = cacheDir;
  const runtimeDir = asNonEmptyString(storageRaw.runtime_dir) ??
    asNonEmptyString(storageRaw.runtimeDir);
  if (runtimeDir !== undefined) storage.runtimeDir = runtimeDir;

  const auth: ParsedConfigToml["auth"] = {};
  const envFile = asNonEmptyString(authRaw.env_file) ??
    asNonEmptyString(authRaw.envFile);
  if (envFile !== undefined) auth.envFile = envFile;

  const syncParsed = parseSyncSection(root.sync);
  const uiParsed = parseUiSection(root.ui);
  const readerParsed = parseReaderSection(root.reader);

  const hasAppSettings = syncParsed.present || uiParsed.present ||
    readerParsed.present;

  return {
    server,
    storage,
    auth,
    hasAppSettings,
    appSettings: {
      schemaVersion: 1,
      readerPrefsUpdatedAt: readerParsed.updatedAt,
      readerPrefs: readerParsed.prefs,
      sync: syncParsed.value,
      ui: uiParsed.value,
    },
  };
}

export function readConfigTomlSync(configFilePath: string): ParsedConfigToml | null {
  try {
    const text = Deno.readTextFileSync(configFilePath);
    return parseConfigToml(text);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

export async function readConfigToml(
  configFilePath: string,
): Promise<ParsedConfigToml | null> {
  try {
    const text = await Deno.readTextFile(configFilePath);
    return parseConfigToml(text);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return null;
    throw err;
  }
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : "0";
}

function tomlBool(value: boolean): string {
  return value ? "true" : "false";
}

function tomlStringArray(values: readonly string[]): string {
  return `[${values.map((v) => tomlString(v)).join(", ")}]`;
}

export function formatConfigToml(
  sections: RawServerTomlSections,
  appSettings: AppSettingsDiskState,
): string {
  const r = sanitizeReaderPreferences(appSettings.readerPrefs);
  const t = r.translation;
  const s = appSettings.sync;
  const u = appSettings.ui;

  return `# novel-local application configuration & settings
# Relative paths are resolved relative to the directory containing this file.
# Environment variables (NOVEL_HOST, NOVEL_PORT, NOVEL_DATA_ROOT, etc.) override values below.

[server]
host = ${tomlString(sections.server.host)}
port = ${tomlNumber(sections.server.port)}
web_dist_dir = ${tomlString(sections.server.webDistDir)}

[storage]
data_root = ${tomlString(sections.storage.dataRoot)}
# Leave empty to default to "<data_root>/.cache"
cache_dir = ${tomlString(sections.storage.cacheDir)}
runtime_dir = ${tomlString(sections.storage.runtimeDir)}

[auth]
env_file = ${tomlString(sections.auth.envFile)}

[sync]
auto_sync_enabled = ${tomlBool(s.autoSyncEnabled)}
auto_sync_interval_hours = ${tomlNumber(s.autoSyncIntervalHours)}
json_concurrency = ${tomlNumber(s.jsonConcurrency)}
json_rps = ${tomlNumber(s.jsonRps)}
wenku_cooldown_ms = ${tomlNumber(s.wenkuCooldownMs)}

[ui]
library_view = ${tomlString(u.libraryView)}
default_sort = ${tomlString(u.defaultSort)}

[reader]
theme = ${tomlString(r.theme)}
follow_theme_sitewide = ${tomlBool(r.followThemeSitewide)}
flow = ${tomlString(r.flow)}
columns = ${tomlString(r.columns)}
primary_font = ${tomlString(r.primaryFont)}
jp_font = ${tomlString(r.jpFont)}
font_size = ${tomlNumber(r.fontSize)}
line_height = ${tomlNumber(r.lineHeight)}
paragraph_spacing = ${tomlNumber(r.paragraphSpacing)}
pair_spacing = ${tomlNumber(r.pairSpacing)}
text_indent = ${tomlNumber(r.textIndent)}
max_width = ${tomlNumber(r.maxWidth)}
show_ambient_footer = ${tomlBool(r.showAmbientFooter)}
updated_at = ${tomlNumber(appSettings.readerPrefsUpdatedAt)}

[reader.translation]
layer_order = ${tomlStringArray(t.layerOrder)}
primary_zh_only = ${tomlBool(t.primaryZhOnly)}
secondary_opacity = ${tomlNumber(t.secondaryOpacity)}
secondary_scale = ${tomlNumber(t.secondaryScale)}
show_source_badge = ${tomlBool(t.showSourceBadge)}
show_furigana = ${tomlBool(t.showFurigana)}

[reader.translation.enabled]
sakura = ${tomlBool(t.enabled.sakura)}
gpt = ${tomlBool(t.enabled.gpt)}
jp = ${tomlBool(t.enabled.jp)}
`;
}

/**
 * Atomically writes UTF-8 text using a temp file in the SAME directory as
 * `targetPath`, avoiding cross-device EXDEV rename failures when `config.toml`
 * and `dataRoot` live on different filesystems.
 */
export async function atomicWriteTextSameDir(
  targetPath: string,
  text: string,
): Promise<void> {
  const parent = dirname(targetPath);
  await Deno.mkdir(parent, { recursive: true });
  const tmpPath = join(parent, `.novel-config-${crypto.randomUUID()}.tmp`);
  const bytes = new TextEncoder().encode(text);
  let file: Deno.FsFile | null = null;
  try {
    file = await Deno.open(tmpPath, {
      write: true,
      create: true,
      truncate: true,
    });
    let written = 0;
    while (written < bytes.byteLength) {
      const n = await file.write(bytes.subarray(written));
      if (n === 0) throw new Error("Short write while writing config TOML");
      written += n;
    }
    await file.syncData();
    file.close();
    file = null;
    await Deno.rename(tmpPath, targetPath);
  } catch (err) {
    if (file) {
      try {
        file.close();
      } catch {
        // ignore
      }
    }
    try {
      await Deno.remove(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function writeConfigTomlExclusive(
  targetPath: string,
  sections: RawServerTomlSections,
  appSettings: AppSettingsDiskState = createDefaultAppSettings(),
): Promise<boolean> {
  const parent = dirname(targetPath);
  await Deno.mkdir(parent, { recursive: true });
  const bytes = new TextEncoder().encode(formatConfigToml(sections, appSettings));
  let file: Deno.FsFile | null = null;
  try {
    file = await Deno.open(targetPath, {
      write: true,
      createNew: true,
    });
    let written = 0;
    while (written < bytes.byteLength) {
      const n = await file.write(bytes.subarray(written));
      if (n === 0) throw new Error("Short write while creating config TOML");
      written += n;
    }
    await file.syncData();
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.AlreadyExists) return false;
    throw err;
  } finally {
    if (file) {
      try {
        file.close();
      } catch {
        // ignore
      }
    }
  }
}

export function mergeServerTomlSections(
  fallback: RawServerTomlSections,
  parsed: ParsedConfigToml | null,
): RawServerTomlSections {
  return {
    server: {
      host: parsed?.server.host ?? fallback.server.host,
      port: parsed?.server.port ?? fallback.server.port,
      webDistDir: parsed?.server.webDistDir ?? fallback.server.webDistDir,
    },
    storage: {
      dataRoot: parsed?.storage.dataRoot ?? fallback.storage.dataRoot,
      cacheDir: parsed?.storage.cacheDir !== undefined
        ? parsed.storage.cacheDir
        : fallback.storage.cacheDir,
      runtimeDir: parsed?.storage.runtimeDir ?? fallback.storage.runtimeDir,
    },
    auth: {
      envFile: parsed?.auth.envFile ?? fallback.auth.envFile,
    },
  };
}
