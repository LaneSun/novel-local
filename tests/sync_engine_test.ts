// Wave 2B Sync Engine + 24-Hour Scheduler tests.
// Uses injected mock NoveliaClient/Auth and temp dirs only; zero network calls.

import assert from "node:assert/strict";
import { join } from "@std/path";
import { zipSync } from "fflate";
import type { ServerSseEvent } from "@shared/sse.ts";
import type { SyncSettings } from "@shared/prefs.ts";
import type { ReadingProgress, SyncRunRecord } from "@shared/models.ts";
import type { SyncStateSnapshotDto, SyncTriggerRequest } from "@shared/api.ts";
import type { NoveliaAuthManager } from "../server/novelia/auth.ts";
import {
  NoveliaApiError,
  type RemoteFavoredList,
  type RemoteWebChapterDto,
  type RemoteWebNovelDto,
  type RemoteWebNovelOutline,
  type RemoteWebTranslateTaskDto,
  type RemoteWenkuNovelDto,
  type RemoteWenkuNovelOutline,
  type RemoteWenkuTranslateTaskDto,
} from "../server/novelia/client.ts";
import {
  SyncEngine,
  SyncEngineError,
  type SyncEngineOptions,
} from "../server/sync/engine.ts";
import { SyncScheduler } from "../server/sync/scheduler.ts";
import { SseEventHub } from "../server/sync/event_hub.ts";
import { NovelStore } from "../server/storage/store.ts";
import { LibraryDb } from "../server/db/library_db.ts";
import { SearchDb } from "../server/db/search_db.ts";
import { SyncDb } from "../server/db/sync_db.ts";
import { readJsonlWithOffsets } from "../server/storage/jsonl.ts";
import {
  progressPath,
  syncStatusPath,
  webPackPath,
  wenkuBookDir,
  wenkuVolumeAssetsDir,
  wenkuVolumeCoverPath,
  wenkuVolumeFilePath,
} from "../server/storage/paths.ts";

// ---------------------------------------------------------------------------
// Helpers / mock Novelia client
// ---------------------------------------------------------------------------

type MaybeError<T> = T | Error;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function unwrapMock<T>(value: T | Error | undefined, label: string): T {
  if (value instanceof Error) throw value;
  if (value === undefined) {
    throw new NoveliaApiError(`Missing mock ${label}`, 404, "NOT_FOUND");
  }
  return value;
}

class MockNoveliaClient {
  calls: Array<{ method: string; args: unknown[] }> = [];
  favorsError: Error | null = null;
  favored: RemoteFavoredList = { favoredWeb: [], favoredWenku: [] };
  favoredWebByFolder = new Map<string, MaybeError<RemoteWebNovelOutline[]>>();
  favoredWenkuByFolder = new Map<string, MaybeError<RemoteWenkuNovelOutline[]>>();
  webNovels = new Map<string, MaybeError<RemoteWebNovelDto>>();
  webChapters = new Map<string, MaybeError<RemoteWebChapterDto>>();
  webGptOutlines = new Map<string, MaybeError<RemoteWebTranslateTaskDto | null>>();
  webSakuraOutlines = new Map<string, MaybeError<RemoteWebTranslateTaskDto | null>>();
  wenkuNovels = new Map<string, MaybeError<RemoteWenkuNovelDto>>();
  wenkuGptOutlines = new Map<
    string,
    MaybeError<RemoteWenkuTranslateTaskDto | null>
  >();
  wenkuSakuraOutlines = new Map<
    string,
    MaybeError<RemoteWenkuTranslateTaskDto | null>
  >();
  wenkuStreams = new Map<string, MaybeError<Uint8Array>>();
  covers = new Map<string, MaybeError<{ bytes: Uint8Array; contentType: string }>>();
  getWebNovelHook:
    | ((
      providerId: string,
      novelId: string,
      signal?: AbortSignal,
    ) => Promise<RemoteWebNovelDto>)
    | null = null;
  getWebChapterHook:
    | ((
      providerId: string,
      novelId: string,
      chapterId: string,
      signal?: AbortSignal,
    ) => Promise<RemoteWebChapterDto>)
    | null = null;
  getWenkuNovelHook:
    | ((
      novelId: string,
      signal?: AbortSignal,
    ) => Promise<RemoteWenkuNovelDto>)
    | null = null;

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  countCalls(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  callsOf(method: string): Array<{ method: string; args: unknown[] }> {
    return this.calls.filter((call) => call.method === method);
  }

  resetCalls(): void {
    this.calls = [];
  }

  async listFavored(_signal?: AbortSignal): Promise<RemoteFavoredList> {
    this.record("listFavored", []);
    if (this.favorsError) throw this.favorsError;
    return this.favored;
  }

  async listAllFavoredWeb(
    favoredId: string,
    _signal?: AbortSignal,
  ): Promise<RemoteWebNovelOutline[]> {
    this.record("listAllFavoredWeb", [favoredId]);
    return unwrapMock(
      this.favoredWebByFolder.get(favoredId),
      `favoredWeb:${favoredId}`,
    );
  }

  async listAllFavoredWenku(
    favoredId: string,
    _signal?: AbortSignal,
  ): Promise<RemoteWenkuNovelOutline[]> {
    this.record("listAllFavoredWenku", [favoredId]);
    return unwrapMock(
      this.favoredWenkuByFolder.get(favoredId),
      `favoredWenku:${favoredId}`,
    );
  }

  async getWebNovel(
    providerId: string,
    novelId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWebNovelDto> {
    this.record("getWebNovel", [providerId, novelId]);
    if (this.getWebNovelHook) {
      return await this.getWebNovelHook(providerId, novelId, signal);
    }
    return unwrapMock(
      this.webNovels.get(`${providerId}:${novelId}`),
      `webNovel:${providerId}:${novelId}`,
    );
  }

  async getWebChapter(
    providerId: string,
    novelId: string,
    chapterId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWebChapterDto> {
    this.record("getWebChapter", [providerId, novelId, chapterId]);
    if (this.getWebChapterHook) {
      return await this.getWebChapterHook(providerId, novelId, chapterId, signal);
    }
    return unwrapMock(
      this.webChapters.get(`${providerId}:${novelId}:${chapterId}`),
      `webChapter:${providerId}:${novelId}:${chapterId}`,
    );
  }

  async getWebTranslateOutline(
    providerId: string,
    novelId: string,
    translator: "gpt" | "sakura",
    _signal?: AbortSignal,
  ): Promise<RemoteWebTranslateTaskDto | null> {
    this.record("getWebTranslateOutline", [providerId, novelId, translator]);
    const map = translator === "gpt"
      ? this.webGptOutlines
      : this.webSakuraOutlines;
    const key = `${providerId}:${novelId}:${translator}`;
    if (!map.has(key)) return null;
    return unwrapMock(map.get(key), `webOutline:${key}`);
  }

  async getWenkuNovel(
    novelId: string,
    signal?: AbortSignal,
  ): Promise<RemoteWenkuNovelDto> {
    this.record("getWenkuNovel", [novelId]);
    if (this.getWenkuNovelHook) {
      return await this.getWenkuNovelHook(novelId, signal);
    }
    return unwrapMock(this.wenkuNovels.get(novelId), `wenkuNovel:${novelId}`);
  }

  async getWenkuTranslateOutline(
    novelId: string,
    volumeId: string,
    translator: "gpt" | "sakura",
    _signal?: AbortSignal,
  ): Promise<RemoteWenkuTranslateTaskDto | null> {
    this.record("getWenkuTranslateOutline", [novelId, volumeId, translator]);
    const map = translator === "gpt"
      ? this.wenkuGptOutlines
      : this.wenkuSakuraOutlines;
    const key = `${novelId}:${volumeId}:${translator}`;
    if (!map.has(key)) return null;
    return unwrapMock(map.get(key), `wenkuOutline:${key}`);
  }

  async downloadWenkuVolumeStream(
    novelId: string,
    volumeId: string,
    translator: "gpt" | "sakura",
    _signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.record("downloadWenkuVolumeStream", [novelId, volumeId, translator]);
    const key = `${novelId}:${volumeId}:${translator}`;
    return unwrapMock(this.wenkuStreams.get(key), `wenkuStream:${key}`);
  }

  async downloadCover(
    url: string,
    _signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; contentType: string }> {
    this.record("downloadCover", [url]);
    return unwrapMock(this.covers.get(url), `cover:${url}`);
  }
}

function makeAuth(): Pick<NoveliaAuthManager, "getAccessToken" | "getStatus"> {
  return {
    getAccessToken: async () => ({ token: "mock-token", generation: 1 }),
    getStatus: async () => ({
      configured: true,
      envKeysDetected: [],
      state: "authenticated",
      account: {
        usernameMasked: "mo***r",
        role: "user",
        nsfwEligible: false,
      },
      tokenExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    }),
  };
}

interface TestEnv {
  root: string;
  dataRoot: string;
  cacheDir: string;
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  syncDb: SyncDb;
  events: SseEventHub;
  sseEvents: ServerSseEvent[];
  cleanup: () => Promise<void>;
}

async function setupEnv(): Promise<TestEnv> {
  const root = await Deno.makeTempDir();
  const dataRoot = join(root, "data");
  const cacheDir = join(root, "cache");
  const store = new NovelStore({ dataRoot, cacheDir });
  await store.ensureInitialized();
  const libraryDb = new LibraryDb(cacheDir);
  const searchDb = new SearchDb(cacheDir);
  const syncDb = new SyncDb(dataRoot);
  const events = new SseEventHub();
  const sseEvents: ServerSseEvent[] = [];
  events.subscribe((event) => {
    sseEvents.push(event);
  });
  return {
    root,
    dataRoot,
    cacheDir,
    store,
    libraryDb,
    searchDb,
    syncDb,
    events,
    sseEvents,
    cleanup: async () => {
      try {
        syncDb.close();
      } catch {
        // Ignore close errors in cleanup.
      }
      libraryDb.close();
      searchDb.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

function makeEngine(
  env: TestEnv,
  client: MockNoveliaClient,
  options?: Partial<SyncEngineOptions>,
): SyncEngine {
  return new SyncEngine({
    store: env.store,
    libraryDb: env.libraryDb,
    searchDb: env.searchDb,
    auth: makeAuth(),
    client: client as unknown as SyncEngineOptions["client"],
    events: env.events,
    syncDb: env.syncDb,
    retryBackoffBaseMs: 5,
    ...options,
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeWebOutline(
  providerId = "syosetu",
  novelId = "n1",
  overrides: Partial<RemoteWebNovelOutline> = {},
): RemoteWebNovelOutline {
  return {
    providerId,
    novelId,
    titleJp: "Web Title",
    titleZh: "网页标题",
    type: "连载中",
    attentions: [],
    keywords: ["kw"],
    total: 2,
    jp: 2,
    youdao: 0,
    gpt: 2,
    sakura: 1,
    updateAt: 1000,
    ...overrides,
  };
}

function makeWebRemote(
  overrides: Partial<RemoteWebNovelDto> = {},
): RemoteWebNovelDto {
  return {
    titleJp: "Web Title",
    titleZh: "网页标题",
    authors: [{ name: "Author" }],
    type: "连载中",
    attentions: [],
    keywords: ["kw"],
    introductionJp: "Intro",
    introductionZh: "简介",
    glossary: { "用語": "术语" },
    toc: [
      { titleJp: "第一章", titleZh: "第一章", chapterId: "c1", createAt: 1 },
      { titleJp: "第二章", titleZh: "第二章", chapterId: "c2", createAt: 2 },
    ],
    visited: 1,
    syncAt: 1000,
    jp: 2,
    youdao: 0,
    gpt: 2,
    sakura: 1,
    ...overrides,
  };
}

function makeWebTranslateOutline(
  entries: Array<[string, string]>,
): RemoteWebTranslateTaskDto {
  return {
    toc: entries.map(([chapterId, glossaryUuid]) => ({
      chapterId,
      titleJp: chapterId,
      glossaryUuid,
    })),
  };
}

function configureSimpleWebBook(
  client: MockNoveliaClient,
  options: {
    providerId?: string;
    novelId?: string;
    folderId?: string;
    folderTitle?: string;
    remote?: RemoteWebNovelDto;
    outline?: RemoteWebNovelOutline;
    chapters?: Record<string, RemoteWebChapterDto>;
    gptOutline?: RemoteWebTranslateTaskDto | null;
    sakuraOutline?: RemoteWebTranslateTaskDto | null;
    includeFavorite?: boolean;
  } = {},
): void {
  const providerId = options.providerId ?? "syosetu";
  const novelId = options.novelId ?? "n1";
  const folderId = options.folderId ?? "fav-web";
  const folderTitle = options.folderTitle ?? "收藏夹";
  const remote = options.remote ?? makeWebRemote();
  const outline = options.outline ??
    makeWebOutline(providerId, novelId, {
      total: remote.toc.filter((t) => !!t.chapterId).length,
      jp: remote.jp,
      gpt: remote.gpt,
      sakura: remote.sakura,
      updateAt: remote.syncAt,
    });
  const includeFavorite = options.includeFavorite !== false;
  if (includeFavorite) {
    if (!client.favored.favoredWeb.some((folder) => folder.id === folderId)) {
      client.favored = {
        ...client.favored,
        favoredWeb: [
          ...client.favored.favoredWeb,
          { id: folderId, title: folderTitle },
        ],
      };
    }
    client.favoredWebByFolder.set(folderId, [outline]);
  }
  client.webNovels.set(`${providerId}:${novelId}`, remote);
  const chapters = options.chapters ?? {
    c1: {
      titleJp: "一",
      titleZh: "第一章",
      paragraphs: ["JP1"],
      gptParagraphs: ["GPT1"],
      sakuraParagraphs: ["SAK1"],
    },
    c2: {
      titleJp: "二",
      titleZh: "第二章",
      paragraphs: ["JP2"],
      gptParagraphs: ["GPT2"],
    },
  };
  for (const [cid, chapter] of Object.entries(chapters)) {
    client.webChapters.set(`${providerId}:${novelId}:${cid}`, chapter);
  }
  client.webGptOutlines.set(
    `${providerId}:${novelId}:gpt`,
    options.gptOutline === undefined
      ? makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"]])
      : options.gptOutline,
  );
  client.webSakuraOutlines.set(
    `${providerId}:${novelId}:sakura`,
    options.sakuraOutline === undefined
      ? makeWebTranslateOutline([["c1", "s1"]])
      : options.sakuraOutline,
  );
}

function makeWenkuRemote(
  overrides: Partial<RemoteWenkuNovelDto> = {},
): RemoteWenkuNovelDto {
  return {
    title: "Wenku Title",
    titleZh: "文库标题",
    authors: ["Author"],
    artists: [],
    keywords: [],
    level: "1",
    introduction: "Intro",
    webIds: [],
    volumes: [
      {
        asin: "B001",
        title: "第一卷",
        titleZh: "第一卷",
        cover: "",
      },
    ],
    glossary: {},
    visited: 1,
    volumeZh: ["第一卷"],
    volumeJp: [
      {
        volumeId: "vol1.epub",
        total: 2,
        youdao: 0,
        gpt: 1,
        sakura: 1,
      },
    ],
    ...overrides,
  };
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const epubEncoder = new TextEncoder();

const CONTAINER_XML =
  `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

interface EpubChapterFixture {
  file: string;
  title?: string;
  jp: string[];
  zh?: string[];
  images?: Array<{ src: string; alt?: string }>;
}

function buildWenkuStreamEpub(options: {
  volumeId: string;
  chapters: EpubChapterFixture[];
  cover?: { bytes: Uint8Array; filename?: string; mediaType?: string } | null;
  images?: Record<string, Uint8Array>;
}): Uint8Array {
  const chapters = options.chapters;
  const coverFilename = options.cover?.filename ?? "cover.jpg";
  const coverMediaType = options.cover?.mediaType ?? "image/jpeg";
  const coverItem = options.cover
    ? `<item id="cover-img" href="Images/${coverFilename}" media-type="${coverMediaType}" properties="cover-image"/>`
    : "";
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(options.volumeId)}</dc:identifier>
    <dc:title>${escapeXml(options.volumeId)}</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    ${coverItem}
    ${
    chapters.map((chapter, index) =>
      `<item id="ch${index}" href="Text/${chapter.file}" media-type="application/xhtml+xml"/>`
    ).join("\n    ")
  }
  </manifest>
  <spine toc="ncx">
    ${
    chapters.map((_, index) => `<itemref idref="ch${index}"/>`).join("\n    ")
  }
  </spine>
</package>`;

  const navPoints = chapters.map((chapter, index) => `    <navPoint id="np-${index}" playOrder="${index + 1}">
      <navLabel><text>${escapeXml(chapter.title ?? chapter.file)}</text></navLabel>
      <content src="Text/${chapter.file}"/>
    </navPoint>`).join("\n");
  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${escapeXml(options.volumeId)}"/></head>
  <docTitle><text>${escapeXml(options.volumeId)}</text></docTitle>
  <navMap>
${navPoints}
  </navMap>
</ncx>`;

  const files: Record<string, any> = {
    mimetype: [
      epubEncoder.encode("application/epub+zip"),
      { level: 0 },
    ],
    "META-INF/container.xml": epubEncoder.encode(CONTAINER_XML),
    "OEBPS/content.opf": epubEncoder.encode(opf),
    "OEBPS/toc.ncx": epubEncoder.encode(ncx),
  };
  if (options.cover) {
    files[`OEBPS/Images/${coverFilename}`] = options.cover.bytes;
  }
  for (const [relPath, bytes] of Object.entries(options.images ?? {})) {
    files[`OEBPS/${relPath.replace(/^\/+/, "")}`] = bytes;
  }

  for (const chapter of chapters) {
    const bodyParts: string[] = [];
    if (chapter.zh && chapter.zh.length > 0) {
      for (let i = 0; i < chapter.jp.length; i++) {
        bodyParts.push(
          `<p style="opacity:0.4;">${escapeXml(chapter.jp[i])}</p>`,
        );
        bodyParts.push(`<p>${escapeXml(chapter.zh[i] ?? "")}</p>`);
      }
    } else {
      for (const jp of chapter.jp) {
        bodyParts.push(`<p>${escapeXml(jp)}</p>`);
      }
    }
    for (const image of chapter.images ?? []) {
      bodyParts.push(
        `<p><img src="${escapeXml(image.src)}"${
          image.alt ? ` alt="${escapeXml(image.alt)}"` : ""
        }/></p>`,
      );
    }
    const xhtml = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">
<head><title>${escapeXml(chapter.title ?? chapter.file)}</title><style type="text/css">html, body { writing-mode: vertical-rl; }</style></head>
<body style="writing-mode: vertical-rl;">
${bodyParts.join("\n")}
</body>
</html>`;
    files[`OEBPS/Text/${chapter.file}`] = epubEncoder.encode(xhtml);
  }
  return zipSync(files, { level: 6 }) as Uint8Array;
}

const WENKU_SOURCE_CHAPTERS: EpubChapterFixture[] = [
  { file: "ch1.xhtml", title: "第一章", jp: ["JP1"] },
  { file: "ch2.xhtml", title: "第二章", jp: ["JP2"] },
];

const SAKURA_STREAM_EPUB = buildWenkuStreamEpub({
  volumeId: "vol1.epub",
  chapters: [
    { file: "ch1.xhtml", title: "第一章", jp: ["JP1"], zh: ["Sakura1"] },
    { file: "ch2.xhtml", title: "第二章", jp: ["JP2"] },
  ],
});

const GPT_STREAM_EPUB = buildWenkuStreamEpub({
  volumeId: "vol1.epub",
  chapters: [
    { file: "ch1.xhtml", title: "第一章", jp: ["JP1"], zh: ["GPT1"] },
    { file: "ch2.xhtml", title: "第二章", jp: ["JP2"] },
  ],
});

// ---------------------------------------------------------------------------
// 1 & 2: First-time-only folder + progress hydration; later preservation
// ---------------------------------------------------------------------------

Deno.test("sync engine: first ingestion hydrates favorite folders and lastReadChapterId once", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fav-web",
      folderTitle: "收藏夹",
      remote: makeWebRemote({ lastReadChapterId: "c2" }),
    });
    const engine = makeEngine(env, client);
    await engine.initHistory();

    const result = engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    assert.equal(result.status, "started");
    await engine.waitForIdle();

    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.bookKey, "web:syosetu:n1");
    const folders = await env.store.readFolders();
    const folder = folders.folders.find((item) => item.title === "收藏夹");
    assert.ok(folder, "favorite folder should be created locally");
    assert.deepEqual(meta.localFolders, [folder.id]);
    assert.ok(meta.foldersHydratedAt, "foldersHydratedAt should be set");
    assert.equal(meta.syncComplete, true);
    assert.equal(meta.syncWatermark.total, 2);
    assert.equal(meta.syncWatermark.jp, 2);
    assert.equal(meta.syncWatermark.gpt, 2);
    assert.equal(meta.syncWatermark.sakura, 1);
    assert.equal(meta.syncWatermark.remoteUpdateAt, 1000);
    assert.equal(meta.chapterSeqMap["c1"], 0);
    assert.equal(meta.chapterSeqMap["c2"], 1);
    assert.equal(meta.nextChapterSeq, 2);

    const progress = await env.store.readProgress("web:syosetu:n1");
    assert.ok(progress);
    assert.equal(progress.source, "novelia-hydrated");
    assert.equal(progress.chapterId, "c2");
    assert.equal(progress.noveliaLastReadChapterId, "c2");
    assert.equal(progress.sectionIndex, 1);
    assert.equal(progress.bookKey, "web:syosetu:n1");
    const dbProgress = env.libraryDb.getProgress("web:syosetu:n1");
    assert.ok(dbProgress);
    assert.equal(dbProgress.source, "novelia-hydrated");

    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.activeJob, null);
    assert.equal(snapshot.history[0].status, "completed");
    assert.equal(snapshot.history[0].booksUpdated, 1);
    const persisted = await env.store.readSyncStatus();
    assert.equal(persisted.history[0].status, "completed");
    assert.ok(
      env.sseEvents.some((event) => event.type === "sync.job_completed"),
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: subsequent sync never overwrites user localFolders or local progress", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fav-web",
      folderTitle: "收藏夹",
      remote: makeWebRemote({ lastReadChapterId: "c2" }),
    });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    const hydratedAt = meta.foldersHydratedAt;
    const userFolder = await env.store.createFolder("用户自建");
    const userMeta = { ...meta, localFolders: [userFolder.id] };
    await env.store.writeWebMeta(userMeta);
    env.libraryDb.upsertWebBookMeta(userMeta, "rev-user-edit");

    const localProgress: ReadingProgress = {
      schemaVersion: 1,
      bookKey: "web:syosetu:n1",
      source: "local",
      volumeKey: null,
      volumeMergeRev: null,
      sectionIndex: 0,
      chapterId: "c1",
      pairIndex: 0,
      cfi: null,
      fraction: 0.25,
      displayLabel: "本地进度",
      lastReadAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await env.store.writeProgress(localProgress);
    env.libraryDb.upsertProgress(localProgress);

    // Remote changes folder title and adds a new chapter.
    client.favored = {
      favoredWeb: [{ id: "fav-web-new", title: "新收藏夹" }],
      favoredWenku: [],
    };
    client.favoredWebByFolder.clear();
    const updatedRemote = makeWebRemote({
      toc: [
        { titleJp: "第一章", titleZh: "第一章", chapterId: "c1", createAt: 1 },
        { titleJp: "第二章", titleZh: "第二章", chapterId: "c2", createAt: 2 },
        { titleJp: "第三章", titleZh: "第三章", chapterId: "c3", createAt: 3 },
      ],
      syncAt: 2000,
      jp: 3,
      gpt: 2,
      sakura: 1,
      lastReadChapterId: "c2",
    });
    client.favoredWebByFolder.set("fav-web-new", [
      makeWebOutline("syosetu", "n1", {
        total: 3,
        jp: 3,
        gpt: 2,
        sakura: 1,
        updateAt: 2000,
      }),
    ]);
    client.webNovels.set("syosetu:n1", updatedRemote);
    client.webChapters.set("syosetu:n1:c3", {
      titleJp: "三",
      titleZh: "第三章",
      paragraphs: ["JP3"],
      gptParagraphs: ["GPT3"],
    });
    client.webGptOutlines.set(
      "syosetu:n1:gpt",
      makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"], ["c3", "g3"]]),
    );
    client.resetCalls();
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const metaAfter = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(metaAfter);
    assert.deepEqual(metaAfter.localFolders, [userFolder.id]);
    assert.equal(metaAfter.foldersHydratedAt, hydratedAt);
    assert.equal(metaAfter.chapterSeqMap["c3"], 2);

    const progressAfter = await env.store.readProgress("web:syosetu:n1");
    assert.deepEqual(progressAfter, localProgress);
    const dbProgressAfter = env.libraryDb.getProgress("web:syosetu:n1");
    assert.equal(dbProgressAfter?.source, "local");
    assert.equal(dbProgressAfter?.chapterId, "c1");
    assert.equal(dbProgressAfter?.fraction, 0.25);

    const packEntries = await readJsonlWithOffsets(
      webPackPath(env.dataRoot, "syosetu", "n1", 0),
    );
    assert.ok(packEntries.some((entry) => entry.record.chapterId === "c3"));
    assert.equal(
      client.callsOf("getWebChapter").length,
      1,
      "only the new chapter should be fetched",
    );
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3 & 4: Continuous updates + autoSyncEnabled behavior
// ---------------------------------------------------------------------------

Deno.test("sync engine: full sync updates a local book after removal from remote favorites", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fav-web",
      folderTitle: "收藏夹",
    });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    // Remove book from favorites entirely.
    client.favored = { favoredWeb: [], favoredWenku: [] };
    client.favoredWebByFolder.clear();

    const updatedRemote = makeWebRemote({
      toc: [
        { titleJp: "第一章", titleZh: "第一章", chapterId: "c1", createAt: 1 },
        { titleJp: "第二章", titleZh: "第二章", chapterId: "c2", createAt: 2 },
        { titleJp: "第三章", titleZh: "第三章", chapterId: "c3", createAt: 3 },
      ],
      syncAt: 3000,
      jp: 3,
      gpt: 3,
      sakura: 2,
    });
    client.webNovels.set("syosetu:n1", updatedRemote);
    client.webChapters.set("syosetu:n1:c2", {
      titleJp: "二",
      titleZh: "第二章",
      paragraphs: ["JP2"],
      gptParagraphs: ["GPT2"],
      sakuraParagraphs: ["SAK2"],
    });
    client.webChapters.set("syosetu:n1:c3", {
      titleJp: "三",
      titleZh: "第三章",
      paragraphs: ["JP3"],
      gptParagraphs: ["GPT3"],
      sakuraParagraphs: ["SAK3"],
    });
    client.webGptOutlines.set(
      "syosetu:n1:gpt",
      makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"], ["c3", "g3"]]),
    );
    client.webSakuraOutlines.set(
      "syosetu:n1:sakura",
      makeWebTranslateOutline([["c1", "s1"], ["c2", "s2"], ["c3", "s3"]]),
    );
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebNovel"), 1);
    assert.equal(client.countCalls("getWebChapter"), 2);
    const fetchedChapterIds = client
      .callsOf("getWebChapter")
      .map((call) => (call.args as string[])[2])
      .sort();
    assert.deepEqual(fetchedChapterIds, ["c2", "c3"]);

    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.syncComplete, true);
    assert.equal(meta.syncWatermark.total, 3);
    assert.equal(meta.syncWatermark.gpt, 3);
    assert.equal(meta.syncWatermark.sakura, 2);
    assert.equal(meta.syncWatermark.remoteUpdateAt, 3000);

    const blobs = env.libraryDb.getWebChapterBlobs("web:syosetu:n1");
    assert.equal(blobs.get("c2")?.hasSakura, true);
    assert.equal(blobs.get("c3")?.hasSakura, true);
    const packRecords = await readJsonlWithOffsets(
      webPackPath(env.dataRoot, "syosetu", "n1", 0),
    );
    assert.deepEqual(
      packRecords.map((entry) => entry.record.seq),
      [0, 1, 2],
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: autoSyncEnabled=false skips on full sync but explicit book sync overrides", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fav-web",
      folderTitle: "收藏夹",
    });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    const pausedMeta = { ...meta, autoSyncEnabled: false };
    await env.store.writeWebMeta(pausedMeta);
    env.libraryDb.upsertWebBookMeta(pausedMeta, "rev-paused");

    const updatedRemote = makeWebRemote({
      toc: [
        { titleJp: "第一章", titleZh: "第一章", chapterId: "c1", createAt: 1 },
        { titleJp: "第二章", titleZh: "第二章", chapterId: "c2", createAt: 2 },
        { titleJp: "第三章", titleZh: "第三章", chapterId: "c3", createAt: 3 },
      ],
      syncAt: 4000,
      jp: 3,
      gpt: 3,
      sakura: 1,
    });
    client.webNovels.set("syosetu:n1", updatedRemote);
    client.webChapters.set("syosetu:n1:c3", {
      titleJp: "三",
      titleZh: "第三章",
      paragraphs: ["JP3"],
      gptParagraphs: ["GPT3"],
    });
    client.webGptOutlines.set(
      "syosetu:n1:gpt",
      makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"], ["c3", "g3"]]),
    );
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();
    assert.equal(client.countCalls("getWebNovel"), 0);
    assert.equal(client.countCalls("getWebChapter"), 0);
    assert.equal(
      env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c3"),
      null,
    );

    // Explicit book sync overrides autoSyncEnabled=false.
    client.resetCalls();
    const explicit = engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    assert.equal(explicit.status, "started");
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebNovel"), 1);
    assert.equal(client.countCalls("getWebChapter"), 1);
    const afterMeta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(afterMeta);
    assert.equal(afterMeta.autoSyncEnabled, false);
    assert.equal(afterMeta.syncComplete, true);
    assert.equal(afterMeta.syncWatermark.total, 3);
    assert.ok(env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c3"));
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5: Web tiers, frontier fallback, crash-resumable flush
// ---------------------------------------------------------------------------

Deno.test("sync engine: web Tier-0 outline fast-skip makes zero getWebNovel calls", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { includeFavorite: true });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    client.resetCalls();
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebNovel"), 0);
    assert.equal(client.countCalls("getWebChapter"), 0);
    assert.equal(client.countCalls("getWebTranslateOutline"), 0);
    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.history[0].status, "completed");
    assert.equal(snapshot.history[0].chaptersDownloaded, 0);
    assert.ok(
      snapshot.recentLogs.some((log) => log.code === "WEB_OUTLINE_UNCHANGED"),
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: web Tier-2 exact delta diff handles UUID retranslations and new translations", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { includeFavorite: true });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    // Retranslate c1 GPT (glossary UUID changes); counts and TOC unchanged.
    const remoteRetranslated = makeWebRemote({ syncAt: 2000 });
    client.webNovels.set("syosetu:n1", remoteRetranslated);
    client.favoredWebByFolder.set("fav-web", [
      makeWebOutline("syosetu", "n1", { updateAt: 2000 }),
    ]);
    client.webGptOutlines.set(
      "syosetu:n1:gpt",
      makeWebTranslateOutline([["c1", "g1-new"], ["c2", "g2"]]),
    );
    client.webChapters.set("syosetu:n1:c1", {
      titleJp: "一",
      titleZh: "第一章",
      paragraphs: ["JP1"],
      gptParagraphs: ["GPT1-v2"],
      sakuraParagraphs: ["SAK1"],
    });
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();
    assert.equal(client.countCalls("getWebChapter"), 1);
    assert.equal(
      (client.callsOf("getWebChapter")[0].args as string[])[2],
      "c1",
    );
    const blobC1 = env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c1");
    assert.equal(blobC1?.gptGlossaryUuid, "g1-new");
    const packRecords = await readJsonlWithOffsets(
      webPackPath(env.dataRoot, "syosetu", "n1", 0),
    );
    const c1Record = packRecords.find((entry) => entry.record.chapterId === "c1");
    assert.deepEqual(c1Record?.record.gptParagraphs, ["GPT1-v2"]);

    // Add a new Sakura translation to c2; also proves the old gpt outline key
    // preserves the previous glossary UUID.
    const remoteNewSakura = makeWebRemote({ syncAt: 3000, sakura: 2 });
    client.webNovels.set("syosetu:n1", remoteNewSakura);
    client.favoredWebByFolder.set("fav-web", [
      makeWebOutline("syosetu", "n1", {
        updateAt: 3000,
        sakura: 2,
      }),
    ]);
    client.webSakuraOutlines.set(
      "syosetu:n1:sakura",
      makeWebTranslateOutline([["c1", "s1"], ["c2", "s2"]]),
    );
    client.webChapters.set("syosetu:n1:c2", {
      titleJp: "二",
      titleZh: "第二章",
      paragraphs: ["JP2"],
      gptParagraphs: ["GPT2"],
      sakuraParagraphs: ["SAK2"],
    });
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();
    assert.equal(client.countCalls("getWebChapter"), 1);
    assert.equal(
      (client.callsOf("getWebChapter")[0].args as string[])[2],
      "c2",
    );
    const blobC2 = env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c2");
    assert.equal(blobC2?.hasSakura, true);
    assert.equal(blobC2?.sakuraGlossaryUuid, "s2");
    assert.equal(blobC2?.gptGlossaryUuid, "g2");
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: web frontier fallback drives deficit scan when translate outlines return null", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      gptOutline: null,
      sakuraOutline: null,
      chapters: {
        c1: {
          titleJp: "一",
          paragraphs: ["JP1"],
          gptParagraphs: ["GPT1"],
          sakuraParagraphs: ["SAK1"],
        },
        c2: {
          titleJp: "二",
          paragraphs: ["JP2"],
          gptParagraphs: ["GPT2"],
        },
      },
    });
    const engine = makeEngine(env, client);

    client.resetCalls();
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();
    assert.equal(client.countCalls("getWebTranslateOutline"), 2);
    assert.equal(client.countCalls("getWebChapter"), 2);
    assert.equal(
      env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c2")?.hasSakura,
      false,
    );

    // New Sakura translation appears for c2; no new chapters.
    client.webNovels.set(
      "syosetu:n1",
      makeWebRemote({ syncAt: 2000, sakura: 2 }),
    );
    client.favoredWebByFolder.set("fav-web", [
      makeWebOutline("syosetu", "n1", { updateAt: 2000, sakura: 2 }),
    ]);
    client.webChapters.set("syosetu:n1:c2", {
      titleJp: "二",
      paragraphs: ["JP2"],
      gptParagraphs: ["GPT2"],
      sakuraParagraphs: ["SAK2"],
    });
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebTranslateOutline"), 2);
    // Initial missing set is empty; frontier scan fetches only c2 (missing Sakura).
    assert.equal(client.countCalls("getWebChapter"), 1);
    assert.equal(
      (client.callsOf("getWebChapter")[0].args as string[])[2],
      "c2",
    );
    const blobC2 = env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c2");
    assert.equal(blobC2?.hasSakura, true);
    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.syncWatermark.sakura, 2);
    assert.equal(meta.syncComplete, true);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: chapter 5xx flushes packs but preserves syncComplete/watermark for resume", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const remote = makeWebRemote({
      toc: [
        { titleJp: "一", chapterId: "c1", createAt: 1 },
        { titleJp: "二", chapterId: "c2", createAt: 2 },
        { titleJp: "三", chapterId: "c3", createAt: 3 },
      ],
      jp: 3,
      gpt: 3,
      sakura: 0,
      syncAt: 1000,
    });
    configureSimpleWebBook(client, {
      remote,
      outline: makeWebOutline("syosetu", "n1", {
        total: 3,
        jp: 3,
        gpt: 3,
        sakura: 0,
        updateAt: 1000,
      }),
      gptOutline: null,
      sakuraOutline: null,
      chapters: {
        c1: {
          titleJp: "一",
          paragraphs: ["JP1"],
          gptParagraphs: ["GPT1"],
        },
        c2: {
          titleJp: "二",
          paragraphs: ["JP2"],
          gptParagraphs: ["GPT2"],
        },
        c3: {
          titleJp: "三",
          paragraphs: ["JP3"],
          gptParagraphs: ["GPT3"],
        },
      },
      includeFavorite: false,
    });
    client.webChapters.set(
      "syosetu:n1:c3",
      new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX"),
    );
    const engine = makeEngine(env, client, {
      flushChapterBatchSize: 2,
      flushIntervalMs: 999_999,
      progressEmitIntervalMs: 0,
    });

    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();

    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.syncComplete, false);
    assert.deepEqual(meta.syncWatermark, {
      total: 0,
      jp: 0,
      gpt: 0,
      sakura: 0,
      remoteUpdateAt: null,
    });
    assert.equal(meta.toc.length, 3);
    assert.equal(meta.chapterSeqMap["c3"], 2);

    const packPath = webPackPath(env.dataRoot, "syosetu", "n1", 0);
    const flushed = await readJsonlWithOffsets(packPath);
    assert.deepEqual(
      flushed.map((entry) => entry.record.chapterId),
      ["c1", "c2"],
    );
    assert.ok(env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c1"));
    assert.ok(env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c2"));
    assert.equal(
      env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c3"),
      null,
    );
    assert.ok(
      env.sseEvents.some(
        (event) =>
          event.type === "sync.item_warning" &&
          event.code === "CHAPTER_UPSTREAM_5XX",
      ),
    );
    assert.ok(
      env.sseEvents.some(
        (event) =>
          event.type === "sync.log" &&
          event.entry.level === "warn" &&
          event.entry.code === "CHAPTER_UPSTREAM_5XX",
      ),
    );

    // Fix c3 and resume; only the missing chapter is fetched, all packs merge.
    client.webChapters.set("syosetu:n1:c3", {
      titleJp: "三",
      paragraphs: ["JP3"],
      gptParagraphs: ["GPT3"],
    });
    client.resetCalls();
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebChapter"), 1);
    assert.equal(
      (client.callsOf("getWebChapter")[0].args as string[])[2],
      "c3",
    );
    const metaAfter = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(metaAfter);
    assert.equal(metaAfter.syncComplete, true);
    assert.equal(metaAfter.syncWatermark.total, 3);
    assert.equal(metaAfter.syncWatermark.gpt, 3);
    assert.equal(metaAfter.syncWatermark.remoteUpdateAt, 1000);
    const resumed = await readJsonlWithOffsets(packPath);
    assert.deepEqual(
      resumed.map((entry) => entry.record.chapterId),
      ["c1", "c2", "c3"],
    );
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6: Wenku volume delta, 0/0 volumes, merger re-runs, NSFW + circuit breaker
// ---------------------------------------------------------------------------

Deno.test("sync engine: Wenku 0/0 skip, partial lossless EPUB re-merge, and check_retranslations", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    client.favored = {
      favoredWeb: [],
      favoredWenku: [{ id: "fav-wk", title: "文库收藏" }],
    };
    client.favoredWenkuByFolder.set("fav-wk", [
      { id: "wenku1", title: "Wenku Title", titleZh: "文库标题", cover: "" },
    ]);
    const remote1 = makeWenkuRemote({
      volumes: [
        { asin: "ZERO", title: "零卷", titleZh: "零卷", cover: "" },
        { asin: "B001", title: "第一卷", titleZh: "第一卷", cover: "" },
      ],
      volumeJp: [
        { volumeId: "zero.epub", total: 3, youdao: 0, gpt: 0, sakura: 0 },
        { volumeId: "vol1.epub", total: 2, youdao: 0, gpt: 0, sakura: 1 },
      ],
    });
    client.wenkuNovels.set("wenku1", remote1);
    client.wenkuStreams.set("wenku1:vol1.epub:sakura", SAKURA_STREAM_EPUB);
    client.wenkuStreams.set("wenku1:vol1.epub:gpt", GPT_STREAM_EPUB);
    client.wenkuGptOutlines.set("wenku1:vol1.epub:gpt", {
      toc: [{ chapterId: "OEBPS/Text/ch1.xhtml", glossaryId: "g-1" }],
    });
    client.wenkuSakuraOutlines.set("wenku1:vol1.epub:sakura", {
      toc: [{ chapterId: "OEBPS/Text/ch1.xhtml", glossaryId: "s-1" }],
    });

    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "wenku", mode: "delta" });
    await engine.waitForIdle();

    let downloads = client.callsOf("downloadWenkuVolumeStream");
    assert.equal(downloads.length, 1);
    assert.deepEqual(downloads[0].args, ["wenku1", "vol1.epub", "sakura"]);

    let meta = await env.store.readWenkuMeta("wenku1");
    assert.ok(meta);
    const folders = await env.store.readFolders();
    const folder = folders.folders.find((f) => f.title === "文库收藏");
    assert.ok(folder);
    assert.deepEqual(meta.localFolders, [folder.id]);
    assert.ok(meta.foldersHydratedAt);
    const zeroStatus = meta.remoteVolumes.find((v) => v.volumeKey === "zero");
    assert.equal(zeroStatus?.status, "untranslated_remote_only");
    const volStatus = meta.remoteVolumes.find((v) => v.volumeKey === "vol1");
    assert.equal(volStatus?.status, "ready");
    assert.ok(
      env.sseEvents.some(
        (event) =>
          event.type === "sync.log" &&
          event.entry.level === "info" &&
          event.entry.code === "WENKU_UNTRANSLATED_0_0",
      ),
    );
    const vol1Path = wenkuVolumeFilePath(
      env.dataRoot,
      "wenku1",
      "vol1",
      "jsonl",
    );
    assert.equal((await Deno.stat(vol1Path)).isFile, true);
    const legacyEpubPath = wenkuVolumeFilePath(
      env.dataRoot,
      "wenku1",
      "vol1",
      "epub",
    );
    await assert.rejects(() => Deno.stat(legacyEpubPath));
    let sidecar = await env.store.readWenkuVolumeSidecar("wenku1", "vol1");
    assert.ok(sidecar);
    assert.equal(sidecar.format, "jsonl");
    assert.equal(sidecar.sourceFormat, "epub");
    assert.equal(sidecar.file, "vol1.jsonl");
    assert.equal(sidecar.chapterCount, 2);
    assert.equal(sidecar.mergeRev, 1);
    assert.deepEqual(sidecar.includedLangs, ["jp", "sakura"]);
    let dbVol = env.libraryDb.getWenkuVolume("wenku:wenku1", "vol1");
    assert.equal(dbVol?.mergeRev, 1);
    assert.equal(dbVol?.sakuraCount, 1);
    assert.equal(dbVol?.gptCount, 0);

    let entries = await readJsonlWithOffsets(vol1Path);
    assert.equal(entries.length, 2);
    let ch1Record = entries[0].record;
    assert.equal(ch1Record.chapterId, "OEBPS.Text.ch1.xhtml");
    assert.equal(ch1Record.volumeKey, "vol1");
    assert.equal(ch1Record.volumeTitle, "第一卷");
    assert.equal(ch1Record.volumeTitleZh, "第一卷");
    assert.deepEqual(ch1Record.paragraphs, ["JP1"]);
    assert.equal(ch1Record.gptParagraphs, null);
    assert.deepEqual(ch1Record.sakuraParagraphs, ["Sakura1"]);

    // Second sync: GPT is added. Only GPT should download; lossless re-merge.
    const remote2 = makeWenkuRemote({
      volumes: remote1.volumes,
      volumeJp: [
        { volumeId: "zero.epub", total: 3, youdao: 0, gpt: 0, sakura: 0 },
        { volumeId: "vol1.epub", total: 2, youdao: 0, gpt: 1, sakura: 1 },
      ],
    });
    client.wenkuNovels.set("wenku1", remote2);
    client.resetCalls();
    engine.trigger({ scope: "full", lane: "wenku", mode: "delta" });
    await engine.waitForIdle();

    downloads = client.callsOf("downloadWenkuVolumeStream");
    assert.equal(downloads.length, 1);
    assert.deepEqual(downloads[0].args, ["wenku1", "vol1.epub", "gpt"]);

    sidecar = await env.store.readWenkuVolumeSidecar("wenku1", "vol1");
    assert.ok(sidecar);
    assert.equal(sidecar.mergeRev, 2);
    assert.ok(sidecar.includedLangs.includes("gpt"));
    assert.ok(sidecar.includedLangs.includes("sakura"));
    assert.deepEqual(sidecar.sourceCounts, { total: 2, gpt: 1, sakura: 1 });
    dbVol = env.libraryDb.getWenkuVolume("wenku:wenku1", "vol1");
    assert.equal(dbVol?.mergeRev, 2);
    assert.equal(dbVol?.gptCount, 1);
    assert.equal(dbVol?.sakuraCount, 1);

    entries = await readJsonlWithOffsets(vol1Path);
    ch1Record = entries[0].record;
    assert.deepEqual(ch1Record.gptParagraphs, ["GPT1"]);
    assert.deepEqual(ch1Record.sakuraParagraphs, ["Sakura1"]);
    assert.equal(ch1Record.gptGlossaryUuid, "g-1");
    assert.equal(ch1Record.sakuraGlossaryUuid, "s-1");
    assert.equal(entries[1].record.gptParagraphs, null);
    assert.equal(entries[1].record.sakuraParagraphs, null);

    // Third sync with check_retranslations: only GPT glossary changes.
    client.wenkuGptOutlines.set("wenku1:vol1.epub:gpt", {
      toc: [{ chapterId: "OEBPS/Text/ch1.xhtml", glossaryId: "g-2" }],
    });
    client.resetCalls();
    engine.trigger({ scope: "full", lane: "wenku", mode: "check_retranslations" });
    await engine.waitForIdle();

    downloads = client.callsOf("downloadWenkuVolumeStream");
    assert.equal(downloads.length, 1);
    assert.deepEqual(downloads[0].args, ["wenku1", "vol1.epub", "gpt"]);
    sidecar = await env.store.readWenkuVolumeSidecar("wenku1", "vol1");
    assert.ok(sidecar);
    assert.equal(sidecar.mergeRev, 3);
    entries = await readJsonlWithOffsets(vol1Path);
    const afterCh1 = entries[0].record;
    assert.equal(afterCh1.gptGlossaryUuid, "g-2");
    assert.equal(afterCh1.sakuraGlossaryUuid, "s-1");
    assert.deepEqual(afterCh1.gptParagraphs, ["GPT1"]);
    assert.deepEqual(afterCh1.sakuraParagraphs, ["Sakura1"]);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: Wenku .txt volume streams merge into .jsonl via Plan-A TXT merger", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const remote = makeWenkuRemote({
      volumes: [
        { asin: "TXT1", title: "文本卷", titleZh: "文本卷", cover: "" },
      ],
      volumeZh: ["文本卷"],
      volumeJp: [
        {
          volumeId: "vol-jsonl.txt",
          total: 1,
          youdao: 0,
          gpt: 1,
          sakura: 1,
        },
      ],
    });
    client.wenkuNovels.set("wkjsonl", remote);
    client.wenkuStreams.set(
      "wkjsonl:vol-jsonl.txt:gpt",
      new TextEncoder().encode("JP line\nGPT ZH\n"),
    );
    client.wenkuStreams.set(
      "wkjsonl:vol-jsonl.txt:sakura",
      new TextEncoder().encode("JP line\nSakura ZH\n"),
    );
    client.wenkuGptOutlines.set("wkjsonl:vol-jsonl.txt:gpt", {
      toc: [{ chapterId: "0000.txt", glossaryId: "g-jsonl" }],
    });
    client.wenkuSakuraOutlines.set("wkjsonl:vol-jsonl.txt:sakura", {
      toc: [{ chapterId: "0000.txt", glossaryId: "s-jsonl" }],
    });

    const engine = makeEngine(env, client);
    engine.trigger({
      scope: "book",
      bookKey: "wenku:wkjsonl",
      mode: "delta",
    });
    await engine.waitForIdle();

    const jsonlPath = wenkuVolumeFilePath(
      env.dataRoot,
      "wkjsonl",
      "vol-jsonl",
      "jsonl",
    );
    assert.equal((await Deno.stat(jsonlPath)).isFile, true);
    const entries = await readJsonlWithOffsets(jsonlPath);
    assert.equal(entries.length, 1);
    const record = entries[0].record;
    assert.equal(record.seq, 0);
    assert.equal(record.chapterId, "0000.txt");
    assert.deepEqual(record.paragraphs, ["JP line"]);
    assert.deepEqual(record.gptParagraphs, ["GPT ZH"]);
    assert.deepEqual(record.sakuraParagraphs, ["Sakura ZH"]);
    assert.equal(record.gptGlossaryUuid, "g-jsonl");
    assert.equal(record.sakuraGlossaryUuid, "s-jsonl");

    const sidecar = await env.store.readWenkuVolumeSidecar("wkjsonl", "vol-jsonl");
    assert.ok(sidecar);
    assert.equal(sidecar.format, "jsonl");
    assert.equal(sidecar.mergeRev, 1);
    assert.deepEqual(sidecar.sourceCounts, { total: 1, gpt: 1, sakura: 1 });
    assert.deepEqual(sidecar.includedLangs, ["jp", "gpt", "sakura"]);

    const sections = env.libraryDb.getJsonlSections("wenku:wkjsonl", "vol-jsonl");
    assert.equal(sections.length, 1);
    assert.equal(sections[0].hasGpt, true);
    assert.equal(sections[0].hasSakura, true);
    const dbVol = env.libraryDb.getWenkuVolume("wenku:wkjsonl", "vol-jsonl");
    assert.equal(dbVol?.status, "ready");
    assert.equal(dbVol?.format, "jsonl");
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: NSFW_AGE_RESTRICTED warns without tripping circuit breaker", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const outlines: RemoteWebNovelOutline[] = [];
    for (let i = 1; i <= 6; i++) {
      const novelId = `nsfw${i}`;
      outlines.push(makeWebOutline("syosetu", novelId));
      client.webNovels.set(
        `syosetu:${novelId}`,
        new NoveliaApiError("NSFW age restriction", 401, "NSFW_AGE_RESTRICTED"),
      );
    }
    client.favored = {
      favoredWeb: [{ id: "fav-web", title: "收藏夹" }],
      favoredWenku: [{ id: "fav-wk", title: "文库" }],
    };
    client.favoredWebByFolder.set("fav-web", outlines);
    client.favoredWenkuByFolder.set("fav-wk", [
      { id: "wnsfw", title: "Wenku", titleZh: "Wenku", cover: "" },
    ]);
    client.wenkuNovels.set(
      "wnsfw",
      new NoveliaApiError("NSFW age restriction", 401, "NSFW_AGE_RESTRICTED"),
    );

    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", mode: "delta" });
    await engine.waitForIdle();

    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.history.length, 2);
    const webRecord = snapshot.history.find((record) => record.lane === "web");
    const wenkuRecord = snapshot.history.find((record) =>
      record.lane === "wenku"
    );
    assert.ok(webRecord);
    assert.ok(wenkuRecord);
    assert.equal(webRecord.status, "completed");
    assert.equal(wenkuRecord.status, "completed");
    assert.equal(webRecord.warningsCount, 6);
    assert.equal(wenkuRecord.warningsCount, 1);
    const warnings = env.sseEvents.filter(
      (event) =>
        event.type === "sync.item_warning" &&
        event.code === "NSFW_ACCOUNT_TOO_YOUNG",
    );
    assert.equal(warnings.length, 7);
    const warnLogs = snapshot.recentLogs.filter(
      (entry) =>
        entry.level === "warn" && entry.code === "NSFW_ACCOUNT_TOO_YOUNG",
    );
    assert.equal(warnLogs.length, 7);
    assert.equal(env.sseEvents.some((e) => e.type === "sync.job_failed"), false);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: 5 consecutive book 5xx errors trip the circuit breaker", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const outlines: RemoteWebNovelOutline[] = [];
    for (let i = 1; i <= 6; i++) {
      const novelId = `bad${i}`;
      outlines.push(makeWebOutline("syosetu", novelId));
      client.webNovels.set(
        `syosetu:${novelId}`,
        new NoveliaApiError("Upstream error 500", 500, "UPSTREAM_5XX"),
      );
    }
    client.favored = {
      favoredWeb: [{ id: "fav-web", title: "收藏夹" }],
      favoredWenku: [],
    };
    client.favoredWebByFolder.set("fav-web", outlines);

    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.history[0].status, "failed");
    assert.equal(
      snapshot.history[0].errorMessage,
      "Circuit breaker tripped after 5 consecutive book failures",
    );
    assert.equal(snapshot.history[0].booksChecked, 5);
    const failedEvent = env.sseEvents.find((e) => e.type === "sync.job_failed");
    assert.ok(failedEvent && failedEvent.type === "sync.job_failed");
    assert.equal(
      failedEvent.job.errorMessage,
      "Circuit breaker tripped after 5 consecutive book failures",
    );
    assert.equal(client.countCalls("getWebNovel"), 5);
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7: Queue coalescing, pause/resume, cancel, validation
// ---------------------------------------------------------------------------

Deno.test("sync engine: deduplicated FIFO queue, coalescing, and pause/resume gating", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    let releaseWebNovel!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseWebNovel = resolve;
    });
    configureSimpleWebBook(client, {
      remote: makeWebRemote({
        toc: [],
        jp: 0,
        gpt: 0,
        sakura: 0,
      }),
      gptOutline: { toc: [] },
      sakuraOutline: { toc: [] },
    });
    client.getWebNovelHook = async () => {
      startedResolve();
      await gate;
      return makeWebRemote({ toc: [], jp: 0, gpt: 0, sakura: 0 });
    };

    const engine = makeEngine(env, client);
    const first = engine.trigger({
      scope: "full",
      lane: "web",
      mode: "delta",
    });
    assert.equal(first.status, "started");
    await started;

    assert.equal(engine.pause(), true);
    assert.equal(engine.pause(), false);
    assert.equal(engine.getSnapshot().activeJob?.status, "paused");
    assert.ok(env.sseEvents.some((e) => e.type === "sync.job_paused"));

    const scheduled = engine.trigger(
      { scope: "full", lane: "web", mode: "delta" },
      "scheduled",
    );
    assert.equal(scheduled.status, "coalesced");
    assert.equal(scheduled.jobId, first.jobId);
    const manualAgain = engine.trigger({
      scope: "full",
      lane: "web",
      mode: "delta",
    });
    assert.equal(manualAgain.status, "coalesced");
    assert.equal(manualAgain.jobId, first.jobId);

    const queuedFolder = engine.trigger({
      scope: "folder",
      lane: "web",
      folderId: "folder-missing",
      mode: "delta",
    });
    assert.equal(queuedFolder.status, "queued");
    assert.ok(env.sseEvents.some((e) => e.type === "sync.job_queued"));

    const upgraded = engine.trigger({
      scope: "folder",
      lane: "web",
      folderId: "folder-missing",
      mode: "check_retranslations",
    });
    assert.equal(upgraded.status, "coalesced");
    assert.equal(upgraded.jobId, queuedFolder.jobId);
    const coalescedAgain = engine.trigger({
      scope: "folder",
      lane: "web",
      folderId: "folder-missing",
      mode: "delta",
    });
    assert.equal(coalescedAgain.status, "coalesced");
    assert.equal(coalescedAgain.jobId, queuedFolder.jobId);
    const snap = engine.getSnapshot();
    assert.equal(snap.queue.length, 1);
    assert.equal(snap.queue[0].mode, "check_retranslations");

    // Releasing the in-flight request while paused must not start the next request.
    releaseWebNovel();
    await delay(20);
    assert.equal(
      client.countCalls("getWebTranslateOutline"),
      0,
      "pause must gate the next request",
    );

    assert.equal(engine.resume(), true);
    assert.equal(engine.resume(), false);
    assert.ok(env.sseEvents.some((e) => e.type === "sync.job_resumed"));
    await engine.waitForIdle();

    assert.equal(client.countCalls("getWebTranslateOutline"), 2);
    const snapAfter = engine.getSnapshot();
    assert.equal(snapAfter.activeJob, null);
    assert.equal(snapAfter.queue.length, 0);
    const statuses = snapAfter.history.map((record) => record.status);
    assert.deepEqual(statuses, ["completed", "completed"]);
    assert.equal(
      env.sseEvents.filter((e) => e.type === "sync.job_completed").length,
      2,
    );
    assert.ok(
      env.sseEvents.some(
        (e) =>
          e.type === "sync.job_queued" &&
          e.job.jobId === queuedFolder.jobId,
      ),
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: cancel aborts active job and releases paused gate immediately", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    client.getWebNovelHook = async () => {
      startedResolve();
      return await new Promise<RemoteWebNovelDto>(() => {});
    };
    const engine = makeEngine(env, client);
    const trigger = engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:never",
      mode: "delta",
    });
    assert.equal(trigger.status, "started");
    await started;
    assert.equal(engine.pause(), true);
    assert.equal(engine.getSnapshot().activeJob?.status, "paused");
    assert.equal(engine.cancel(), true);

    await Promise.race([
      engine.waitForIdle(),
      delay(500).then(() => {
        throw new Error("cancel did not finish promptly");
      }),
    ]);

    const snapshot = engine.getSnapshot();
    assert.equal(snapshot.activeJob, null);
    assert.equal(snapshot.history[0].status, "cancelled");
    assert.ok(env.sseEvents.some((e) => e.type === "sync.job_cancelled"));
    assert.equal(engine.cancel(), false);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: rejects local and invalid book keys", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const engine = makeEngine(env, client);
    for (const badKey of ["local:abc123", "invalid", "web:", "wenku:"]) {
      assert.throws(
        () => engine.trigger({ scope: "book", bookKey: badKey }),
        (err: unknown) =>
          err instanceof SyncEngineError &&
          err.code === "LOCAL_BOOK_NOT_SYNCABLE" &&
          err.status === 400,
      );
    }
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8: 24-hour scheduler
// ---------------------------------------------------------------------------

function makeSchedulerFakeEngine(): {
  engine: SyncEngine;
  calls: Array<{
    req: SyncTriggerRequest;
    trigger: "manual" | "scheduled" | undefined;
  }>;
  nextFire: () => Promise<{
    req: SyncTriggerRequest;
    trigger: "manual" | "scheduled" | undefined;
  }>;
} {
  const calls: Array<{
    req: SyncTriggerRequest;
    trigger: "manual" | "scheduled" | undefined;
  }> = [];
  const waiters: Array<() => void> = [];
  const fake = {
    setScheduleProvider: (
      _fn: () => SyncStateSnapshotDto["schedule"],
    ) => {},
    trigger: (
      req: SyncTriggerRequest,
      trigger?: "manual" | "scheduled",
    ) => {
      const call = { req, trigger };
      calls.push(call);
      const pending = waiters.splice(0);
      for (const resolve of pending) resolve();
      return { status: "started" as const, jobId: "fake-job" };
    },
  };
  return {
    engine: fake as unknown as SyncEngine,
    calls,
    nextFire: () =>
      new Promise((resolve) => {
        const check = () => {
          const last = calls[calls.length - 1];
          if (last) resolve(last);
          else waiters.push(check);
        };
        waiters.push(() => {
          resolve(calls[calls.length - 1]);
        });
      }),
  };
}

Deno.test("scheduler: persists nextScheduledRunAt and hot-reconfigures settings", async () => {
  const env = await setupEnv();
  try {
    const baseNow = Date.parse("2026-01-01T00:00:00.000Z");
    let currentNow = baseNow;
    await env.store.patchAppSettings({
      sync: {
        autoSyncEnabled: true,
        autoSyncIntervalHours: 24,
        jsonConcurrency: 2,
        jsonRps: 2,
        wenkuCooldownMs: 1500,
      },
    });
    await env.store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: null,
      nextScheduledRunAt: null,
      history: [],
    });
    const fake = makeSchedulerFakeEngine();
    const scheduler = new SyncScheduler({
      store: env.store,
      engine: fake.engine,
      events: env.events,
      now: () => new Date(currentNow),
      startupGraceMs: 30,
      jitterMaxMs: 15 * 60_000,
      random: () => 0.5,
    });

    await scheduler.start();
    const state1 = await env.store.readSyncStatus();
    assert.equal(
      state1.nextScheduledRunAt,
      new Date(baseNow + 24 * 3_600_000).toISOString(),
    );
    const snap1 = scheduler.getScheduleSnapshot();
    assert.equal(snap1.enabled, true);
    assert.equal(snap1.intervalHours, 24);
    assert.equal(snap1.nextRunAt, state1.nextScheduledRunAt);
    assert.equal(snap1.lastRunAt, null);
    assert.ok(
      env.sseEvents.some((e) => e.type === "sync.schedule_updated"),
    );

    // Hot reconfigure to 6 hours.
    currentNow = baseNow + 60_000;
    const nextSettings: SyncSettings = {
      autoSyncEnabled: true,
      autoSyncIntervalHours: 6,
      jsonConcurrency: 2,
      jsonRps: 2,
      wenkuCooldownMs: 1500,
      disabledRemoteWebFolders: [],
      disabledRemoteWenkuFolders: [],
    };
    await env.store.patchAppSettings({ sync: nextSettings });
    await scheduler.reconfigure(nextSettings);
    const state2 = await env.store.readSyncStatus();
    assert.equal(
      state2.nextScheduledRunAt,
      new Date(currentNow + 6 * 3_600_000).toISOString(),
    );
    assert.equal(scheduler.getScheduleSnapshot().intervalHours, 6);
    assert.equal(scheduler.getScheduleSnapshot().nextRunAt, state2.nextScheduledRunAt);

    // Disabling clears the next run.
    const disabled: SyncSettings = { ...nextSettings, autoSyncEnabled: false };
    await scheduler.reconfigure(disabled);
    const state3 = await env.store.readSyncStatus();
    assert.equal(state3.nextScheduledRunAt, null);
    assert.equal(scheduler.getScheduleSnapshot().enabled, false);
    assert.equal(scheduler.getScheduleSnapshot().nextRunAt, null);
    const updatedCount = env.sseEvents.filter(
      (e) => e.type === "sync.schedule_updated",
    ).length;
    assert.ok(updatedCount >= 3);

    // Starting disabled also clears a persisted nextScheduledRunAt.
    await env.store.patchAppSettings({ sync: disabled });
    await env.store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: null,
      nextScheduledRunAt: new Date(baseNow + 3_600_000).toISOString(),
      history: [],
    });
    const disabledScheduler = new SyncScheduler({
      store: env.store,
      engine: fake.engine,
      events: env.events,
      now: () => new Date(currentNow),
      startupGraceMs: 30,
      jitterMaxMs: 0,
      random: () => 0.5,
    });
    await disabledScheduler.start();
    assert.equal((await env.store.readSyncStatus()).nextScheduledRunAt, null);
    scheduler.stop();
    disabledScheduler.stop();

    // Long interval > 32-bit timer cap still arms safely.
    const longSettings: SyncSettings = {
      autoSyncEnabled: true,
      autoSyncIntervalHours: 1000,
      jsonConcurrency: 2,
      jsonRps: 2,
      wenkuCooldownMs: 1500,
      disabledRemoteWebFolders: [],
      disabledRemoteWenkuFolders: [],
    };
    await scheduler.reconfigure(longSettings);
    assert.equal(
      scheduler.getScheduleSnapshot().nextRunAt,
      new Date(currentNow + 1000 * 3_600_000).toISOString(),
    );
    scheduler.stop();
  } finally {
    await env.cleanup();
  }
});

Deno.test("scheduler: missed-run catch-up waits for grace and stop cleans timers", async () => {
  const env = await setupEnv();
  try {
    const baseNow = Date.parse("2026-01-02T00:00:00.000Z");
    const nowIso = new Date(baseNow).toISOString();
    await env.store.patchAppSettings({
      sync: {
        autoSyncEnabled: true,
        autoSyncIntervalHours: 24,
        jsonConcurrency: 2,
        jsonRps: 2,
        wenkuCooldownMs: 1500,
      },
    });
    await env.store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: "2026-01-01T00:00:00.000Z",
      nextScheduledRunAt: "2025-12-31T23:00:00.000Z",
      history: [
        {
          jobId: "old",
          scope: "full",
          trigger: "scheduled",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:01:00.000Z",
          status: "completed",
          booksChecked: 1,
          booksUpdated: 0,
          chaptersDownloaded: 0,
          volumesMerged: 0,
          warningsCount: 0,
          errorMessage: null,
        },
      ],
    });
    const fake = makeSchedulerFakeEngine();
    const firedPromise = fake.nextFire();
    const scheduler = new SyncScheduler({
      store: env.store,
      engine: fake.engine,
      events: env.events,
      now: () => new Date(baseNow),
      startupGraceMs: 25,
      jitterMaxMs: 0,
      random: () => 0.5,
    });
    await scheduler.start();
    assert.equal(
      scheduler.getScheduleSnapshot().nextRunAt,
      new Date(baseNow + 25).toISOString(),
    );
    assert.equal(fake.calls.length, 0);

    const fired = await Promise.race([
      firedPromise,
      delay(1000).then(() => {
        throw new Error("catch-up did not fire");
      }),
    ]);
    assert.deepEqual(fired.req, { scope: "full", mode: "delta" });
    assert.equal(fired.trigger, "scheduled");
    const afterFire = await env.store.readSyncStatus();
    assert.equal(afterFire.lastScheduledRunAt, nowIso);
    assert.equal(
      afterFire.nextScheduledRunAt,
      new Date(baseNow + 24 * 3_600_000).toISOString(),
    );
    assert.equal(afterFire.history.length, 1);
    assert.equal(afterFire.history[0].jobId, "old");
    assert.equal(
      scheduler.getScheduleSnapshot().lastRunAt,
      nowIso,
    );
    assert.ok(
      env.sseEvents.filter((e) => e.type === "sync.schedule_updated").length >= 2,
    );
    scheduler.stop();

    // Stopping before grace cancels the pending catch-up timer.
    await env.store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: "2026-01-01T00:00:00.000Z",
      nextScheduledRunAt: "2025-12-31T23:00:00.000Z",
      history: [],
    });
    const callsBefore = fake.calls.length;
    const scheduler2 = new SyncScheduler({
      store: env.store,
      engine: fake.engine,
      events: env.events,
      now: () => new Date(baseNow),
      startupGraceMs: 40,
      jitterMaxMs: 0,
      random: () => 0.5,
    });
    await scheduler2.start();
    scheduler2.stop();
    await delay(80);
    assert.equal(fake.calls.length, callsBefore);
    assert.equal(scheduler2.getScheduleSnapshot().enabled, true);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: frontier fallback does not double-decrement gptDeficit on already-translated chapter", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const remote1 = makeWebRemote({
      toc: [
        { titleJp: "一", chapterId: "c1", createAt: 1 },
        { titleJp: "二", chapterId: "c2", createAt: 2 },
      ],
      jp: 2,
      gpt: 1,
      sakura: 0,
      syncAt: 1000,
    });
    configureSimpleWebBook(client, {
      remote: remote1,
      gptOutline: null,
      sakuraOutline: null,
      chapters: {
        c1: { titleJp: "一", paragraphs: ["JP1"], gptParagraphs: ["GPT1"] },
        c2: { titleJp: "二", paragraphs: ["JP2"] },
      },
    });
    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    // Now c1 gains Sakura (already had GPT), while c2 gains GPT.
    const remote2 = makeWebRemote({
      toc: remote1.toc,
      jp: 2,
      gpt: 2,
      sakura: 1,
      syncAt: 2000,
    });
    client.webNovels.set("syosetu:n1", remote2);
    client.favoredWebByFolder.set("fav-web", [
      makeWebOutline("syosetu", "n1", { total: 2, jp: 2, gpt: 2, sakura: 1, updateAt: 2000 }),
    ]);
    client.webChapters.set("syosetu:n1:c1", {
      titleJp: "一",
      paragraphs: ["JP1"],
      gptParagraphs: ["GPT1"],
      sakuraParagraphs: ["SAK1"],
    });
    client.webChapters.set("syosetu:n1:c2", {
      titleJp: "二",
      paragraphs: ["JP2"],
      gptParagraphs: ["GPT2"],
    });
    client.resetCalls();

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const blobs = env.libraryDb.getWebChapterBlobs("web:syosetu:n1");
    assert.equal(blobs.get("c1")?.hasSakura, true);
    assert.equal(blobs.get("c2")?.hasGpt, true, "c2 GPT must not be skipped by premature gptDeficit decrement");
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: 404 NOT_FOUND books warn without tripping circuit breaker", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const outlines: RemoteWebNovelOutline[] = [];
    for (let i = 1; i <= 6; i++) {
      outlines.push(makeWebOutline("syosetu", `gone${i}`));
      client.webNovels.set(
        `syosetu:gone${i}`,
        new NoveliaApiError("Not found", 404, "NOT_FOUND"),
      );
    }
    client.favored = {
      favoredWeb: [{ id: "fav-web", title: "收藏夹" }],
      favoredWenku: [],
    };
    client.favoredWebByFolder.set("fav-web", outlines);

    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    const snap = engine.getSnapshot();
    assert.equal(snap.history[0].status, "completed");
    assert.equal(snap.history[0].booksChecked, 6);
    assert.equal(snap.history[0].warningsCount, 6);
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 9: Parallel dual-lane runtime + lane-scoped controls
// ---------------------------------------------------------------------------

Deno.test("sync engine: Web and Wenku lanes run in parallel with independent pause/resume/cancel", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fav-web",
      folderTitle: "收藏夹",
      remote: makeWebRemote({ toc: [], jp: 0, gpt: 0, sakura: 0 }),
      outline: makeWebOutline("syosetu", "n1", {
        total: 0,
        jp: 0,
        gpt: 0,
        sakura: 0,
        updateAt: 1000,
      }),
      gptOutline: { toc: [] },
      sakuraOutline: { toc: [] },
    });
    client.favored = {
      favoredWeb: [{ id: "fav-web", title: "收藏夹" }],
      favoredWenku: [{ id: "fav-wk", title: "文库收藏" }],
    };
    client.favoredWenkuByFolder.set("fav-wk", [
      { id: "wk1", title: "Wenku Title", titleZh: "文库标题", cover: "" },
    ]);
    client.wenkuNovels.set(
      "wk1",
      makeWenkuRemote({
        volumeJp: [
          { volumeId: "vol1.epub", total: 1, youdao: 0, gpt: 0, sakura: 0 },
        ],
      }),
    );

    let webStartedResolve!: () => void;
    let releaseWeb!: () => void;
    let wenkuStartedResolve!: () => void;
    let releaseWenku!: () => void;
    const webStarted = new Promise<void>((resolve) => {
      webStartedResolve = resolve;
    });
    const webGate = new Promise<void>((resolve) => {
      releaseWeb = resolve;
    });
    const wenkuStarted = new Promise<void>((resolve) => {
      wenkuStartedResolve = resolve;
    });
    const wenkuGate = new Promise<void>((resolve) => {
      releaseWenku = resolve;
    });
    client.getWebNovelHook = async () => {
      webStartedResolve();
      await webGate;
      return makeWebRemote({ toc: [], jp: 0, gpt: 0, sakura: 0 });
    };
    client.getWenkuNovelHook = async () => {
      wenkuStartedResolve();
      await wenkuGate;
      return makeWenkuRemote({
        volumeJp: [
          { volumeId: "vol1.epub", total: 1, youdao: 0, gpt: 0, sakura: 0 },
        ],
      });
    };

    const engine = makeEngine(env, client);
    await engine.initHistory();
    const res = engine.trigger({ scope: "full", mode: "delta" });
    assert.equal(res.status, "started");
    assert.equal(res.jobs?.length, 2);
    assert.deepEqual(
      res.jobs?.map((job) => job.lane).sort(),
      ["web", "wenku"],
    );
    assert.ok(res.jobs?.every((job) => job.status === "started"));

    await Promise.all([webStarted, wenkuStarted]);
    let snap = engine.getSnapshot();
    assert.equal(snap.lanes.web.activeJob?.status, "running");
    assert.equal(snap.lanes.wenku.activeJob?.status, "running");
    assert.equal(snap.activeJob?.lane, "web");
    assert.equal(snap.lanes.web.activeJob?.lane, "web");
    assert.equal(snap.lanes.wenku.activeJob?.lane, "wenku");

    // Pausing the Web lane leaves the Wenku lane running independently.
    assert.equal(engine.pause("web"), true);
    assert.equal(engine.pause("web"), false);
    assert.equal(engine.resume("wenku"), false);
    snap = engine.getSnapshot();
    assert.equal(snap.lanes.web.activeJob?.status, "paused");
    assert.equal(snap.lanes.wenku.activeJob?.status, "running");

    releaseWenku();
    await waitUntil(() => {
      const current = engine.getSnapshot();
      return current.lanes.wenku.activeJob === null &&
        current.history.some((record) =>
          record.lane === "wenku" && record.status === "completed"
        );
    }, 2000, "wenku lane completes while web lane is paused");
    snap = engine.getSnapshot();
    assert.equal(snap.lanes.web.activeJob?.status, "paused");
    assert.equal(snap.lanes.wenku.activeJob, null);
    assert.equal(snap.history.some((record) => record.lane === "web"), false);

    assert.equal(engine.resume("web"), true);
    assert.equal(engine.resume("web"), false);
    releaseWeb();
    await engine.waitForIdle();
    snap = engine.getSnapshot();
    assert.equal(snap.lanes.web.activeJob, null);
    assert.equal(snap.lanes.wenku.activeJob, null);
    assert.equal(snap.history.length, 2);
    assert.ok(snap.history.every((record) => record.status === "completed"));

    const startedEvents = env.sseEvents.filter((event) =>
      event.type === "sync.job_started"
    );
    assert.ok(startedEvents.length >= 2);
    for (const event of startedEvents) {
      if (event.type !== "sync.job_started") continue;
      assert.ok(event.job.lane === "web" || event.job.lane === "wenku");
      assert.equal(event.lane, event.job.lane);
      assert.ok(event.lanes && event.lanes.web && event.lanes.wenku);
      assert.ok(Array.isArray(event.queue));
    }
    const phaseEvents = env.sseEvents.filter((event) =>
      event.type === "sync.phase_changed"
    );
    assert.ok(
      phaseEvents.every((event) =>
        event.type === "sync.phase_changed" &&
        (event.lane === "web" || event.lane === "wenku")
      ),
    );

    // Cancelling the Web lane leaves the Wenku lane running to completion.
    let webStarted2Resolve!: () => void;
    let wenkuStarted2Resolve!: () => void;
    let releaseWenku2!: () => void;
    const webStarted2 = new Promise<void>((resolve) => {
      webStarted2Resolve = resolve;
    });
    const wenkuStarted2 = new Promise<void>((resolve) => {
      wenkuStarted2Resolve = resolve;
    });
    const wenkuGate2 = new Promise<void>((resolve) => {
      releaseWenku2 = resolve;
    });
    client.getWebNovelHook = async () => {
      webStarted2Resolve();
      return await new Promise<RemoteWebNovelDto>(() => {});
    };
    client.getWenkuNovelHook = async () => {
      wenkuStarted2Resolve();
      await wenkuGate2;
      return makeWenkuRemote({
        volumeJp: [
          { volumeId: "vol1.epub", total: 1, youdao: 0, gpt: 0, sakura: 0 },
        ],
      });
    };
    const res2 = engine.trigger({ scope: "full", mode: "force_full" });
    assert.equal(res2.status, "started");
    await Promise.all([webStarted2, wenkuStarted2]);
    assert.equal(engine.cancel("web"), true);
    await waitUntil(() => {
      const current = engine.getSnapshot();
      return current.lanes.web.activeJob === null &&
        current.history.some((record) =>
          record.lane === "web" && record.status === "cancelled"
        );
    }, 1000, "web lane cancelled promptly");
    assert.equal(engine.cancel("web"), false);
    snap = engine.getSnapshot();
    assert.equal(snap.lanes.wenku.activeJob?.status, "running");
    releaseWenku2();
    await engine.waitForIdle();
    snap = engine.getSnapshot();
    assert.ok(
      snap.history.some((record) =>
        record.lane === "web" && record.status === "cancelled"
      ),
    );
    assert.ok(
      snap.history.some((record) =>
        record.lane === "wenku" && record.status === "completed"
      ),
    );
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 10: 3x exponential-backoff Auto-Retry -> persistent Manual Retry Queue
// ---------------------------------------------------------------------------

Deno.test("sync engine: auto-retry recovers after two failures with increasing backoff", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { includeFavorite: false });
    let calls = 0;
    client.getWebNovelHook = async () => {
      calls += 1;
      if (calls <= 2) {
        throw new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX");
      }
      return makeWebRemote();
    };
    const engine = makeEngine(env, client);
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(calls, 3);
    assert.equal(client.countCalls("getWebNovel"), 3);
    const snap = engine.getSnapshot();
    assert.equal(snap.autoRetryQueue.length, 0);
    assert.equal(snap.manualRetryQueue.length, 0);

    const retryEvents = env.sseEvents.filter((event) =>
      event.type === "sync.retry_updated"
    ) as Array<Extract<ServerSseEvent, { type: "sync.retry_updated" }>>;
    const queued = retryEvents
      .map((event) => event.autoRetryQueue[0])
      .filter((item) => !!item);
    assert.ok(queued.length >= 2);
    assert.equal(queued[0].attempt, 1);
    assert.equal(queued[0].lane, "web");
    assert.equal(queued[0].lastErrorCode, "UPSTREAM_5XX");
    assert.equal(queued[1].attempt, 2);
    assert.ok(
      Date.parse(queued[1].nextRetryAt) >
        Date.parse(queued[0].nextRetryAt),
      "backoff retry timestamp must increase",
    );
    assert.ok(
      snap.recentLogs.some((entry) =>
        entry.level === "info" &&
        entry.message ===
          "Auto-retry succeeded for web:syosetu:n1 (attempt 2/3)"
      ),
    );
    const raw = JSON.parse(await Deno.readTextFile(syncStatusPath(env.dataRoot)));
    assert.deepEqual(raw.manualRetryQueue ?? [], []);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: exhausted auto-retries persist to manual queue and support retryManual/dismiss", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { includeFavorite: false });
    let calls = 0;
    let failRemaining = 4;
    client.getWebNovelHook = async () => {
      calls += 1;
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX");
      }
      return makeWebRemote();
    };
    const engine = makeEngine(env, client);
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(calls, 4);
    let snap = engine.getSnapshot();
    assert.equal(snap.autoRetryQueue.length, 0);
    assert.equal(snap.manualRetryQueue.length, 1);
    const item = snap.manualRetryQueue[0];
    assert.equal(item.bookKey, "web:syosetu:n1");
    assert.equal(item.lane, "web");
    assert.equal(item.mode, "delta");
    assert.equal(item.lastErrorCode, "UPSTREAM_5XX");
    assert.equal(item.lastErrorMessage, "Upstream error 503");
    assert.ok(item.attempts >= 1);
    assert.ok(item.firstFailedAt.length > 0);
    assert.ok(item.lastFailedAt.length > 0);
    assert.ok(
      snap.recentLogs.some((entry) =>
        entry.level === "warn" &&
        entry.message ===
          "Auto-retry exhausted (3/3) for web:syosetu:n1; moved to manual retry queue"
      ),
    );
    const rawAfter = JSON.parse(
      await Deno.readTextFile(syncStatusPath(env.dataRoot)),
    );
    assert.equal(rawAfter.manualRetryQueue.length, 1);
    assert.equal(rawAfter.manualRetryQueue[0].bookKey, "web:syosetu:n1");

    // Persisted manual queue survives a fresh engine initHistory().
    const fresh = makeEngine(env, client);
    await fresh.initHistory();
    assert.equal(fresh.getSnapshot().manualRetryQueue.length, 1);
    assert.equal(
      fresh.getSnapshot().manualRetryQueue[0].bookKey,
      "web:syosetu:n1",
    );

    const retry = fresh.retryManual({ bookKey: "web:syosetu:n1" });
    assert.equal(retry.status, "started");
    assert.ok(retry.jobId.length > 0);
    assert.equal(retry.jobs?.length, 1);
    assert.equal(retry.jobs?.[0].lane, "web");
    assert.equal(retry.jobs?.[0].status, "started");
    assert.equal(fresh.getSnapshot().manualRetryQueue.length, 0);
    await fresh.waitForIdle();
    assert.equal(calls, 5);
    snap = fresh.getSnapshot();
    assert.equal(snap.manualRetryQueue.length, 0);
    assert.equal(snap.autoRetryQueue.length, 0);
    assert.ok(
      snap.history.some((record) =>
        record.lane === "web" && record.status === "completed"
      ),
    );
    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.syncComplete, true);
    await delay(20);
    const rawCleared = JSON.parse(
      await Deno.readTextFile(syncStatusPath(env.dataRoot)),
    );
    assert.equal((rawCleared.manualRetryQueue ?? []).length, 0);

    const none = fresh.retryManual({ bookKey: "web:missing" });
    assert.equal(none.status, "coalesced");
    assert.equal(none.jobId, "");
    assert.deepEqual(none.jobs, []);

    // Fail again to exhaust, then dismiss the manual retry item.
    failRemaining = 4;
    fresh.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await fresh.waitForIdle();
    assert.equal(calls, 9);
    assert.equal(fresh.getSnapshot().manualRetryQueue.length, 1);
    const dismissed = await fresh.dismissManualRetry({ lane: "web" });
    assert.equal(dismissed.removed, 1);
    assert.equal(fresh.getSnapshot().manualRetryQueue.length, 0);
    const rawDismissed = JSON.parse(
      await Deno.readTextFile(syncStatusPath(env.dataRoot)),
    );
    assert.equal((rawDismissed.manualRetryQueue ?? []).length, 0);
    const fresh2 = makeEngine(env, client);
    await fresh2.initHistory();
    assert.equal(fresh2.getSnapshot().manualRetryQueue.length, 0);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: partial chapter 5xx enters auto-retry queue and recovers missing chapter", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const remote = makeWebRemote({
      toc: [
        { titleJp: "一", chapterId: "c1", createAt: 1 },
        { titleJp: "二", chapterId: "c2", createAt: 2 },
        { titleJp: "三", chapterId: "c3", createAt: 3 },
      ],
      jp: 3,
      gpt: 3,
      sakura: 0,
      syncAt: 1000,
    });
    configureSimpleWebBook(client, {
      remote,
      outline: makeWebOutline("syosetu", "n1", {
        total: 3,
        jp: 3,
        gpt: 3,
        sakura: 0,
        updateAt: 1000,
      }),
      gptOutline: null,
      sakuraOutline: null,
      chapters: {
        c1: {
          titleJp: "一",
          paragraphs: ["JP1"],
          gptParagraphs: ["GPT1"],
        },
        c2: {
          titleJp: "二",
          paragraphs: ["JP2"],
          gptParagraphs: ["GPT2"],
        },
        c3: {
          titleJp: "三",
          paragraphs: ["JP3"],
          gptParagraphs: ["GPT3"],
        },
      },
      includeFavorite: false,
    });
    let c3Attempts = 0;
    client.getWebChapterHook = async (
      providerId: string,
      novelId: string,
      chapterId: string,
    ) => {
      if (chapterId === "c3") {
        c3Attempts += 1;
        if (c3Attempts === 1) {
          throw new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX");
        }
      }
      const chapter = client.webChapters.get(
        `${providerId}:${novelId}:${chapterId}`,
      );
      if (chapter instanceof Error) throw chapter;
      if (!chapter) {
        throw new NoveliaApiError("Missing chapter", 404, "NOT_FOUND");
      }
      return chapter;
    };

    const engine = makeEngine(env, client, {
      flushChapterBatchSize: 2,
      flushIntervalMs: 999_999,
      progressEmitIntervalMs: 0,
    });
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(c3Attempts, 2);
    const retryEvents = env.sseEvents.filter((event) =>
      event.type === "sync.retry_updated"
    ) as Array<Extract<ServerSseEvent, { type: "sync.retry_updated" }>>;
    assert.ok(
      retryEvents.some((event) =>
        event.autoRetryQueue.some((item) =>
          item.bookKey === "web:syosetu:n1" &&
          item.lastErrorCode === "CHAPTER_UPSTREAM_5XX"
        )
      ),
      "partial chapter failure must enter the auto-retry queue",
    );
    assert.ok(retryEvents.some((event) => event.autoRetryQueue.length === 0));
    const snap = engine.getSnapshot();
    assert.equal(snap.autoRetryQueue.length, 0);
    assert.equal(snap.manualRetryQueue.length, 0);
    assert.ok(
      snap.recentLogs.some((entry) =>
        entry.level === "info" &&
        entry.message ===
          "Auto-retry succeeded for web:syosetu:n1 (attempt 1/3)"
      ),
    );
    const meta = await env.store.readWebMeta("syosetu", "n1");
    assert.ok(meta);
    assert.equal(meta.syncComplete, true);
    assert.equal(meta.syncWatermark.total, 3);
    const pack = await readJsonlWithOffsets(
      webPackPath(env.dataRoot, "syosetu", "n1", 0),
    );
    assert.deepEqual(
      pack.map((entry) => entry.record.chapterId),
      ["c1", "c2", "c3"],
    );
    assert.ok(env.libraryDb.getWebChapterBlob("web:syosetu:n1", "c3"));
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 11: Wenku EPUB -> canonical JSONL conversion, cover, assets, lossless merge
// ---------------------------------------------------------------------------

Deno.test("sync engine: Wenku EPUB converts to canonical JSONL with cover, assets, and lossless re-merge", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    const coverBytes = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe0,
      1,
      2,
      3,
      0xff,
      0xd9,
    ]);
    const illustrationBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const sakuraEpub = buildWenkuStreamEpub({
      volumeId: "vol1.epub",
      cover: { bytes: coverBytes, filename: "cover.jpg", mediaType: "image/jpeg" },
      images: { "Images/01.png": illustrationBytes },
      chapters: [
        {
          file: "ch1.xhtml",
          title: "第一章",
          jp: ["JP1"],
          zh: ["Sakura1"],
          images: [{ src: "../Images/01.png", alt: "插图" }],
        },
        { file: "ch2.xhtml", title: "第二章", jp: ["JP2"] },
      ],
    });
    const gptEpub = buildWenkuStreamEpub({
      volumeId: "vol1.epub",
      chapters: [
        { file: "ch1.xhtml", title: "第一章", jp: ["JP1"], zh: ["GPT1"] },
        { file: "ch2.xhtml", title: "第二章", jp: ["JP2"] },
      ],
    });

    client.favored = {
      favoredWeb: [],
      favoredWenku: [{ id: "fav-wk", title: "文库" }],
    };
    client.favoredWenkuByFolder.set("fav-wk", [
      { id: "wkcover", title: "插画卷", titleZh: "插画卷中文", cover: "" },
    ]);
    const remote1 = makeWenkuRemote({
      volumes: [
        {
          asin: "B1",
          title: "第一卷 插图",
          titleZh: "第一卷 插图",
          cover: "",
        },
      ],
      volumeJp: [
        { volumeId: "vol1.epub", total: 2, youdao: 0, gpt: 0, sakura: 1 },
      ],
    });
    client.wenkuNovels.set("wkcover", remote1);
    client.wenkuStreams.set("wkcover:vol1.epub:sakura", sakuraEpub);
    client.wenkuStreams.set("wkcover:vol1.epub:gpt", gptEpub);
    client.wenkuSakuraOutlines.set("wkcover:vol1.epub:sakura", {
      toc: [{ chapterId: "OEBPS/Text/ch1.xhtml", glossaryId: "s-1" }],
    });
    client.wenkuGptOutlines.set("wkcover:vol1.epub:gpt", {
      toc: [{ chapterId: "OEBPS/Text/ch1.xhtml", glossaryId: "g-1" }],
    });

    const engine = makeEngine(env, client);
    const legacyAbs = wenkuVolumeFilePath(
      env.dataRoot,
      "wkcover",
      "vol1",
      "epub",
    );
    await Deno.mkdir(join(wenkuBookDir(env.dataRoot, "wkcover"), "volumes"), {
      recursive: true,
    });
    await Deno.writeFile(legacyAbs, new Uint8Array([1, 2, 3]));

    engine.trigger({
      scope: "book",
      bookKey: "wenku:wkcover",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(client.countCalls("downloadWenkuVolumeStream"), 1);
    assert.deepEqual(
      client.callsOf("downloadWenkuVolumeStream")[0].args,
      ["wkcover", "vol1.epub", "sakura"],
    );
    await assert.rejects(() => Deno.stat(legacyAbs));

    const jsonlPath = wenkuVolumeFilePath(
      env.dataRoot,
      "wkcover",
      "vol1",
      "jsonl",
    );
    assert.equal((await Deno.stat(jsonlPath)).isFile, true);
    const coverPath = wenkuVolumeCoverPath(
      env.dataRoot,
      "wkcover",
      "vol1",
      "jpg",
    );
    assert.equal((await Deno.stat(coverPath)).isFile, true);
    assert.deepEqual(
      Array.from(await Deno.readFile(coverPath)),
      Array.from(coverBytes),
    );
    const assetPath = join(
      wenkuVolumeAssetsDir(env.dataRoot, "wkcover", "vol1"),
      "img-001.png",
    );
    assert.equal((await Deno.stat(assetPath)).isFile, true);
    assert.deepEqual(
      Array.from(await Deno.readFile(assetPath)),
      Array.from(illustrationBytes),
    );

    let sidecar = await env.store.readWenkuVolumeSidecar("wkcover", "vol1");
    assert.ok(sidecar);
    assert.equal(sidecar.format, "jsonl");
    assert.equal(sidecar.sourceFormat, "epub");
    assert.equal(sidecar.file, "vol1.jsonl");
    assert.equal(sidecar.title, "第一卷 插图");
    assert.equal(sidecar.titleZh, "第一卷 插图");
    assert.equal(sidecar.coverFile, "volumes/vol1.cover.jpg");
    assert.equal(sidecar.chapterCount, 2);
    assert.equal(sidecar.mergeRev, 1);
    assert.deepEqual(sidecar.includedLangs, ["jp", "sakura"]);
    assert.ok(sidecar.toc.length >= 2);

    let entries = await readJsonlWithOffsets(jsonlPath);
    assert.equal(entries.length, 2);
    let rec1 = entries[0].record;
    assert.equal(rec1.chapterId, "OEBPS.Text.ch1.xhtml");
    assert.equal(rec1.volumeKey, "vol1");
    assert.equal(rec1.volumeTitle, "第一卷 插图");
    assert.equal(rec1.volumeTitleZh, "第一卷 插图");
    assert.equal(rec1.volumeCover, "volumes/vol1.cover.jpg");
    assert.deepEqual(rec1.paragraphs, ["JP1"]);
    assert.equal(rec1.gptParagraphs, null);
    assert.deepEqual(rec1.sakuraParagraphs, ["Sakura1"]);
    assert.equal(rec1.sakuraGlossaryUuid, "s-1");
    assert.deepEqual(rec1.images, [
      {
        afterParagraph: 0,
        assetPath: "volumes/vol1.assets/img-001.png",
        alt: "插图",
      },
    ]);

    const dbVol = env.libraryDb.getWenkuVolume("wenku:wkcover", "vol1");
    assert.equal(dbVol?.format, "jsonl");
    assert.equal(dbVol?.status, "ready");
    assert.equal(dbVol?.mergeRev, 1);
    assert.equal(
      env.libraryDb.getJsonlSections("wenku:wkcover", "vol1").length,
      2,
    );
    const meta1 = await env.store.readWenkuMeta("wkcover");
    assert.ok(meta1);
    assert.equal(
      meta1.remoteVolumes.find((volume) => volume.volumeKey === "vol1")?.format,
      "jsonl",
    );
    assert.equal(meta1.bibVolumes[0]?.coverFile, "volumes/vol1.cover.jpg");

    // Second sync: only GPT is added; existing Sakura, images, and cover must
    // survive losslessly even though the GPT stream has no cover/illustrations.
    const remote2 = makeWenkuRemote({
      volumes: [
        {
          asin: "B1",
          title: "第一卷 插图",
          titleZh: "第一卷 插图",
          cover: "",
        },
      ],
      volumeJp: [
        { volumeId: "vol1.epub", total: 2, youdao: 0, gpt: 1, sakura: 1 },
      ],
    });
    client.wenkuNovels.set("wkcover", remote2);
    client.resetCalls();
    engine.trigger({
      scope: "book",
      bookKey: "wenku:wkcover",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(client.countCalls("downloadWenkuVolumeStream"), 1);
    assert.deepEqual(
      client.callsOf("downloadWenkuVolumeStream")[0].args,
      ["wkcover", "vol1.epub", "gpt"],
    );
    sidecar = await env.store.readWenkuVolumeSidecar("wkcover", "vol1");
    assert.ok(sidecar);
    assert.equal(sidecar.mergeRev, 2);
    assert.equal(sidecar.coverFile, "volumes/vol1.cover.jpg");
    assert.deepEqual(sidecar.includedLangs, ["jp", "gpt", "sakura"]);
    assert.equal((await Deno.stat(assetPath)).isFile, true);
    assert.deepEqual(
      Array.from(await Deno.readFile(assetPath)),
      Array.from(illustrationBytes),
    );
    assert.equal((await Deno.stat(coverPath)).isFile, true);
    entries = await readJsonlWithOffsets(jsonlPath);
    rec1 = entries[0].record;
    assert.equal(rec1.volumeCover, "volumes/vol1.cover.jpg");
    assert.deepEqual(rec1.images, [
      {
        afterParagraph: 0,
        assetPath: "volumes/vol1.assets/img-001.png",
        alt: "插图",
      },
    ]);
    assert.deepEqual(rec1.gptParagraphs, ["GPT1"]);
    assert.deepEqual(rec1.sakuraParagraphs, ["Sakura1"]);
    assert.equal(rec1.gptGlossaryUuid, "g-1");
    assert.equal(rec1.sakuraGlossaryUuid, "s-1");

    // Bib cover URL fallback when the EPUB contains no embedded cover.
    const client2 = new MockNoveliaClient();
    const fallbackCover = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe1,
      5,
      6,
      0xff,
      0xd9,
    ]);
    client2.favored = {
      favoredWeb: [],
      favoredWenku: [{ id: "fav-wk", title: "文库" }],
    };
    client2.favoredWenkuByFolder.set("fav-wk", [
      { id: "wkfallback", title: "Fallback", titleZh: "Fallback中文", cover: "" },
    ]);
    client2.wenkuNovels.set(
      "wkfallback",
      makeWenkuRemote({
        volumes: [
          {
            asin: "B2",
            title: "第二卷",
            titleZh: "第二卷",
            cover: "https://example.invalid/cover.png",
            coverHires: "",
          },
        ],
        volumeJp: [
          { volumeId: "vol2.epub", total: 1, youdao: 0, gpt: 0, sakura: 1 },
        ],
      }),
    );
    client2.wenkuStreams.set(
      "wkfallback:vol2.epub:sakura",
      buildWenkuStreamEpub({
        volumeId: "vol2.epub",
        chapters: [
          { file: "c1.xhtml", title: "第一章", jp: ["JP"], zh: ["ZH"] },
        ],
      }),
    );
    client2.covers.set("https://example.invalid/cover.png", {
      bytes: fallbackCover,
      contentType: "image/png",
    });
    const engine2 = makeEngine(env, client2);
    engine2.trigger({
      scope: "book",
      bookKey: "wenku:wkfallback",
      mode: "delta",
    });
    await engine2.waitForIdle();

    const fallbackCoverPath = wenkuVolumeCoverPath(
      env.dataRoot,
      "wkfallback",
      "vol2",
      "png",
    );
    assert.equal((await Deno.stat(fallbackCoverPath)).isFile, true);
    assert.deepEqual(
      Array.from(await Deno.readFile(fallbackCoverPath)),
      Array.from(fallbackCover),
    );
    assert.equal(client2.countCalls("downloadCover"), 1);
    const fallbackSidecar = await env.store.readWenkuVolumeSidecar(
      "wkfallback",
      "vol2",
    );
    assert.ok(fallbackSidecar);
    assert.equal(fallbackSidecar.coverFile, "volumes/vol2.cover.png");
    const fallbackRecords = await readJsonlWithOffsets(
      wenkuVolumeFilePath(env.dataRoot, "wkfallback", "vol2", "jsonl"),
    );
    assert.equal(fallbackRecords.length, 1);
    assert.equal(
      fallbackRecords[0].record.volumeCover,
      "volumes/vol2.cover.png",
    );
  } finally {
    await env.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 12: SQLite persistence across restart, folder filtering, web concurrency
// ---------------------------------------------------------------------------

Deno.test("sync engine: SQLite persists history, logs, and manual retry queue across restart", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { novelId: "n1", includeFavorite: false });
    configureSimpleWebBook(client, { novelId: "n2", includeFavorite: false });
    let n2Calls = 0;
    client.getWebNovelHook = async (providerId, novelId) => {
      if (novelId === "n2") {
        n2Calls += 1;
        throw new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX");
      }
      return unwrapMock(
        client.webNovels.get(`${providerId}:${novelId}`),
        `webNovel:${providerId}:${novelId}`,
      );
    };

    const engine = makeEngine(env, client);
    await engine.initHistory();
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n1",
      mode: "delta",
    });
    await engine.waitForIdle();
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:n2",
      mode: "delta",
    });
    await engine.waitForIdle();

    assert.equal(n2Calls, 4);
    const snap = engine.getSnapshot();
    assert.equal(snap.manualRetryQueue.length, 1);
    assert.equal(snap.manualRetryQueue[0].bookKey, "web:syosetu:n2");
    assert.ok(snap.history.length >= 2);

    // Open a fresh SQLite connection to simulate a process restart.
    const reopened = new SyncDb(env.dataRoot);
    try {
      assert.ok(
        reopened.listHistory(30).some((record) =>
          record.status === "completed" && record.booksUpdated >= 1
        ),
      );
      assert.equal(reopened.listManualRetry().length, 1);
      assert.equal(reopened.listManualRetry()[0].bookKey, "web:syosetu:n2");
      assert.ok(reopened.listRecentLogs(200).length > 0);

      const fresh = makeEngine(env, client, { syncDb: reopened });
      await fresh.initHistory();
      const freshSnap = fresh.getSnapshot();
      assert.equal(freshSnap.manualRetryQueue.length, 1);
      assert.equal(freshSnap.manualRetryQueue[0].bookKey, "web:syosetu:n2");
      assert.ok(
        freshSnap.history.some((record) =>
          record.status === "completed" && record.booksUpdated >= 1
        ),
      );
      assert.ok(
        freshSnap.recentLogs.some((entry) =>
          entry.message.includes("Auto-retry exhausted")
        ),
      );
      assert.ok(
        freshSnap.recentLogs.some((entry) =>
          entry.code === "SYNC_JOB_COMPLETED"
        ),
      );
    } finally {
      reopened.close();
    }
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: prepareShutdown preserves active/queued jobs and auto-retries; resumePersistedQueues resumes on fresh engine", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { novelId: "nblock", includeFavorite: false });
    configureSimpleWebBook(client, { novelId: "nqueue", includeFavorite: false });
    let wenkuCalls = 0;
    client.getWenkuNovelHook = async (novelId) => {
      if (novelId === "wretry") {
        wenkuCalls += 1;
        if (wenkuCalls === 1) {
          throw new NoveliaApiError("Upstream error 503", 503, "UPSTREAM_5XX");
        }
        return makeWenkuRemote({
          volumeJp: [
            { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
          ],
        });
      }
      throw new NoveliaApiError("Missing", 404, "NOT_FOUND");
    };

    let blockStartedResolve!: () => void;
    const blockStarted = new Promise<void>((resolve) => {
      blockStartedResolve = resolve;
    });
    let blockAborted = false;
    client.getWebNovelHook = async (providerId, novelId, signal) => {
      if (novelId === "nblock") {
        blockStartedResolve();
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            blockAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          signal?.addEventListener("abort", () => {
            blockAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      }
      return unwrapMock(
        client.webNovels.get(`${providerId}:${novelId}`),
        `webNovel:${providerId}:${novelId}`,
      );
    };

    const engine = makeEngine(env, client, { retryBackoffBaseMs: 60_000 });
    await engine.initHistory();
    const blockTrigger = engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:nblock",
      mode: "delta",
    });
    assert.equal(blockTrigger.status, "started");
    await blockStarted;
    const queuedTrigger = engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:nqueue",
      mode: "delta",
    });
    assert.equal(queuedTrigger.status, "queued");
    const wenkuTrigger = engine.trigger({
      scope: "book",
      bookKey: "wenku:wretry",
      mode: "delta",
    });
    assert.equal(wenkuTrigger.status, "started");
    await waitUntil(
      () =>
        engine.getSnapshot().autoRetryQueue.some((item) =>
          item.bookKey === "wenku:wretry"
        ),
      2000,
      "wenku auto retry row persisted",
    );

    engine.prepareShutdown();
    await engine.waitForIdle();
    assert.equal(blockAborted, true);
    const shutdownSnap = engine.getSnapshot();
    assert.equal(shutdownSnap.manualRetryQueue.length, 0);

    const reopened = new SyncDb(env.dataRoot);
    try {
      const webJobs = reopened.listQueuedJobs("web");
      assert.deepEqual(
        webJobs.map((job) => job.targetId),
        ["web:syosetu:nblock", "web:syosetu:nqueue"],
      );
      assert.equal(webJobs[0].mode, "delta");
      const autoRows = reopened.listAutoRetry("wenku");
      assert.equal(autoRows.length, 1);
      assert.equal(autoRows[0].bookKey, "wenku:wretry");
      assert.equal(autoRows[0].target.kind, "wenku");
      assert.equal(reopened.listManualRetry().length, 0);
      // Make the persisted retry immediately runnable after restart.
      reopened.upsertAutoRetry({
        ...autoRows[0],
        nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      });

      // Simulate process restart: hooks now succeed.
      client.getWebNovelHook = async (providerId, novelId) =>
        unwrapMock(
          client.webNovels.get(`${providerId}:${novelId}`),
          `webNovel:${providerId}:${novelId}`,
        );
      client.getWenkuNovelHook = async (novelId) => {
        if (novelId === "wretry") {
          wenkuCalls += 1;
          return makeWenkuRemote({
            volumeJp: [
              { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
            ],
          });
        }
        throw new NoveliaApiError("Missing", 404, "NOT_FOUND");
      };

      const fresh = makeEngine(env, client, {
        syncDb: reopened,
        retryBackoffBaseMs: 5,
      });
      await fresh.initHistory();
      const loaded = fresh.getSnapshot();
      assert.equal(loaded.lanes.web.queue.length, 2);
      assert.equal(loaded.lanes.web.queue[0].targetId, "web:syosetu:nblock");
      assert.equal(loaded.autoRetryQueue.length, 1);

      fresh.resumePersistedQueues();
      await fresh.waitForIdle();
      const resumed = fresh.getSnapshot();
      assert.equal(resumed.lanes.web.queue.length, 0);
      assert.equal(resumed.lanes.wenku.queue.length, 0);
      assert.equal(resumed.autoRetryQueue.length, 0);
      assert.equal(resumed.manualRetryQueue.length, 0);
      assert.equal(resumed.activeJob, null);
      assert.ok(resumed.history.length >= 3);
      assert.ok(resumed.history.every((record) => record.status === "completed"));
      assert.ok(await env.store.readWebMeta("syosetu", "nblock"));
      assert.ok(await env.store.readWebMeta("syosetu", "nqueue"));
      assert.ok(await env.store.readWenkuMeta("wretry"));
      assert.equal(reopened.listQueuedJobs().length, 0);
      assert.equal(reopened.listAutoRetry().length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: resumePersistedQueues drains persisted auto-retry via synthetic retry-only job", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, { novelId: "nretry", includeFavorite: false });
    env.syncDb.upsertAutoRetry({
      bookKey: "web:syosetu:nretry",
      lane: "web",
      title: "Retry Book",
      mode: "delta",
      attempt: 1,
      maxAttempts: 3,
      nextRetryAt: new Date(Date.now() - 1000).toISOString(),
      failedAt: new Date(Date.now() - 5000).toISOString(),
      lastErrorCode: "UPSTREAM_5XX",
      lastErrorMessage: "Upstream error 503",
      target: {
        bookKey: "web:syosetu:nretry",
        kind: "web",
        providerId: "syosetu",
        novelId: "nretry",
        title: "Retry Book",
        folderTitles: [],
      },
    });

    const engine = makeEngine(env, client, { retryBackoffBaseMs: 5 });
    await engine.initHistory();
    let snap = engine.getSnapshot();
    assert.equal(snap.autoRetryQueue.length, 1);
    assert.equal(snap.lanes.web.queue.length, 0);
    assert.equal(snap.activeJob, null);

    engine.resumePersistedQueues();
    await engine.waitForIdle();
    snap = engine.getSnapshot();
    assert.equal(snap.autoRetryQueue.length, 0);
    assert.equal(snap.manualRetryQueue.length, 0);
    assert.ok(client.countCalls("getWebNovel") >= 1);
    assert.ok(
      snap.history.some((record) =>
        record.status === "completed" && record.trigger === "scheduled"
      ),
    );
    assert.equal(env.syncDb.listAutoRetry().length, 0);
    assert.ok(await env.store.readWebMeta("syosetu", "nretry"));
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: disabled remote folders are skipped while existing local books continue updating", async () => {
  const env = await setupEnv();
  try {
    const client = new MockNoveliaClient();
    configureSimpleWebBook(client, {
      folderId: "fw-existing",
      folderTitle: "既有",
      novelId: "nOff",
    });
    configureSimpleWebBook(client, {
      folderId: "fw-on",
      folderTitle: "启用",
      novelId: "nOn",
    });
    client.favored = {
      ...client.favored,
      favoredWenku: [
        { id: "fk-existing", title: "既有文库" },
        { id: "fk-on", title: "启用文库" },
      ],
    };
    client.favoredWenkuByFolder.set("fk-existing", [
      { id: "wkOff", title: "旧标题", titleZh: "旧标题", cover: "" },
    ]);
    client.favoredWenkuByFolder.set("fk-on", [
      { id: "wkOn", title: "启用", titleZh: "启用", cover: "" },
    ]);
    client.wenkuNovels.set(
      "wkOff",
      makeWenkuRemote({
        title: "旧标题",
        titleZh: "旧标题",
        volumeJp: [
          { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
        ],
      }),
    );
    client.wenkuNovels.set(
      "wkOn",
      makeWenkuRemote({
        title: "启用",
        titleZh: "启用",
        volumeJp: [
          { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
        ],
      }),
    );

    const engine = makeEngine(env, client);
    await engine.initHistory();
    engine.trigger({ scope: "full", mode: "delta" });
    await engine.waitForIdle();
    assert.ok(await env.store.readWebMeta("syosetu", "nOff"));
    assert.ok(await env.store.readWebMeta("syosetu", "nOn"));
    assert.ok(await env.store.readWenkuMeta("wkOff"));
    assert.ok(await env.store.readWenkuMeta("wkOn"));

    // Add never-ingested folders that will be disabled, and update existing
    // books that belong to disabled folders.
    configureSimpleWebBook(client, {
      novelId: "nNew",
      includeFavorite: false,
      remote: makeWebRemote({
        toc: [
          { titleJp: "新", titleZh: "新章", chapterId: "cn", createAt: 1 },
        ],
        jp: 1,
        gpt: 1,
        sakura: 0,
        syncAt: 1000,
      }),
      outline: makeWebOutline("syosetu", "nNew", {
        total: 1,
        jp: 1,
        gpt: 1,
        sakura: 0,
        updateAt: 1000,
      }),
      chapters: {
        cn: {
          titleJp: "新",
          titleZh: "新章",
          paragraphs: ["JPN"],
          gptParagraphs: ["GPTN"],
        },
      },
      gptOutline: makeWebTranslateOutline([["cn", "gn"]]),
      sakuraOutline: null,
    });
    client.favoredWebByFolder.set("fw-new", [
      makeWebOutline("syosetu", "nNew", {
        total: 1,
        jp: 1,
        gpt: 1,
        sakura: 0,
        updateAt: 1000,
      }),
    ]);
    client.favored = {
      favoredWeb: [
        { id: "fw-existing", title: "既有" },
        { id: "fw-on", title: "启用" },
        { id: "fw-new", title: "新禁用" },
      ],
      favoredWenku: [
        { id: "fk-existing", title: "既有文库" },
        { id: "fk-on", title: "启用文库" },
        { id: "fk-new", title: "新禁用文库" },
      ],
    };
    client.favoredWenkuByFolder.set("fk-new", [
      { id: "wkNew", title: "新", titleZh: "新", cover: "" },
    ]);
    client.wenkuNovels.set(
      "wkNew",
      makeWenkuRemote({
        title: "新",
        titleZh: "新",
        volumeJp: [
          { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
        ],
      }),
    );

    client.webNovels.set(
      "syosetu:nOff",
      makeWebRemote({
        toc: [
          { titleJp: "第一章", titleZh: "第一章", chapterId: "c1", createAt: 1 },
          { titleJp: "第二章", titleZh: "第二章", chapterId: "c2", createAt: 2 },
          { titleJp: "第三章", titleZh: "第三章", chapterId: "c3", createAt: 3 },
        ],
        jp: 3,
        gpt: 3,
        sakura: 1,
        syncAt: 2000,
      }),
    );
    client.webChapters.set("syosetu:nOff:c3", {
      titleJp: "第三章",
      titleZh: "第三章",
      paragraphs: ["JP3"],
      gptParagraphs: ["GPT3"],
    });
    client.webGptOutlines.set(
      "syosetu:nOff:gpt",
      makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"], ["c3", "g3"]]),
    );
    client.webSakuraOutlines.set(
      "syosetu:nOff:sakura",
      makeWebTranslateOutline([["c1", "s1"]]),
    );
    client.wenkuNovels.set(
      "wkOff",
      makeWenkuRemote({
        title: "旧标题",
        titleZh: "更新文库",
        volumeJp: [
          { volumeId: "vol1.epub", total: 0, youdao: 0, gpt: 0, sakura: 0 },
        ],
      }),
    );

    await env.store.patchAppSettings({
      sync: {
        disabledRemoteWebFolders: ["fw-existing", "fw-new"],
        disabledRemoteWenkuFolders: ["fk-existing", "fk-new"],
      },
    });
    client.resetCalls();
    engine.trigger({ scope: "full", mode: "delta" });
    await engine.waitForIdle();

    assert.deepEqual(
      client.callsOf("listAllFavoredWeb").map((call) => call.args[0]),
      ["fw-on"],
    );
    assert.deepEqual(
      client.callsOf("listAllFavoredWenku").map((call) => call.args[0]),
      ["fk-on"],
    );
    assert.equal(await env.store.readWebMeta("syosetu", "nNew"), null);
    assert.equal(await env.store.readWenkuMeta("wkNew"), null);

    const nOffMeta = await env.store.readWebMeta("syosetu", "nOff");
    assert.ok(nOffMeta);
    assert.equal(nOffMeta.chapterSeqMap["c3"], 2);
    assert.ok(env.libraryDb.getWebChapterBlob("web:syosetu:nOff", "c3"));
    const wkOffMeta = await env.store.readWenkuMeta("wkOff");
    assert.ok(wkOffMeta);
    assert.equal(wkOffMeta.titleZh, "更新文库");
    assert.ok(
      engine.getSnapshot().recentLogs.some((entry) =>
        entry.code === "REMOTE_FOLDER_DISABLED" && entry.level === "info"
      ),
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: web chapter downloads honor concurrency up to 8 with deterministic seq/pack integrity", async () => {
  const env = await setupEnv();
  try {
    await env.store.patchAppSettings({ sync: { jsonConcurrency: 8 } });
    const client = new MockNoveliaClient();
    const chapterCount = 20;
    const toc = Array.from({ length: chapterCount }, (_, i) => ({
      titleJp: `第${i}話`,
      titleZh: `第${i}章`,
      chapterId: `c${i}`,
      createAt: i + 1,
    }));
    const remote = makeWebRemote({
      toc,
      jp: chapterCount,
      gpt: chapterCount,
      sakura: 0,
      syncAt: 1000,
    });
    const chapters: Record<string, RemoteWebChapterDto> = {};
    for (let i = 0; i < chapterCount; i++) {
      chapters[`c${i}`] = {
        titleJp: `第${i}話`,
        titleZh: `第${i}章`,
        paragraphs: [`JP${i}`],
        gptParagraphs: [`GPT${i}`],
      };
    }
    configureSimpleWebBook(client, {
      novelId: "nparallel",
      includeFavorite: false,
      remote,
      outline: makeWebOutline("syosetu", "nparallel", {
        total: chapterCount,
        jp: chapterCount,
        gpt: chapterCount,
        sakura: 0,
        updateAt: 1000,
      }),
      chapters,
      gptOutline: null,
      sakuraOutline: null,
    });
    let inFlight = 0;
    let peak = 0;
    client.getWebChapterHook = async (providerId, novelId, chapterId) => {
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      try {
        await delay(10);
        const chapter = client.webChapters.get(
          `${providerId}:${novelId}:${chapterId}`,
        );
        if (chapter instanceof Error) throw chapter;
        if (!chapter) {
          throw new NoveliaApiError("Missing chapter", 404, "NOT_FOUND");
        }
        return chapter;
      } finally {
        inFlight -= 1;
      }
    };

    const engine = makeEngine(env, client);
    engine.trigger({
      scope: "book",
      bookKey: "web:syosetu:nparallel",
      mode: "force_full",
    });
    await engine.waitForIdle();

    assert.ok(peak > 1, `expected parallel chapter fetches, peak=${peak}`);
    assert.ok(peak <= 8, `chapter concurrency must be <= 8, peak=${peak}`);
    const meta = await env.store.readWebMeta("syosetu", "nparallel");
    assert.ok(meta);
    assert.equal(meta.syncComplete, true);
    assert.equal(meta.syncWatermark.total, chapterCount);
    for (let i = 0; i < chapterCount; i++) {
      assert.equal(meta.chapterSeqMap[`c${i}`], i);
    }
    assert.equal(meta.nextChapterSeq, chapterCount);
    const pack = await readJsonlWithOffsets(
      webPackPath(env.dataRoot, "syosetu", "nparallel", 0),
    );
    assert.equal(pack.length, chapterCount);
    assert.deepEqual(
      pack.map((entry) => entry.record.chapterId),
      toc.map((item) => item.chapterId),
    );
    assert.deepEqual(
      pack.map((entry) => entry.record.seq),
      toc.map((_, i) => i),
    );
    for (let i = 0; i < chapterCount; i++) {
      const record = pack[i].record;
      assert.deepEqual(record.paragraphs, [`JP${i}`]);
      assert.deepEqual(record.gptParagraphs, [`GPT${i}`]);
      assert.equal(record.sakuraParagraphs, null);
    }
    assert.equal(
      env.libraryDb.getWebChapterBlobs("web:syosetu:nparallel").size,
      chapterCount,
    );
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: concurrent web books track independent activeBooks progress", async () => {
  const env = await setupEnv();
  try {
    await env.store.patchAppSettings({ sync: { jsonConcurrency: 4 } });
    const client = new MockNoveliaClient();
    const bookCount = 4;
    const outlines: RemoteWebNovelOutline[] = [];
    for (let i = 0; i < bookCount; i++) {
      const novelId = `nact${i}`;
      const titleZh = `并行书${i}`;
      const outline = makeWebOutline("syosetu", novelId, {
        titleZh,
        total: 2,
        jp: 2,
        gpt: 2,
        sakura: 0,
        updateAt: 1000,
      });
      outlines.push(outline);
      configureSimpleWebBook(client, {
        novelId,
        includeFavorite: false,
        outline,
        remote: makeWebRemote({
          titleZh,
          jp: 2,
          gpt: 2,
          sakura: 0,
          syncAt: 1000,
        }),
        chapters: {
          c1: {
            titleJp: "一",
            titleZh: "第一章",
            paragraphs: ["JP1"],
            gptParagraphs: ["GPT1"],
          },
          c2: {
            titleJp: "二",
            titleZh: "第二章",
            paragraphs: ["JP2"],
            gptParagraphs: ["GPT2"],
          },
        },
        gptOutline: makeWebTranslateOutline([["c1", "g1"], ["c2", "g2"]]),
        sakuraOutline: null,
      });
    }
    client.favored = {
      favoredWeb: [{ id: "fav-active", title: "并行" }],
      favoredWenku: [],
    };
    client.favoredWebByFolder.set("fav-active", outlines);

    const engine = makeEngine(env, client);
    let maxActiveBooks = 0;
    const observedKeys = new Set<string>();
    client.getWebNovelHook = async (providerId, novelId) => {
      await delay(25);
      const active = engine.getSnapshot().lanes.web.activeJob?.activeBooks ?? [];
      if (active.length > maxActiveBooks) maxActiveBooks = active.length;
      for (const entry of active) observedKeys.add(entry.bookKey);
      return unwrapMock(
        client.webNovels.get(`${providerId}:${novelId}`),
        `webNovel:${providerId}:${novelId}`,
      );
    };

    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    assert.ok(
      maxActiveBooks > 1,
      `expected multiple activeBooks in snapshot, max=${maxActiveBooks}`,
    );
    assert.ok(observedKeys.size > 1);

    type ProgressEvent = Extract<
      ServerSseEvent,
      { type: "sync.book_progress" }
    >;
    const progressEvents = env.sseEvents.filter(
      (event): event is ProgressEvent =>
        event.type === "sync.book_progress",
    );
    const concurrentEvents = progressEvents.filter((event) =>
      (event.activeBooks?.length ?? 0) > 1
    );
    assert.ok(
      concurrentEvents.length > 0,
      "expected sync.book_progress events with multiple activeBooks",
    );
    const eventActiveKeys = new Set<string>();
    for (const event of concurrentEvents) {
      for (const entry of event.activeBooks ?? []) {
        eventActiveKeys.add(entry.bookKey);
        assert.ok(entry.title.length > 0);
        assert.ok(entry.stage.length > 0);
        assert.ok(entry.totalUnits >= entry.completedUnits);
        assert.ok(Number.isFinite(Date.parse(entry.startedAt)));
      }
    }
    assert.ok(eventActiveKeys.size > 1);

    // Each book keeps its own startedAt across progress updates.
    const startedAtByBook = new Map<string, string>();
    for (const event of progressEvents) {
      for (const entry of event.activeBooks ?? []) {
        const previous = startedAtByBook.get(entry.bookKey);
        if (previous === undefined) {
          startedAtByBook.set(entry.bookKey, entry.startedAt);
        } else {
          assert.equal(entry.startedAt, previous);
        }
      }
    }

    const snap = engine.getSnapshot();
    const finalActiveBooks = snap.lanes.web.activeJob?.activeBooks ?? [];
    assert.equal(finalActiveBooks.length, 0);
    assert.equal(snap.lanes.web.activeJob, null);
    const completedEvent = env.sseEvents.find(
      (event): event is Extract<ServerSseEvent, { job: unknown }> =>
        event.type === "sync.job_completed" && event.lane === "web",
    );
    assert.ok(completedEvent);
    assert.equal(completedEvent.job.activeBooks?.length ?? 0, 0);
  } finally {
    await env.cleanup();
  }
});

Deno.test("sync engine: web book syncing runs concurrently up to 8 with probe-mode circuit breaker", async () => {
  const env = await setupEnv();
  try {
    await env.store.patchAppSettings({ sync: { jsonConcurrency: 8 } });
    const client = new MockNoveliaClient();
    const bookCount = 8;
    const outlines: RemoteWebNovelOutline[] = [];
    for (let i = 0; i < bookCount; i++) {
      const novelId = `np${i}`;
      outlines.push(
        makeWebOutline("syosetu", novelId, {
          total: 0,
          jp: 0,
          gpt: 0,
          sakura: 0,
          updateAt: 1000,
        }),
      );
      client.webNovels.set(
        `syosetu:${novelId}`,
        makeWebRemote({ toc: [], jp: 0, gpt: 0, sakura: 0, syncAt: 1000 }),
      );
    }
    client.favored = {
      favoredWeb: [{ id: "fav-par", title: "并行" }],
      favoredWenku: [],
    };
    client.favoredWebByFolder.set("fav-par", outlines);
    let inFlight = 0;
    let peak = 0;
    client.getWebNovelHook = async (providerId, novelId) => {
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      try {
        await delay(15);
        return unwrapMock(
          client.webNovels.get(`${providerId}:${novelId}`),
          `webNovel:${providerId}:${novelId}`,
        );
      } finally {
        inFlight -= 1;
      }
    };

    const engine = makeEngine(env, client);
    engine.trigger({ scope: "full", lane: "web", mode: "delta" });
    await engine.waitForIdle();

    assert.ok(peak > 1, `expected parallel web books, peak=${peak}`);
    assert.ok(peak <= 8, `book concurrency must be <= 8, peak=${peak}`);
    const snap = engine.getSnapshot();
    assert.equal(snap.history.length, 1);
    const record = snap.history[0];
    assert.equal(record.status, "completed");
    assert.equal(record.booksChecked, bookCount);
    assert.equal(record.booksUpdated, bookCount);
    for (let i = 0; i < bookCount; i++) {
      const meta = await env.store.readWebMeta("syosetu", `np${i}`);
      assert.ok(meta);
      assert.equal(meta.syncComplete, true);
    }
  } finally {
    await env.cleanup();
  }
});
