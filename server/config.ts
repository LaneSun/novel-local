// Application configuration loader.
// Precedence: explicit overrides > environment variables > config.toml > defaults.
// Default config file lives in the application root directory (<appRoot>/config.toml).

import { dirname, fromFileUrl, isAbsolute, join, resolve } from "@std/path";
import {
  DEFAULT_SERVER_TOML_SECTIONS,
  mergeServerTomlSections,
  readConfigTomlSync,
  type RawServerTomlSections,
} from "./config_toml.ts";

export interface ServerConfig {
  appRoot: string;
  configFilePath: string;
  dataRoot: string;
  cacheDir: string;
  runtimeDir: string;
  host: string;
  port: number;
  webDistDir: string;
  envFilePath: string;
  tomlSections: RawServerTomlSections;
}

export function getAppRootDir(): string {
  try {
    return resolve(fromFileUrl(new URL("..", import.meta.url)));
  } catch {
    return resolve(Deno.cwd());
  }
}

export function parseConfigArg(args: readonly string[] = Deno.args): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--config" || arg === "-c") {
      const next = args[i + 1];
      if (next && next.trim().length > 0) return next.trim();
    } else if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function resolveFromBase(baseDir: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(baseDir, value);
}

function envNonEmpty(key: string): string | undefined {
  try {
    const raw = Deno.env.get(key);
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function loadServerConfig(
  overrides?: Partial<ServerConfig>,
): ServerConfig {
  const appRoot = resolve(overrides?.appRoot ?? getAppRootDir());

  // Determine config.toml path:
  // - Explicit override always wins.
  // - If caller passed overrides.dataRoot without configFilePath (isolated tests),
  //   isolate settings inside that dataRoot instead of touching <appRoot>/config.toml.
  // - Otherwise check CLI --config / NOVEL_CONFIG / default <appRoot>/config.toml.
  let configFilePath: string;
  if (overrides?.configFilePath) {
    configFilePath = resolve(overrides.configFilePath);
  } else if (overrides?.dataRoot) {
    configFilePath = resolve(overrides.dataRoot, "state", "settings.toml");
  } else {
    const cliConfig = parseConfigArg();
    const envConfig = envNonEmpty("NOVEL_CONFIG");
    const rawPath = cliConfig ?? envConfig;
    configFilePath = rawPath
      ? resolveFromBase(Deno.cwd(), rawPath)
      : join(appRoot, "config.toml");
  }

  const parsed = readConfigTomlSync(configFilePath);
  const configBaseDir = dirname(configFilePath);

  const rawDataRoot = overrides?.dataRoot ??
    envNonEmpty("NOVEL_DATA_ROOT") ??
    parsed?.storage.dataRoot ??
    DEFAULT_SERVER_TOML_SECTIONS.storage.dataRoot;
  const dataRoot = resolveFromBase(
    overrides?.dataRoot || envNonEmpty("NOVEL_DATA_ROOT")
      ? Deno.cwd()
      : configBaseDir,
    rawDataRoot,
  );

  const rawCacheDir = overrides?.cacheDir ??
    envNonEmpty("NOVEL_CACHE_DIR") ??
    (parsed?.storage.cacheDir && parsed.storage.cacheDir.length > 0
      ? parsed.storage.cacheDir
      : undefined);
  const cacheDir = rawCacheDir
    ? resolveFromBase(
      overrides?.cacheDir || envNonEmpty("NOVEL_CACHE_DIR")
        ? Deno.cwd()
        : configBaseDir,
      rawCacheDir,
    )
    : join(dataRoot, ".cache");

  const rawRuntimeDir = overrides?.runtimeDir ??
    envNonEmpty("NOVEL_RUNTIME_DIR") ??
    parsed?.storage.runtimeDir ??
    DEFAULT_SERVER_TOML_SECTIONS.storage.runtimeDir;
  const runtimeDir = resolveFromBase(
    overrides?.runtimeDir || envNonEmpty("NOVEL_RUNTIME_DIR")
      ? Deno.cwd()
      : configBaseDir,
    rawRuntimeDir,
  );

  const host = overrides?.host ??
    envNonEmpty("NOVEL_HOST") ??
    parsed?.server.host ??
    DEFAULT_SERVER_TOML_SECTIONS.server.host;

  const envPortStr = envNonEmpty("NOVEL_PORT");
  const portRaw = overrides?.port ??
    (envPortStr !== undefined ? Number(envPortStr) : undefined) ??
    parsed?.server.port ??
    DEFAULT_SERVER_TOML_SECTIONS.server.port;
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535
    ? Math.trunc(portRaw)
    : DEFAULT_SERVER_TOML_SECTIONS.server.port;

  const rawWebDistDir = overrides?.webDistDir ??
    envNonEmpty("NOVEL_WEB_DIST_DIR") ??
    parsed?.server.webDistDir ??
    DEFAULT_SERVER_TOML_SECTIONS.server.webDistDir;
  const webDistDir = resolveFromBase(
    overrides?.webDistDir || envNonEmpty("NOVEL_WEB_DIST_DIR")
      ? Deno.cwd()
      : configBaseDir,
    rawWebDistDir,
  );

  const rawEnvFile = overrides?.envFilePath ??
    envNonEmpty("NOVEL_ENV_FILE") ??
    parsed?.auth.envFile ??
    DEFAULT_SERVER_TOML_SECTIONS.auth.envFile;
  const envFilePath = resolveFromBase(
    overrides?.envFilePath || envNonEmpty("NOVEL_ENV_FILE")
      ? Deno.cwd()
      : configBaseDir,
    rawEnvFile,
  );

  const fallbackSections: RawServerTomlSections = {
    server: {
      host,
      port,
      webDistDir: rawWebDistDir,
    },
    storage: {
      dataRoot: rawDataRoot,
      cacheDir: rawCacheDir ?? "",
      runtimeDir: rawRuntimeDir,
    },
    auth: {
      envFile: rawEnvFile,
    },
  };
  const tomlSections = mergeServerTomlSections(fallbackSections, parsed);

  return {
    appRoot,
    configFilePath,
    dataRoot,
    cacheDir,
    runtimeDir,
    host,
    port,
    webDistDir,
    envFilePath,
    tomlSections,
  };
}
