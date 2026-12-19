import { join, resolve } from "@std/path";

export interface ServerConfig {
  dataRoot: string;
  cacheDir: string;
  runtimeDir: string;
  host: string;
  port: number;
  webDistDir: string;
  envFilePath: string;
}

export function loadServerConfig(overrides?: Partial<ServerConfig>): ServerConfig {
  const cwd = Deno.cwd();
  const dataRoot = resolve(
    overrides?.dataRoot ??
      Deno.env.get("NOVEL_DATA_ROOT") ??
      "/mnt/DataPool/NovelStore",
  );
  const cacheDir = resolve(
    overrides?.cacheDir ??
      Deno.env.get("NOVEL_CACHE_DIR") ??
      join(dataRoot, ".cache"),
  );
  const runtimeDir = resolve(
    overrides?.runtimeDir ??
      Deno.env.get("NOVEL_RUNTIME_DIR") ??
      join(cwd, ".runtime"),
  );
  const host = overrides?.host ?? Deno.env.get("NOVEL_HOST") ?? "0.0.0.0";
  const portRaw = overrides?.port ?? Number(Deno.env.get("NOVEL_PORT") ?? "8787");
  const port = Number.isFinite(portRaw) && portRaw > 0 ? Math.trunc(portRaw) : 8787;
  const webDistDir = resolve(overrides?.webDistDir ?? join(cwd, "dist", "web"));
  const envFilePath = resolve(overrides?.envFilePath ?? join(cwd, ".env"));

  return {
    dataRoot,
    cacheDir,
    runtimeDir,
    host,
    port,
    webDistDir,
    envFilePath,
  };
}
