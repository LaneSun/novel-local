// Tests for TOML application configuration, precedence, round-trip persistence,
// and legacy state/settings.json fallback.

import assert from "node:assert/strict";
import { join } from "@std/path";
import { createDefaultAppSettings } from "@shared/prefs.ts";
import {
  DEFAULT_SERVER_TOML_SECTIONS,
  formatConfigToml,
  parseConfigToml,
} from "../server/config_toml.ts";
import { loadServerConfig, parseConfigArg } from "../server/config.ts";
import { NovelStore } from "../server/storage/store.ts";
import { settingsPath } from "../server/storage/paths.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "novel-toml-test-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

Deno.test("config_toml: format + parse round-trips every section losslessly", () => {
  const settings = createDefaultAppSettings();
  settings.readerPrefsUpdatedAt = 1735000000123;
  settings.sync = {
    autoSyncEnabled: false,
    autoSyncIntervalHours: 12,
    jsonConcurrency: 3,
    jsonRps: 1.5,
    wenkuCooldownMs: 2500,
    disabledRemoteWebFolders: ["fw-a", "fw-b"],
    disabledRemoteWenkuFolders: ["fk-a"],
  };
  settings.ui = {
    libraryView: "grid",
    defaultSort: "updated",
  };
  settings.readerPrefs.theme = "slate-dark";
  settings.readerPrefs.flow = "scrolled";
  settings.readerPrefs.columns = "auto-dual";
  settings.readerPrefs.fontSize = 21;
  settings.readerPrefs.maxWidth = 840;
  settings.readerPrefs.translation.layerOrder = ["gpt", "sakura", "jp"];
  settings.readerPrefs.translation.enabled = { sakura: true, gpt: true, jp: true };
  settings.readerPrefs.translation.primaryZhOnly = false;
  settings.readerPrefs.translation.showSourceBadge = true;
  settings.readerPrefs.translation.showFurigana = false;

  const sections = {
    server: { host: "127.0.0.1", port: 9123, webDistDir: "dist/web" },
    storage: {
      dataRoot: "/var/lib/novel-store",
      cacheDir: "/tmp/novel-cache",
      runtimeDir: ".runtime",
    },
    auth: { envFile: ".env" },
  };

  const tomlText = formatConfigToml(sections, settings);
  const parsed = parseConfigToml(tomlText);

  assert.equal(parsed.hasAppSettings, true);
  assert.deepEqual(parsed.server, sections.server);
  assert.deepEqual(parsed.storage, sections.storage);
  assert.deepEqual(parsed.auth, sections.auth);
  assert.deepEqual(parsed.appSettings, settings);
});

Deno.test("config: loadServerConfig reads TOML, resolves relative paths, and honors overrides", async () => {
  await withTempDir(async (dir) => {
    const appDir = join(dir, "app");
    await Deno.mkdir(appDir, { recursive: true });
    const cfgPath = join(appDir, "config.toml");

    await Deno.writeTextFile(
      cfgPath,
      `[server]
host = "127.0.0.1"
port = 9090
web_dist_dir = "custom/dist"

[storage]
data_root = "./MyBooks"
cache_dir = ""
runtime_dir = "./run"

[auth]
env_file = "./secrets.env"
`,
    );

    const cfg = loadServerConfig({
      appRoot: appDir,
      configFilePath: cfgPath,
    });
    assert.equal(cfg.configFilePath, cfgPath);
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.port, 9090);
    assert.equal(cfg.webDistDir, join(appDir, "custom", "dist"));
    assert.equal(cfg.dataRoot, join(appDir, "MyBooks"));
    assert.equal(cfg.cacheDir, join(appDir, "MyBooks", ".cache"));
    assert.equal(cfg.runtimeDir, join(appDir, "run"));
    assert.equal(cfg.envFilePath, join(appDir, "secrets.env"));

    // Explicit overrides win over TOML values.
    const overridden = loadServerConfig({
      appRoot: appDir,
      configFilePath: cfgPath,
      port: 7777,
      host: "0.0.0.0",
    });
    assert.equal(overridden.port, 7777);
    assert.equal(overridden.host, "0.0.0.0");
  });
});

Deno.test("config: parseConfigArg supports --config, --config=, and -c", () => {
  assert.equal(parseConfigArg(["--config", "/etc/novel/config.toml"]), "/etc/novel/config.toml");
  assert.equal(parseConfigArg(["--config=/opt/novel/config.toml"]), "/opt/novel/config.toml");
  assert.equal(parseConfigArg(["-c", "./my.toml"]), "./my.toml");
  assert.equal(parseConfigArg([]), undefined);
});

Deno.test("store: TOML-backed settings preserve [server]/[storage]/[auth] on Web UI patch & migrate legacy JSON", async () => {
  await withTempDir(async (dir) => {
    const appDir = join(dir, "app");
    const dataRoot = join(dir, "store");
    const cacheDir = join(dataRoot, ".cache");
    const cfgPath = join(appDir, "config.toml");
    await Deno.mkdir(join(dataRoot, "state"), { recursive: true });

    // Seed legacy state/settings.json before first TOML bootstrap.
    const legacy = createDefaultAppSettings();
    legacy.sync.autoSyncIntervalHours = 18;
    legacy.readerPrefs.theme = "cool-slate";
    legacy.readerPrefsUpdatedAt = 500;
    await Deno.writeTextFile(settingsPath(dataRoot), JSON.stringify(legacy));

    const store = new NovelStore({
      dataRoot,
      cacheDir,
      configFilePath: cfgPath,
      tomlSections: {
        ...DEFAULT_SERVER_TOML_SECTIONS,
        server: { host: "127.0.0.1", port: 8899, webDistDir: "dist/web" },
        storage: { dataRoot, cacheDir: "", runtimeDir: ".runtime" },
      },
    });
    await store.ensureInitialized();

    // Legacy JSON settings should have been migrated into appDir/config.toml.
    const initial = await store.readSettings();
    assert.equal(initial.sync.autoSyncIntervalHours, 18);
    assert.equal(initial.readerPrefs.theme, "cool-slate");

    // Patch sync/ui & reader prefs via store API.
    await store.patchAppSettings({
      sync: { autoSyncIntervalHours: 6, jsonRps: 1.5 },
      ui: { libraryView: "grid" },
    });
    await store.patchReaderPrefs(
      { ...initial.readerPrefs, theme: "oled-black", fontSize: 20 },
      1000,
    );

    // Verify TOML file preserved [server] & [storage] alongside updated settings.
    const rawToml = await Deno.readTextFile(cfgPath);
    const reparsed = parseConfigToml(rawToml);
    assert.equal(reparsed.server.host, "127.0.0.1");
    assert.equal(reparsed.server.port, 8899);
    assert.equal(reparsed.storage.dataRoot, dataRoot);
    assert.equal(reparsed.appSettings.sync.autoSyncIntervalHours, 6);
    assert.equal(reparsed.appSettings.sync.jsonRps, 1.5);
    assert.equal(reparsed.appSettings.ui.libraryView, "grid");
    assert.equal(reparsed.appSettings.readerPrefs.theme, "oled-black");
    assert.equal(reparsed.appSettings.readerPrefs.fontSize, 20);
    assert.equal(reparsed.appSettings.readerPrefsUpdatedAt, 1000);
  });
});

Deno.test("config_toml: sync concurrency/rps max values, disabled folders, and clamping", () => {
  const settings = createDefaultAppSettings();
  settings.sync = {
    autoSyncEnabled: true,
    autoSyncIntervalHours: 48,
    jsonConcurrency: 8,
    jsonRps: 16,
    wenkuCooldownMs: 4000,
    disabledRemoteWebFolders: ["remote-web-1", "remote-web-2"],
    disabledRemoteWenkuFolders: ["remote-wenku-1"],
  };
  const tomlText = formatConfigToml(DEFAULT_SERVER_TOML_SECTIONS, settings);
  assert.ok(tomlText.includes("json_concurrency = 8"));
  assert.ok(tomlText.includes("json_rps = 16"));
  assert.ok(
    tomlText.includes('disabled_remote_web_folders = ["remote-web-1", "remote-web-2"]'),
  );
  assert.ok(
    tomlText.includes('disabled_remote_wenku_folders = ["remote-wenku-1"]'),
  );
  const parsed = parseConfigToml(tomlText);
  assert.deepEqual(parsed.appSettings.sync, settings.sync);

  const clamped = parseConfigToml(`[sync]
auto_sync_enabled = true
auto_sync_interval_hours = 9999
json_concurrency = 99
json_rps = 99
wenku_cooldown_ms = 50
disabled_remote_web_folders = [" fw1 ", "fw1", "", "fw2"]
disabled_remote_wenku_folders = [" fk1 ", "fk1"]
`);
  assert.equal(clamped.hasAppSettings, true);
  assert.equal(clamped.appSettings.sync.autoSyncIntervalHours, 720);
  assert.equal(clamped.appSettings.sync.jsonConcurrency, 8);
  assert.equal(clamped.appSettings.sync.jsonRps, 16);
  assert.equal(clamped.appSettings.sync.wenkuCooldownMs, 500);
  assert.deepEqual(
    clamped.appSettings.sync.disabledRemoteWebFolders,
    ["fw1", "fw2"],
  );
  assert.deepEqual(
    clamped.appSettings.sync.disabledRemoteWenkuFolders,
    ["fk1"],
  );

  const lowerClamped = parseConfigToml(`[sync]
auto_sync_interval_hours = 0
json_concurrency = 0
json_rps = 0.1
wenku_cooldown_ms = 99999
disabledRemoteWebFolders = ["camel-web"]
disabledRemoteWenkuFolders = ["camel-wenku"]
`);
  assert.equal(lowerClamped.appSettings.sync.autoSyncIntervalHours, 1);
  assert.equal(lowerClamped.appSettings.sync.jsonConcurrency, 1);
  assert.equal(lowerClamped.appSettings.sync.jsonRps, 0.5);
  assert.equal(lowerClamped.appSettings.sync.wenkuCooldownMs, 10_000);
  assert.deepEqual(
    lowerClamped.appSettings.sync.disabledRemoteWebFolders,
    ["camel-web"],
  );
  assert.deepEqual(
    lowerClamped.appSettings.sync.disabledRemoteWenkuFolders,
    ["camel-wenku"],
  );
});
