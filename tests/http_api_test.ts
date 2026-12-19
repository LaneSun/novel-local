// End-to-end HTTP API handler tests (Wave 3A).
// Uses temp directories, mock auth/client, and direct Request invocation only.

import assert from "node:assert/strict";
import { join } from "@std/path";
import { strToU8, zipSync } from "fflate";
import type {
  ApiErrorEnvelope,
  AuthStatusDto,
  BookDetailDto,
  BookSummaryDto,
  FontsListResponse,
  ImportPreviewResponse,
  InBookSearchResponse,
  LibraryListResponse,
  PrefsGetResponse,
  ReaderManifestDto,
  SyncStateSnapshotDto,
  SystemInfoDto,
} from "@shared/api.ts";
import type {
  FolderDefinition,
  FontInfo,
  ReadingProgress,
  WebNovelDiskMeta,
} from "@shared/models.ts";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import { computePrimaryUtf8Bytes } from "@shared/jsonl.ts";
import type { AppSettingsDiskState, SyncSettings } from "@shared/prefs.ts";
import {
  DEFAULT_READER_PREFS,
  DEFAULT_SYNC_SETTINGS,
} from "@shared/prefs.ts";
import type { ServerSseEvent } from "@shared/sse.ts";
import type { RemoteFavoredList } from "../server/novelia/client.ts";
import { loadServerConfig, type ServerConfig } from "../server/config.ts";
import {
  createAppHandler,
  type AppRouterDeps,
} from "../server/http/router.ts";
import { STRICT_HTML_CSP } from "../server/http/csp.ts";
import { NovelStore } from "../server/storage/store.ts";
import { LibraryDb } from "../server/db/library_db.ts";
import { SearchDb } from "../server/db/search_db.ts";
import { LibraryRebuilder } from "../server/db/rebuilder.ts";
import { SseEventHub } from "../server/sync/event_hub.ts";
import { SyncEngine } from "../server/sync/engine.ts";
import { SyncScheduler } from "../server/sync/scheduler.ts";
import { LocalImportService } from "../server/import/importer.ts";
import { writeJsonlAtomic } from "../server/storage/jsonl.ts";
import { webPackPath } from "../server/storage/paths.ts";

const WEB_KEY = "web:syosetu:n9669bk";
const WEB_PROVIDER = "syosetu";
const WEB_NOVEL = "n9669bk";
const INDEX_HTML =
  "<!doctype html><html><head><meta charset=\"utf-8\"><title>novel-local</title></head><body><div id=\"root\"></div></body></html>";

type RateLimitSync = Pick<
  SyncSettings,
  "jsonConcurrency" | "jsonRps" | "wenkuCooldownMs"
>;

function asBlobPart(bytes: Uint8Array): BlobPart {
  return bytes as unknown as BlobPart;
}

function jsonRequest(
  method: string,
  path: string,
  body?: unknown,
  headers?: HeadersInit,
): Request {
  const h = new Headers(headers);
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    h.set("Content-Type", "application/json");
    payload = JSON.stringify(body);
  }
  return new Request(`http://localhost${path}`, {
    method,
    headers: h,
    body: payload,
  });
}

function makeChapterRecord(
  seq: number,
  chapterId: string,
  overrides: Partial<ChapterJsonlRecord> = {},
): ChapterJsonlRecord {
  const paragraphs = overrides.paragraphs ?? ["本文です。"];
  const gptParagraphs = overrides.gptParagraphs ?? null;
  const sakuraParagraphs = overrides.sakuraParagraphs ?? null;
  return {
    v: 1,
    seq,
    chapterId,
    volumeTitle: overrides.volumeTitle ?? null,
    titleJp: overrides.titleJp ?? `第${seq + 1}話`,
    titleZh: overrides.titleZh ?? `第${seq + 1}章`,
    paragraphs,
    gptParagraphs,
    sakuraParagraphs,
    gptGlossaryUuid: overrides.gptGlossaryUuid ?? null,
    sakuraGlossaryUuid: overrides.sakuraGlossaryUuid ?? null,
    lang: overrides.lang ?? "ja",
    primaryUtf8Bytes: computePrimaryUtf8Bytes({
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
    }),
    createAt: overrides.createAt ?? null,
    updatedAt: overrides.updatedAt ?? "2026-02-01T00:00:00.000Z",
    contentHash: overrides.contentHash ?? null,
    ...overrides,
  };
}

async function seedWebFixture(store: NovelStore, dataRoot: string): Promise<void> {
  const now = "2026-02-01T00:00:00.000Z";
  const meta: WebNovelDiskMeta = {
    schemaVersion: 1,
    bookKey: WEB_KEY,
    providerId: WEB_PROVIDER,
    novelId: WEB_NOVEL,
    wenkuId: null,
    titleJp: "魔法の物語",
    titleZh: "魔法物语",
    authors: [{ name: "テスト著者", link: null }],
    type: "連載中",
    attentions: ["注意"],
    keywords: ["魔法"],
    introductionJp: "日本語の紹介",
    introductionZh: "中文简介",
    glossary: { "魔法": "魔法" },
    toc: [
      { titleJp: "第一部", titleZh: "第一部", chapterId: null, createAt: null },
      {
        titleJp: "第一話 少女",
        titleZh: "第一章 少女",
        chapterId: "c1",
        createAt: 1_700_000_000,
      },
      {
        titleJp: "第二話 魔王",
        titleZh: "第二章 魔王",
        chapterId: "c2",
        createAt: 1_700_000_100,
      },
    ],
    chapterSeqMap: { c1: 0, c2: 1 },
    nextChapterSeq: 2,
    localFolders: [],
    foldersHydratedAt: null,
    autoSyncEnabled: true,
    syncComplete: true,
    syncWatermark: {
      total: 2,
      jp: 2,
      gpt: 2,
      sakura: 2,
      remoteUpdateAt: 1_700_000_200,
    },
    addedAt: now,
    syncedAt: now,
    updatedAt: now,
  };
  await store.writeWebMeta(meta);
  const records = [
    makeChapterRecord(0, "c1", {
      titleJp: "第一話 少女",
      titleZh: "第一章 少女",
      paragraphs: ["魔法少女の物語が始まる。"],
      gptParagraphs: ["魔法少女的故事开始了。"],
      sakuraParagraphs: ["魔法少女物语开始了。"],
    }),
    makeChapterRecord(1, "c2", {
      titleJp: "第二話 魔王",
      titleZh: "第二章 魔王",
      paragraphs: ["魔王が来た。"],
      gptParagraphs: ["魔王来了。"],
      sakuraParagraphs: ["魔王来了。"],
    }),
  ];
  await writeJsonlAtomic(
    dataRoot,
    webPackPath(dataRoot, WEB_PROVIDER, WEB_NOVEL, 0),
    records,
  );
}

const EPUB_PNG_COVER_BYTES = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x01,
  0x02,
  0x03,
  0x04,
  0x05,
]);

function buildEpubBytes(): Uint8Array {
  const files: Record<string, Uint8Array> = {
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
    "OEBPS/content.opf": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>星のテスト</dc:title>
    <dc:creator>テスト著者</dc:creator>
    <dc:language>ja</dc:language>
    <dc:publisher>テスト出版</dc:publisher>
    <dc:description>&lt;p&gt;テストの説明です。&lt;/p&gt;</dc:description>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx" page-progression-direction="rtl">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`),
    "OEBPS/toc.ncx": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="bookid"/></head>
  <docTitle><text>星のテスト</text></docTitle>
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>第一章 魔法</text></navLabel>
      <content src="Text/ch1.xhtml"/>
    </navPoint>
    <navPoint id="np2" playOrder="2">
      <navLabel><text>第二章 普通</text></navLabel>
      <content src="Text/ch2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`),
    "OEBPS/images/cover.png": EPUB_PNG_COVER_BYTES,
    "OEBPS/Text/ch1.xhtml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第一章</title></head>
<body>
  <h1>第一章 魔法</h1>
  <p>魔法少女の物語が始まる。</p>
</body>
</html>`),
    "OEBPS/Text/ch2.xhtml": strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第二章</title></head>
<body>
  <h1>第二章 普通</h1>
  <p>第二章の本文です。</p>
</body>
</html>`),
  };
  return zipSync(files);
}

async function importEpubViaApi(
  handler: (req: Request) => Promise<Response>,
): Promise<{
  preview: ImportPreviewResponse;
  summary: BookSummaryDto;
  epubBytes: Uint8Array;
}> {
  const epubBytes = buildEpubBytes();
  const form = new FormData();
  form.append(
    "file",
    new File([asBlobPart(epubBytes)], "星のテスト.epub", {
      type: "application/epub+zip",
    }),
  );
  const previewRes = await handler(
    new Request("http://localhost/api/import/preview", {
      method: "POST",
      body: form,
    }),
  );
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json() as ImportPreviewResponse;
  assert.equal(preview.format, "epub");
  assert.ok(preview.importToken);
  const commitRes = await handler(
    jsonRequest("POST", "/api/import/commit", {
      importToken: preview.importToken,
      title: "星のテスト",
      authors: ["テスト著者"],
    }),
  );
  assert.equal(commitRes.status, 201);
  const summary = await commitRes.json() as BookSummaryDto;
  return { preview, summary, epubBytes };
}

class MockAuth {
  statusCalls = 0;
  reloadCalls = 0;
  current: AuthStatusDto = {
    configured: true,
    envKeysDetected: ["NOVEL_USER_ID", "NOVEL_USER_PASS"],
    state: "authenticated",
    account: {
      usernameMasked: "te***t",
      role: "user",
      nsfwEligible: false,
    },
    tokenExpiresAt: null,
    lastErrorCode: null,
    lastErrorMessage: null,
  };

  async getStatus(): Promise<AuthStatusDto> {
    this.statusCalls++;
    return { ...this.current };
  }

  async testAndReload(): Promise<AuthStatusDto> {
    this.reloadCalls++;
    return { ...this.current };
  }

  async getAccessToken(): Promise<{ token: string; generation: number }> {
    return { token: "mock-access-token", generation: 1 };
  }
}

class MockClient {
  updateCalls: RateLimitSync[] = [];

  updateRateLimits(sync: RateLimitSync): void {
    this.updateCalls.push({ ...sync });
  }

  async listFavored(_signal?: AbortSignal): Promise<RemoteFavoredList> {
    return { favoredWeb: [], favoredWenku: [] };
  }

  async listAllFavoredWeb(
    _favoredId: string,
    _signal?: AbortSignal,
  ): Promise<never[]> {
    return [];
  }

  async listAllFavoredWenku(
    _favoredId: string,
    _signal?: AbortSignal,
  ): Promise<never[]> {
    return [];
  }

  async getWebNovel(): Promise<never> {
    throw new Error("network disabled in tests");
  }

  async getWebChapter(): Promise<never> {
    throw new Error("network disabled in tests");
  }

  async getWebTranslateOutline(): Promise<null> {
    return null;
  }

  async getWenkuNovel(): Promise<never> {
    throw new Error("network disabled in tests");
  }

  async getWenkuTranslateOutline(): Promise<null> {
    return null;
  }

  async downloadWenkuVolumeStream(): Promise<never> {
    throw new Error("network disabled in tests");
  }

  async downloadCover(): Promise<never> {
    throw new Error("network disabled in tests");
  }
}

interface TestEnv {
  root: string;
  config: ServerConfig;
  deps: AppRouterDeps;
  handler: (req: Request) => Promise<Response>;
  mockAuth: MockAuth;
  mockClient: MockClient;
  scheduler: SyncScheduler;
  syncEngine: SyncEngine;
  close: () => Promise<void>;
}

async function createEnv(
  root: string,
  opts: { webFixture?: boolean; webDist?: boolean } = {},
): Promise<TestEnv> {
  const dataRoot = join(root, "NovelStore");
  const cacheDir = join(dataRoot, ".cache");
  const runtimeDir = join(root, "runtime");
  const webDistDir = join(root, "dist", "web");
  await Deno.mkdir(join(webDistDir, "assets"), { recursive: true });
  if (opts.webDist !== false) {
    await Deno.writeTextFile(join(webDistDir, "index.html"), INDEX_HTML);
  }
  const config = loadServerConfig({
    dataRoot,
    cacheDir,
    runtimeDir,
    webDistDir,
    host: "127.0.0.1",
    port: 8787,
    envFilePath: join(root, ".env.nonexistent"),
  });
  const store = new NovelStore({ dataRoot, cacheDir });
  await store.ensureInitialized();
  if (opts.webFixture !== false) {
    await seedWebFixture(store, dataRoot);
  }
  const libraryDb = new LibraryDb(cacheDir);
  const searchDb = new SearchDb(cacheDir);
  const events = new SseEventHub();
  const rebuilder = new LibraryRebuilder({
    store,
    libraryDb,
    searchDb,
    eventHub: events,
  });
  await rebuilder.startupBoot();
  await rebuilder.waitForPhase2();
  const mockAuth = new MockAuth();
  const mockClient = new MockClient();
  const importer = new LocalImportService({ store, libraryDb, searchDb });
  const syncEngine = new SyncEngine({
    store,
    libraryDb,
    searchDb,
    auth: mockAuth,
    client: mockClient,
    events,
  });
  await syncEngine.initHistory();
  const scheduler = new SyncScheduler({
    store,
    engine: syncEngine,
    events,
  });
  await scheduler.start();
  const deps: AppRouterDeps = {
    config,
    store,
    libraryDb,
    searchDb,
    rebuilder,
    auth: mockAuth,
    client: mockClient,
    importer,
    syncEngine,
    scheduler,
    events,
  };
  const handler = createAppHandler(deps);
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    scheduler.stop();
    try {
      syncEngine.cancel();
    } catch {
      // Ignore.
    }
    try {
      await syncEngine.waitForIdle();
    } catch {
      // Ignore.
    }
    try {
      await rebuilder.waitForPhase2();
    } catch {
      // Ignore.
    }
    try {
      libraryDb.close();
    } catch {
      // Ignore.
    }
    try {
      searchDb.close();
    } catch {
      // Ignore.
    }
  };
  return {
    root,
    config,
    deps,
    handler,
    mockAuth,
    mockClient,
    scheduler,
    syncEngine,
    close,
  };
}

async function withEnv(
  fn: (env: TestEnv) => Promise<void>,
  opts: { webFixture?: boolean; webDist?: boolean } = {},
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "novel-http-test-" });
  let env: TestEnv | null = null;
  try {
    env = await createEnv(root, opts);
    await fn(env);
  } finally {
    if (env) await env.close();
    try {
      await Deno.remove(root, { recursive: true });
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Books
// ---------------------------------------------------------------------------

Deno.test("HTTP API: books list/detail/patch/delete, encoded keys, JSON 404", async () => {
  await withEnv(async (env) => {
    let res = await env.handler(new Request("http://localhost/api/books"));
    assert.equal(res.status, 200);
    const list = await res.json() as LibraryListResponse;
    assert.ok(list.items.some((item) => item.bookKey === WEB_KEY));
    assert.equal(list.total, list.items.length);
    assert.equal(list.folders.length, 0);

    const encoded = encodeURIComponent(WEB_KEY);
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`),
    );
    assert.equal(res.status, 200);
    const detail = await res.json() as BookDetailDto;
    assert.equal(detail.bookKey, WEB_KEY);
    assert.equal(detail.title, "魔法物语");
    assert.equal(detail.introduction, "中文简介");
    assert.equal(detail.introductionJp, "日本語の紹介");
    assert.deepEqual(detail.keywords, ["魔法"]);
    assert.equal(detail.webToc?.length, 3);
    assert.equal(detail.webToc?.[0].isHeading, true);
    assert.equal(detail.webToc?.[1].sectionIndex, 0);
    assert.equal(detail.contentRevision.length > 0, true);
    assert.equal(detail.progress, null);

    res = await env.handler(
      new Request("http://localhost/api/books/%E0%A4%A"),
    );
    assert.equal(res.status, 400);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "INVALID_PARAM",
    );

    res = await env.handler(
      jsonRequest("PATCH", `/api/books/${encoded}`, { title: "新标题" }),
    );
    assert.equal(res.status, 200);
    const patched = await res.json() as BookSummaryDto;
    assert.equal(patched.title, "新标题");

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`),
    );
    const detail2 = await res.json() as BookDetailDto;
    assert.equal(detail2.title, "新标题");

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: "{bad json",
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "INVALID_JSON",
    );

    res = await env.handler(
      new Request(`http://localhost/api/books/${encodeURIComponent("local:nope")}`),
    );
    assert.equal(res.status, 404);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "BOOK_NOT_FOUND",
    );

    res = await env.handler(new Request("http://localhost/api/unknown/path"));
    assert.equal(res.status, 404);
    assert.ok(
      (res.headers.get("content-type") ?? "").includes("application/json"),
    );
    const unknownRaw = await res.text();
    const unknown = JSON.parse(unknownRaw) as ApiErrorEnvelope;
    assert.equal(unknown.error.code, "NOT_FOUND");
    assert.ok(!unknownRaw.includes("<html"));

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`, {
        method: "DELETE",
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { deleted: true, bookKey: WEB_KEY });
    assert.equal(env.deps.libraryDb.getBookRow(WEB_KEY), null);

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`),
    );
    assert.equal(res.status, 404);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "BOOK_NOT_FOUND",
    );
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`, {
        method: "DELETE",
      }),
    );
    assert.equal(res.status, 404);
  });
});

// ---------------------------------------------------------------------------
// 2. Manifest & chapter self-healing
// ---------------------------------------------------------------------------

Deno.test("HTTP API: manifest and chapter fast path with self-healing rescan", async () => {
  await withEnv(async (env) => {
    const encoded = encodeURIComponent(WEB_KEY);
    let res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/manifest`),
    );
    assert.equal(res.status, 200);
    const manifest = await res.json() as ReaderManifestDto;
    assert.equal(manifest.bookKey, WEB_KEY);
    assert.equal(manifest.kind, "web");
    assert.equal(manifest.readerType, "chapter-jsonl");
    assert.equal(manifest.sections?.length, 2);
    assert.deepEqual(manifest.sections?.map((s) => s.sectionIndex), [0, 1]);
    assert.equal(manifest.sections?.[0].chapterId, "c1");
    assert.ok((manifest.sections?.[0].size ?? 0) >= 256);
    assert.equal(manifest.sections?.[0].hasGpt, true);
    assert.equal(manifest.sections?.[0].hasSakura, true);
    assert.equal(manifest.progress, null);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/chapter?sectionIndex=0`,
      ),
    );
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.equal(res.headers.get("cache-control"), "private, max-age=60");
    const ch1 = await res.json() as ChapterJsonlRecord;
    assert.equal(ch1.chapterId, "c1");
    assert.deepEqual(ch1.paragraphs, ["魔法少女の物語が始まる。"]);
    assert.deepEqual(ch1.gptParagraphs, ["魔法少女的故事开始了。"]);

    const beforeBlob = env.deps.libraryDb.getWebChapterBlob(WEB_KEY, "c2");
    assert.ok(beforeBlob);

    const changedRecords = [
      makeChapterRecord(0, "c1", {
        paragraphs: ["変更された第一話のとても長い本文です。".repeat(5)],
        gptParagraphs: ["修改后的第一章。"],
        sakuraParagraphs: null,
      }),
      makeChapterRecord(1, "c2", {
        titleJp: "新第二話",
        paragraphs: ["変更された第二話の本文。"],
        gptParagraphs: null,
        sakuraParagraphs: null,
      }),
    ];
    await writeJsonlAtomic(
      env.deps.store.dataRoot,
      webPackPath(
        env.deps.store.dataRoot,
        WEB_PROVIDER,
        WEB_NOVEL,
        0,
      ),
      changedRecords,
    );

    // c2 offsets are now stale (c1 grew) -> self-healing rescan updates DB.
    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/chapter?sectionIndex=1`,
      ),
    );
    assert.equal(res.status, 200);
    const ch2 = await res.json() as ChapterJsonlRecord;
    assert.equal(ch2.chapterId, "c2");
    assert.deepEqual(ch2.paragraphs, ["変更された第二話の本文。"]);
    assert.equal(ch2.titleJp, "新第二話");
    const afterBlob = env.deps.libraryDb.getWebChapterBlob(WEB_KEY, "c2");
    assert.ok(afterBlob);
    assert.notEqual(afterBlob.byteLength, beforeBlob!.byteLength);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/chapter?chapterId=c1`,
      ),
    );
    assert.equal(res.status, 200);
    const ch1b = await res.json() as ChapterJsonlRecord;
    assert.equal(ch1b.chapterId, "c1");
    assert.ok(ch1b.paragraphs[0].startsWith("変更された第一話"));
    assert.deepEqual(ch1b.gptParagraphs, ["修改后的第一章。"]);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/chapter?chapterId=missing`,
      ),
    );
    assert.equal(res.status, 404);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "CHAPTER_NOT_FOUND",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. EPUB Range streaming
// ---------------------------------------------------------------------------

Deno.test("HTTP API: EPUB Range streaming, HEAD, ETag, and cover", async () => {
  await withEnv(async (env) => {
    const { summary, epubBytes } = await importEpubViaApi(env.handler);
    const bookKey = summary.bookKey;
    const encoded = encodeURIComponent(bookKey);
    const total = epubBytes.byteLength;
    assert.ok(total > 100);

    let res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/manifest`),
    );
    assert.equal(res.status, 200);
    const manifest = await res.json() as ReaderManifestDto;
    assert.equal(manifest.kind, "local");
    assert.equal(manifest.readerType, "epub");
    assert.ok(
      manifest.epubUrl?.startsWith(
        `/api/books/${encoded}/epub?rev=`,
      ),
    );

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}`),
    );
    const detail = await res.json() as BookDetailDto;
    assert.equal(detail.localMeta?.format, "epub");
    assert.ok((detail.localMeta?.toc.length ?? 0) >= 2);
    assert.equal(detail.localMeta?.toc[0].title, "第一章 魔法");

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub?rev=1`),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal(res.headers.get("content-type"), "application/epub+zip");
    assert.equal(res.headers.get("content-length"), String(total));
    assert.equal(
      res.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.ok(res.headers.get("etag"));
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), epubBytes);

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, max-age=60");
    await res.body?.cancel();

    // bytes=0-0
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: "bytes=0-0" },
      }),
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 0-0/${total}`);
    assert.equal(res.headers.get("content-length"), "1");
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    const firstByte = new Uint8Array(await res.arrayBuffer());
    assert.deepEqual(Array.from(firstByte), [epubBytes[0]]);

    // mid-file range
    const start = 10;
    const end = 19;
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: `bytes=${start}-${end}` },
      }),
    );
    assert.equal(res.status, 206);
    assert.equal(
      res.headers.get("content-range"),
      `bytes ${start}-${end}/${total}`,
    );
    assert.equal(res.headers.get("content-length"), String(end - start + 1));
    assert.deepEqual(
      new Uint8Array(await res.arrayBuffer()),
      epubBytes.slice(start, end + 1),
    );

    // open-ended range
    const openStart = total - 5;
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: `bytes=${openStart}-` },
      }),
    );
    assert.equal(res.status, 206);
    assert.equal(
      res.headers.get("content-range"),
      `bytes ${openStart}-${total - 1}/${total}`,
    );
    assert.deepEqual(
      new Uint8Array(await res.arrayBuffer()),
      epubBytes.slice(openStart),
    );

    // suffix range
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: "bytes=-4" },
      }),
    );
    assert.equal(res.status, 206);
    assert.equal(
      res.headers.get("content-range"),
      `bytes ${total - 4}-${total - 1}/${total}`,
    );
    assert.deepEqual(
      new Uint8Array(await res.arrayBuffer()),
      epubBytes.slice(total - 4),
    );

    // unsatisfiable range
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: `bytes=${total}-${total + 10}` },
      }),
    );
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), `bytes */${total}`);
    await res.body?.cancel();

    // malformed range
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        headers: { Range: "bytes=oops" },
      }),
    );
    assert.equal(res.status, 416);
    assert.equal(res.headers.get("content-range"), `bytes */${total}`);
    await res.body?.cancel();

    // HEAD full
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        method: "HEAD",
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-length"), String(total));
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.equal((await res.arrayBuffer()).byteLength, 0);

    // HEAD range
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/epub`, {
        method: "HEAD",
        headers: { Range: "bytes=0-0" },
      }),
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 0-0/${total}`);
    assert.equal(res.headers.get("content-length"), "1");
    assert.equal((await res.arrayBuffer()).byteLength, 0);

    // cover + If-None-Match 304
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/cover`),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    const coverEtag = res.headers.get("etag");
    assert.ok(coverEtag);
    assert.deepEqual(
      new Uint8Array(await res.arrayBuffer()),
      EPUB_PNG_COVER_BYTES,
    );
    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/cover`, {
        headers: { "If-None-Match": coverEtag! },
      }),
    );
    assert.equal(res.status, 304);
    await res.body?.cancel();
  });
});

// ---------------------------------------------------------------------------
// 4. Progress & in-book search
// ---------------------------------------------------------------------------

Deno.test("HTTP API: reading progress and in-book search", async () => {
  await withEnv(async (env) => {
    const encoded = encodeURIComponent(WEB_KEY);
    let res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/progress`),
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "null");

    res = await env.handler(
      jsonRequest("PUT", `/api/books/${encoded}/progress`, {
        sectionIndex: 1,
        chapterId: "c2",
        fraction: 1.5,
        displayLabel: "第二章 魔王",
      }),
    );
    assert.equal(res.status, 200);
    const progress = await res.json() as ReadingProgress;
    assert.equal(progress.schemaVersion, 1);
    assert.equal(progress.bookKey, WEB_KEY);
    assert.equal(progress.source, "local");
    assert.equal(progress.sectionIndex, 1);
    assert.equal(progress.chapterId, "c2");
    assert.equal(progress.fraction, 1);
    assert.equal(progress.displayLabel, "第二章 魔王");
    assert.ok(progress.lastReadAt.length > 0);
    assert.ok(progress.updatedAt.length > 0);

    res = await env.handler(
      new Request(`http://localhost/api/books/${encoded}/progress`),
    );
    const fetched = await res.json() as ReadingProgress;
    assert.equal(fetched.bookKey, WEB_KEY);
    assert.equal(fetched.fraction, 1);
    const tracked = env.deps.libraryDb.getAllTrackedFiles();
    assert.ok(
      [...tracked.values()].some((entry) =>
        entry.kind === "progress" && entry.bookKey === WEB_KEY
      ),
    );

    res = await env.handler(
      jsonRequest(
        "PUT",
        `/api/books/${encodeURIComponent("local:nope")}/progress`,
        { fraction: 0.2 },
      ),
    );
    assert.equal(res.status, 404);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "BOOK_NOT_FOUND",
    );

    env.deps.searchDb.invalidateBook(WEB_KEY);
    res = await env.handler(
      jsonRequest("POST", `/api/books/${encoded}/search/warmup`),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { bookKey: WEB_KEY, indexed: true });

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/search?q=${
          encodeURIComponent("魔法")
        }&lang=all&limit=50`,
      ),
    );
    assert.equal(res.status, 200);
    const search = await res.json() as InBookSearchResponse;
    assert.equal(search.indexed, true);
    assert.equal(search.query, "魔法");
    assert.ok(search.totalHits >= 3);
    assert.ok(search.groups.length >= 1);
    assert.equal(search.groups[0].sectionIndex, 0);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/search?q=${
          encodeURIComponent("魔法")
        }&limit=0`,
      ),
    );
    const limited = await res.json() as InBookSearchResponse;
    assert.equal(limited.totalHits, 1);
    assert.equal(limited.truncated, true);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${encoded}/search?q=${
          encodeURIComponent("故事")
        }&lang=gpt`,
      ),
    );
    const gptSearch = await res.json() as InBookSearchResponse;
    assert.ok(gptSearch.totalHits >= 1);
    assert.ok(
      gptSearch.groups.every((group) =>
        group.hits.every((hit) => hit.lang === "gpt")
      ),
    );

    res = await env.handler(
      jsonRequest(
        "POST",
        `/api/books/${encodeURIComponent("local:nope")}/search/warmup`,
      ),
    );
    assert.equal(res.status, 404);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "BOOK_NOT_FOUND",
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Folders & local import
// ---------------------------------------------------------------------------

Deno.test("HTTP API: folders CRUD and two-step local import", async () => {
  await withEnv(async (env) => {
    let res = await env.handler(new Request("http://localhost/api/folders"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { folders: [] });

    res = await env.handler(
      jsonRequest("POST", "/api/folders", { title: "收藏" }),
    );
    assert.equal(res.status, 201);
    const folder = await res.json() as FolderDefinition;
    assert.equal(folder.title, "收藏");
    assert.ok(folder.id.length > 0);

    res = await env.handler(
      jsonRequest("POST", "/api/folders", { title: "   " }),
    );
    assert.equal(res.status, 400);

    const folderEnc = encodeURIComponent(folder.id);
    res = await env.handler(
      jsonRequest("PATCH", `/api/folders/${folderEnc}`, { title: "新收藏" }),
    );
    assert.equal(res.status, 200);
    const renamed = await res.json() as FolderDefinition;
    assert.equal(renamed.id, folder.id);
    assert.equal(renamed.title, "新收藏");

    res = await env.handler(
      jsonRequest("PATCH", `/api/books/${encodeURIComponent(WEB_KEY)}`, {
        folders: [folder.id],
      }),
    );
    assert.equal(res.status, 200);

    res = await env.handler(new Request("http://localhost/api/folders"));
    const foldersResp = await res.json() as {
      folders: (FolderDefinition & { count: number })[];
    };
    assert.equal(foldersResp.folders.length, 1);
    assert.equal(foldersResp.folders[0].count, 1);

    res = await env.handler(
      new Request(
        `http://localhost/api/books?folderId=${encodeURIComponent(folder.id)}`,
      ),
    );
    const filtered = await res.json() as LibraryListResponse;
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].bookKey, WEB_KEY);

    res = await env.handler(
      new Request(`http://localhost/api/folders/${encodeURIComponent("missing")}`, {
        method: "DELETE",
      }),
    );
    assert.equal(res.status, 404);

    res = await env.handler(
      new Request(`http://localhost/api/folders/${folderEnc}`, {
        method: "DELETE",
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      deleted: true,
      folderId: folder.id,
    });

    // TXT multipart preview
    const txt = "第一章 初见\n这是第一章的正文内容。\n第二章 再会\n这是第二章的正文内容。";
    const form = new FormData();
    form.append("file", new File([txt], "测试小说.txt", { type: "text/plain" }));
    res = await env.handler(
      new Request("http://localhost/api/import/preview", {
        method: "POST",
        body: form,
      }),
    );
    assert.equal(res.status, 200);
    const preview = await res.json() as ImportPreviewResponse;
    assert.equal(preview.format, "txt");
    assert.equal(preview.originalFilename, "测试小说.txt");
    assert.ok(preview.txt);
    assert.equal(preview.txt!.chapterCount, 2);

    // JSON repreview
    res = await env.handler(
      jsonRequest("POST", "/api/import/preview", {
        importToken: preview.importToken,
        splitPreset: "auto",
      }),
    );
    assert.equal(res.status, 200);
    const repreview = await res.json() as ImportPreviewResponse;
    assert.equal(repreview.importToken, preview.importToken);
    assert.equal(repreview.format, "txt");

    // Commit
    res = await env.handler(
      jsonRequest("POST", "/api/import/commit", {
        importToken: repreview.importToken,
        title: "测试小说",
        authors: ["作者甲"],
        tags: ["测试"],
      }),
    );
    assert.equal(res.status, 201);
    const book = await res.json() as BookSummaryDto;
    assert.equal(book.kind, "local");
    assert.equal(book.localFormat, "txt");
    assert.equal(book.title, "测试小说");
    assert.deepEqual(book.authors, ["作者甲"]);

    const localEnc = encodeURIComponent(book.bookKey);
    res = await env.handler(
      new Request(`http://localhost/api/books/${localEnc}/manifest`),
    );
    assert.equal(res.status, 200);
    const manifest = await res.json() as ReaderManifestDto;
    assert.equal(manifest.readerType, "chapter-jsonl");
    assert.equal(manifest.kind, "local");
    assert.equal(manifest.sections?.length, 2);

    res = await env.handler(
      new Request(
        `http://localhost/api/books/${localEnc}/chapter?sectionIndex=0`,
      ),
    );
    assert.equal(res.status, 200);
    const chapter = await res.json() as ChapterJsonlRecord;
    assert.equal(chapter.chapterId, "ch-0001");
    assert.ok(
      chapter.paragraphs.some((paragraph) =>
        paragraph.includes("第一章的正文内容")
      ),
    );

    res = await env.handler(
      jsonRequest("PATCH", `/api/books/${localEnc}`, {
        title: "改名小说",
        tags: ["新标签"],
      }),
    );
    assert.equal(res.status, 200);
    const patchedLocal = await res.json() as BookSummaryDto;
    assert.equal(patchedLocal.title, "改名小说");
  });
});

// ---------------------------------------------------------------------------
// 6. Fonts, prefs, settings
// ---------------------------------------------------------------------------

Deno.test("HTTP API: fonts, prefs LWW, settings hot reconfiguration", async () => {
  await withEnv(async (env) => {
    let res = await env.handler(new Request("http://localhost/api/fonts"));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { fonts: [], skipped: [] });

    const fontBytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3, 4, 5]);
    const fontForm = new FormData();
    fontForm.append(
      "file",
      new File([asBlobPart(fontBytes)], "测试字体.woff2", {
        type: "font/woff2",
      }),
    );
    res = await env.handler(
      new Request("http://localhost/api/fonts", {
        method: "POST",
        body: fontForm,
      }),
    );
    assert.equal(res.status, 201);
    const font = await res.json() as FontInfo;
    assert.equal(font.format, "woff2");
    assert.equal(font.filename, "测试字体.woff2");
    assert.equal(font.sizeBytes, fontBytes.byteLength);

    const fontEnc = encodeURIComponent(font.id);
    res = await env.handler(
      new Request(`http://localhost/api/fonts/${fontEnc}`),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(
      res.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(res.headers.get("etag"), `"${font.etag}"`);
    assert.equal(res.headers.get("content-type"), "font/woff2");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), fontBytes);

    res = await env.handler(
      new Request(`http://localhost/api/fonts/${fontEnc}`, {
        headers: { "If-None-Match": `"${font.etag}"` },
      }),
    );
    assert.equal(res.status, 304);
    await res.body?.cancel();

    res = await env.handler(
      new Request(`http://localhost/api/fonts/${fontEnc}`, {
        method: "HEAD",
      }),
    );
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, 0);

    res = await env.handler(new Request("http://localhost/api/fonts"));
    const listed = await res.json() as FontsListResponse;
    assert.equal(listed.fonts.length, 1);
    assert.equal(listed.fonts[0].id, font.id);

    res = await env.handler(
      new Request(`http://localhost/api/fonts/${fontEnc}`, {
        method: "DELETE",
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { deleted: true, fontId: font.id });
    res = await env.handler(
      new Request(`http://localhost/api/fonts/${fontEnc}`),
    );
    assert.equal(res.status, 404);

    const emptyForm = new FormData();
    res = await env.handler(
      new Request("http://localhost/api/fonts", {
        method: "POST",
        body: emptyForm,
      }),
    );
    assert.equal(res.status, 400);

    // Prefs LWW
    res = await env.handler(new Request("http://localhost/api/prefs"));
    assert.equal(res.status, 200);
    const prefs0 = await res.json() as PrefsGetResponse;
    assert.equal(prefs0.readerPrefsUpdatedAt, 0);
    assert.equal(prefs0.readerPrefs.theme, DEFAULT_READER_PREFS.theme);

    res = await env.handler(
      jsonRequest("PUT", "/api/prefs", {
        readerPrefs: {
          ...DEFAULT_READER_PREFS,
          theme: "slate-dark",
          fontSize: 99,
        },
        readerPrefsUpdatedAt: 2000,
      }),
    );
    assert.equal(res.status, 200);
    const prefs1 = await res.json() as PrefsGetResponse;
    assert.equal(prefs1.readerPrefsUpdatedAt, 2000);
    assert.equal(prefs1.readerPrefs.theme, "slate-dark");
    assert.equal(prefs1.readerPrefs.fontSize, 28);

    res = await env.handler(
      jsonRequest("PUT", "/api/prefs", {
        readerPrefs: { ...DEFAULT_READER_PREFS, theme: "warm-paper" },
        readerPrefsUpdatedAt: 1000,
      }),
    );
    assert.equal(res.status, 200);
    const prefs2 = await res.json() as PrefsGetResponse;
    assert.equal(prefs2.readerPrefsUpdatedAt, 2000);
    assert.equal(prefs2.readerPrefs.theme, "slate-dark");

    // Settings hot reconfigure
    res = await env.handler(new Request("http://localhost/api/settings"));
    assert.equal(res.status, 200);
    const settings0 = await res.json() as AppSettingsDiskState;
    assert.equal(settings0.schemaVersion, 1);

    const limitCalls: RateLimitSync[] = [];
    const reconfigureCalls: SyncSettings[] = [];
    const origUpdate = env.mockClient.updateRateLimits.bind(env.mockClient);
    env.mockClient.updateRateLimits = (sync: RateLimitSync) => {
      limitCalls.push({ ...sync });
      origUpdate(sync);
    };
    const origReconfigure = env.scheduler.reconfigure.bind(env.scheduler);
    env.scheduler.reconfigure = async (settings: SyncSettings) => {
      reconfigureCalls.push(settings);
      await origReconfigure(settings);
    };

    const newSync: SyncSettings = {
      autoSyncEnabled: true,
      autoSyncIntervalHours: 6,
      jsonConcurrency: 3,
      jsonRps: 3.5,
      wenkuCooldownMs: 2500,
    };
    res = await env.handler(
      jsonRequest("PUT", "/api/settings", {
        sync: newSync,
        ui: { libraryView: "grid", defaultSort: "title" },
      }),
    );
    assert.equal(res.status, 200);
    const updated = await res.json() as AppSettingsDiskState;
    assert.deepEqual(updated.sync, newSync);
    assert.equal(updated.ui.libraryView, "grid");
    assert.equal(updated.ui.defaultSort, "title");
    assert.equal(limitCalls.length, 1);
    assert.deepEqual(limitCalls[0], newSync);
    assert.equal(reconfigureCalls.length, 1);
    assert.deepEqual(reconfigureCalls[0], newSync);

    res = await env.handler(new Request("http://localhost/api/settings"));
    const settingsAfter = await res.json() as AppSettingsDiskState;
    assert.deepEqual(settingsAfter.sync, newSync);
    assert.equal(settingsAfter.ui.libraryView, "grid");
  });
});

// ---------------------------------------------------------------------------
// 7. SSE, SPA, auth, sync, system/admin
// ---------------------------------------------------------------------------

Deno.test("HTTP API: SSE snapshot, static SPA strict CSP, auth/sync/system", async () => {
  await withEnv(async (env) => {
    const controller = new AbortController();
    const sseRes = await env.handler(
      new Request("http://localhost/api/events", {
        signal: controller.signal,
      }),
    );
    assert.equal(sseRes.status, 200);
    assert.ok(
      (sseRes.headers.get("content-type") ?? "").includes("text/event-stream"),
    );
    const reader = sseRes.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const chunk = new TextDecoder().decode(first.value);
    assert.ok(chunk.startsWith("data: "));
    const snapshot = JSON.parse(
      chunk.slice("data: ".length).trim(),
    ) as ServerSseEvent;
    assert.equal(snapshot.type, "system.snapshot");
    if (snapshot.type === "system.snapshot") {
      assert.equal(snapshot.auth.state, "authenticated");
      assert.ok(Array.isArray(snapshot.sync.recentLogs));
      assert.equal(snapshot.rebuild.state, "ready");
    }
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation errors after abort.
    }

    // Static index
    let res = await env.handler(new Request("http://localhost/"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.equal(csp, STRICT_HTML_CSP);
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp));
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(await res.text(), INDEX_HTML);

    // SPA route fallback
    res = await env.handler(
      new Request("http://localhost/books/web:syosetu:n1"),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-security-policy"), STRICT_HTML_CSP);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(await res.text(), INDEX_HTML);

    // Asset immutable cache + MIME
    await Deno.writeTextFile(
      join(env.config.webDistDir, "assets", "app.js"),
      "console.log(1);",
    );
    res = await env.handler(new Request("http://localhost/assets/app.js"));
    assert.equal(res.status, 200);
    assert.ok(
      (res.headers.get("content-type") ?? "").startsWith("text/javascript"),
    );
    assert.equal(
      res.headers.get("cache-control"),
      "public, max-age=31536000, immutable",
    );
    assert.equal(await res.text(), "console.log(1);");

    // Path traversal rejected
    res = await env.handler(
      new Request("http://localhost/..%2fsecret.txt"),
    );
    assert.equal(res.status, 400);

    // Dev mode without built index
    const emptyDist = join(env.root, "empty-dist");
    await Deno.mkdir(emptyDist, { recursive: true });
    const devHandler = createAppHandler({
      ...env.deps,
      config: { ...env.config, webDistDir: emptyDist },
    });
    res = await devHandler(new Request("http://localhost/"));
    assert.equal(res.status, 404);
    assert.ok(
      (res.headers.get("content-type") ?? "").includes("text/plain"),
    );
    const devText = await res.text();
    assert.ok(devText.includes("deno task build"));
    assert.ok(devText.includes("deno task dev"));

    // Auth endpoints
    res = await env.handler(new Request("http://localhost/api/auth/status"));
    assert.equal(res.status, 200);
    const authStatus = await res.json() as AuthStatusDto;
    assert.equal(authStatus.state, "authenticated");
    res = await env.handler(
      new Request("http://localhost/api/auth/reload", { method: "POST" }),
    );
    assert.equal(res.status, 200);
    assert.equal(env.mockAuth.reloadCalls, 1);

    // Sync endpoints
    res = await env.handler(new Request("http://localhost/api/sync/status"));
    assert.equal(res.status, 200);
    const syncStatus = await res.json() as SyncStateSnapshotDto;
    assert.ok(syncStatus.schedule.enabled);

    res = await env.handler(
      new Request("http://localhost/api/sync/pause", { method: "POST" }),
    );
    assert.deepEqual(await res.json(), { ok: false });
    res = await env.handler(
      new Request("http://localhost/api/sync/resume", { method: "POST" }),
    );
    assert.deepEqual(await res.json(), { ok: false });
    res = await env.handler(
      new Request("http://localhost/api/sync/cancel", { method: "POST" }),
    );
    assert.deepEqual(await res.json(), { ok: false });

    res = await env.handler(
      jsonRequest("POST", "/api/sync/trigger", {
        scope: "full",
        mode: "delta",
      }),
    );
    assert.equal(res.status, 202);
    const trigger = await res.json() as { status: string; jobId: string };
    assert.ok(["started", "queued", "coalesced"].includes(trigger.status));
    await env.syncEngine.waitForIdle();

    res = await env.handler(
      jsonRequest("POST", "/api/sync/trigger", {
        scope: "book",
        bookKey: "local:abc",
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(
      (await res.json() as ApiErrorEnvelope).error.code,
      "LOCAL_BOOK_NOT_SYNCABLE",
    );

    // System info + admin
    res = await env.handler(
      new Request("http://localhost/api/system/info"),
    );
    assert.equal(res.status, 200);
    const info = await res.json() as SystemInfoDto;
    assert.equal(info.dataRoot, env.config.dataRoot);
    assert.equal(info.cacheDir, env.config.cacheDir);
    assert.ok(info.storeId.length > 0);
    assert.equal(info.booksCount.total, 1);
    assert.ok(info.cacheSizes.libraryDbBytes > 0);
    assert.ok(info.cacheSizes.searchDbBytes >= 0);
    assert.equal(typeof info.cacheSizes.thumbsBytes, "number");
    assert.equal(info.rebuild.state, "ready");

    res = await env.handler(
      new Request("http://localhost/api/admin/reconcile", {
        method: "POST",
      }),
    );
    assert.equal(res.status, 200);
    const reconciled = await res.json() as {
      added: number;
      updated: number;
      removed: number;
    };
    assert.equal(reconciled.added, 0);
    assert.equal(reconciled.updated, 0);
    assert.equal(reconciled.removed, 0);

    res = await env.handler(
      new Request("http://localhost/api/admin/rebuild", { method: "POST" }),
    );
    assert.equal(res.status, 202);
    const rebuild = await res.json() as {
      started: boolean;
      rebuild: { state: string };
    };
    assert.equal(rebuild.started, true);
    assert.ok(
      ["phase1", "phase2", "ready", "reconciling"].includes(
        rebuild.rebuild.state,
      ),
    );
    await env.deps.rebuilder.waitForPhase2();
  });
});
