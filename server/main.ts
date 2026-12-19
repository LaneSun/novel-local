// novel-local HTTP server entry point.

import { loadServerConfig, type ServerConfig } from "./config.ts";
import { NovelStore } from "./storage/store.ts";
import { LibraryDb } from "./db/library_db.ts";
import { SearchDb } from "./db/search_db.ts";
import { SyncDb } from "./db/sync_db.ts";
import { LibraryRebuilder } from "./db/rebuilder.ts";
import { NoveliaAuthManager } from "./novelia/auth.ts";
import { NoveliaClient } from "./novelia/client.ts";
import { LocalImportService } from "./import/importer.ts";
import { SseEventHub } from "./sync/event_hub.ts";
import { SyncEngine } from "./sync/engine.ts";
import { SyncScheduler } from "./sync/scheduler.ts";
import { createAppHandler, type AppRouterDeps } from "./http/router.ts";

export interface StartedServer {
  config: ServerConfig;
  deps: AppRouterDeps;
  handler: (req: Request) => Promise<Response>;
  server: Deno.HttpServer<Deno.NetAddr>;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  syncDb: SyncDb;
  scheduler: SyncScheduler;
  syncEngine: SyncEngine;
  shutdown: () => Promise<void>;
}

export async function startServer(
  overrides?: Partial<ServerConfig>,
): Promise<StartedServer> {
  const config = loadServerConfig(overrides);
  const store = new NovelStore({
    dataRoot: config.dataRoot,
    cacheDir: config.cacheDir,
    configFilePath: config.configFilePath,
    tomlSections: config.tomlSections,
  });
  const libraryDb = new LibraryDb(config.cacheDir);
  const searchDb = new SearchDb(config.cacheDir);
  const syncDb = new SyncDb(config.dataRoot);
  const events = new SseEventHub();
  const rebuilder = new LibraryRebuilder({
    store,
    libraryDb,
    searchDb,
    eventHub: events,
  });
  const auth = new NoveliaAuthManager({
    envFilePath: config.envFilePath,
    runtimeDir: config.runtimeDir,
  });
  const client = new NoveliaClient({ auth });
  const importer = new LocalImportService({ store, libraryDb, searchDb });
  const syncEngine = new SyncEngine({
    store,
    libraryDb,
    searchDb,
    auth,
    client,
    events,
    syncDb,
  });
  const scheduler = new SyncScheduler({
    store,
    engine: syncEngine,
    events,
  });

  try {
    await store.ensureInitialized({ sweepAllTmp: true });
    await rebuilder.startupBoot();
    await syncEngine.initHistory();
    const settings = await store.readSettings();
    client.updateRateLimits(settings.sync);
    await scheduler.start();
    syncEngine.resumePersistedQueues();
    void auth.warmup().catch(() => false);
  } catch (err) {
    scheduler.stop();
    try {
      syncDb.close();
    } catch {
      // Ignore close errors during startup failure cleanup.
    }
    try {
      libraryDb.close();
    } catch {
      // Ignore close errors during startup failure cleanup.
    }
    try {
      searchDb.close();
    } catch {
      // Ignore close errors during startup failure cleanup.
    }
    throw err;
  }

  const deps: AppRouterDeps = {
    config,
    store,
    libraryDb,
    searchDb,
    rebuilder,
    auth,
    client,
    importer,
    syncEngine,
    scheduler,
    events,
  };
  const handler = createAppHandler(deps);

  const server = Deno.serve(
    {
      hostname: config.host,
      port: config.port,
      onListen: () => {
        console.log(
          `novel-local listening on http://${config.host}:${config.port} | config=${config.configFilePath} | dataRoot=${config.dataRoot}`,
        );
      },
    },
    handler,
  );

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      scheduler.stop();
    } catch {
      // Ignore scheduler stop failures during shutdown.
    }
    try {
      syncEngine.prepareShutdown();
    } catch {
      // Ignore shutdown preparation failures during shutdown.
    }
    try {
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          syncEngine.waitForIdle(),
          new Promise<void>((resolve) => {
            idleTimer = setTimeout(resolve, 500);
          }),
        ]);
      } finally {
        if (idleTimer !== null) clearTimeout(idleTimer);
      }
    } catch {
      // Ignore sync idle wait failures during shutdown.
    }
    try {
      events.closeAll();
    } catch {
      // Ignore SSE close failures during shutdown.
    }
    try {
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          server.shutdown(),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        if (graceTimer !== null) clearTimeout(graceTimer);
      }
    } catch {
      // Ignore server shutdown failures.
    }
    try {
      syncDb.close();
    } catch {
      // Ignore DB close failures.
    }
    try {
      libraryDb.close();
    } catch {
      // Ignore DB close failures.
    }
    try {
      searchDb.close();
    } catch {
      // Ignore DB close failures.
    }
  };

  return {
    config,
    deps,
    handler,
    server,
    libraryDb,
    searchDb,
    syncDb,
    scheduler,
    syncEngine,
    shutdown,
  };
}

if (import.meta.main) {
  const started = await startServer();
  let exiting = false;

  const handleSignal = async (): Promise<void> => {
    if (exiting) return;
    exiting = true;
    await started.shutdown();
    Deno.exit(0);
  };

  Deno.addSignalListener("SIGINT", () => {
    void handleSignal();
  });
  Deno.addSignalListener("SIGTERM", () => {
    void handleSignal();
  });
}
