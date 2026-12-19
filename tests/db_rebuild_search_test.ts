// Tests for library.db cold rebuild, search.db lazy indexing/search, and SSE hub.

import assert from "node:assert/strict";
import { join } from "@std/path";
import { strToU8, zipSync } from "fflate";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import { computePrimaryUtf8Bytes } from "@shared/jsonl.ts";
import type {
  FolderDefinition,
  LocalBookDiskMeta,
  ReadingProgress,
  StoreManifest,
  TxtSplitConfig,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
  WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import {
  makeLocalBookKey,
  makeWebBookKey,
  makeWenkuBookKey,
} from "@shared/models.ts";
import type { ServerSseEvent } from "@shared/sse.ts";
import {
  atomicWriteBytes,
  ensureDir,
  sha256Hex,
} from "../server/storage/fs_atomic.ts";
import {
  readJsonlWithOffsets,
  writeJsonlAtomic,
  type JsonlLineIndex,
} from "../server/storage/jsonl.ts";
import {
  localBookDir,
  localChaptersJsonlPath,
  localMetaPath,
  webBookDir,
  webPackPath,
  wenkuBookDir,
  wenkuMetaPath,
  wenkuVolumeCoverPath,
  wenkuVolumeFilePath,
  wenkuVolumeMetaPath,
  wenkuVolumesDir,
  toRelPath,
} from "../server/storage/paths.ts";
import { NovelStore } from "../server/storage/store.ts";
import {
  computeTxtFingerprint,
  splitTxtChapters,
  txtChaptersToJsonlRecords,
} from "../server/import/txt_parser.ts";
import { LibraryDb } from "../server/db/library_db.ts";
import { SearchDb } from "../server/db/search_db.ts";
import { LibraryRebuilder } from "../server/db/rebuilder.ts";
import { SseEventHub } from "../server/sync/event_hub.ts";

const encoder = new TextEncoder();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "novel-db-test-" });
  try {
    await fn(dir);
  } finally {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

function makeRecord(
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

function buildPlanAEpub(novelId: string, volumeId: string): Uint8Array {
  const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${volumeId}</dc:identifier>
    <dc:title>魔法の巻</dc:title>
    <dc:language>ja</dc:language>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
  </spine>
</package>`;

  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${volumeId}"/></head>
  <docTitle><text>魔法の巻</text></docTitle>
  <navMap>
    <navPoint id="np-1" playOrder="1">
      <navLabel><text>第一話 魔法</text></navLabel>
      <content src="Text/ch1.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`;

  const ch1 = `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">
<head><title>第一話 魔法</title></head>
<body>
  <div class="nl-pair" id="p0" data-p="0" data-langs="jp gpt sakura">
    <p class="nl-line nl-jp" data-lang="jp" xml:lang="ja"><ruby>魔法<rt>まほう</rt></ruby>少女の物語。</p>
    <p class="nl-line nl-gpt" data-lang="gpt" xml:lang="zh-CN">魔法少女的故事。</p>
    <p class="nl-line nl-sakura" data-lang="sakura" xml:lang="zh-CN">魔法少女物语。</p>
  </div>
  <div class="nl-pair" id="p1" data-p="1" data-langs="jp gpt">
    <p class="nl-line nl-jp" data-lang="jp" xml:lang="ja"><ruby>魔王<rt>まおう</rt></ruby>が来た。</p>
    <p class="nl-line nl-gpt" data-lang="gpt" xml:lang="zh-CN">魔王来了。</p>
  </div>
  <p class="plain-line">素のプレーンテキスト。</p>
</body>
</html>`;

  const mergeManifest = JSON.stringify({
    schemaVersion: 1,
    novelId,
    volumeId,
    mergedAt: "2026-02-01T00:00:00.000Z",
    mergeRev: 1,
    counts: { total: 2, gpt: 2, sakura: 1 },
    chapters: {},
  });

  const files: Record<string, Uint8Array> = {
    "mimetype": strToU8("application/epub+zip"),
    "META-INF/container.xml": strToU8(container),
    "META-INF/novelia-merge.json": strToU8(mergeManifest),
    "OEBPS/content.opf": strToU8(opf),
    "OEBPS/toc.ncx": strToU8(ncx),
    "OEBPS/Text/ch1.xhtml": strToU8(ch1),
  };
  return zipSync(files, { level: 6 });
}

interface Fixture {
  dataRoot: string;
  cacheDir: string;
  store: NovelStore;
  manifest: StoreManifest;
  favFolder: FolderDefinition;
  readingFolder: FolderDefinition;
  webKey: string;
  wenkuKey: string;
  localKey: string;
  webProgress: ReadingProgress;
  wenkuProgress: ReadingProgress;
  localProgress: ReadingProgress;
  webPack0: JsonlLineIndex[];
  webPack1: JsonlLineIndex[];
  wenkuJsonlLines: JsonlLineIndex[];
  localLines: JsonlLineIndex[];
  localMeta: LocalBookDiskMeta;
  localTextSha: string;
  localOriginalChaptersBytes: Uint8Array;
  epubBytes: Uint8Array;
  webMeta: WebNovelDiskMeta;
  wenkuMeta: WenkuNovelDiskMeta;
}

async function createFixture(root: string): Promise<Fixture> {
  const dataRoot = join(root, "NovelStore");
  const cacheDir = join(dataRoot, ".cache");
  const store = new NovelStore({ dataRoot, cacheDir });
  const manifest = await store.ensureInitialized();

  const favFolder = await store.createFolder("收藏");
  const readingFolder = await store.createFolder("追更");

  // -------------------------------------------------------------------------
  // (a) Web novel: meta + 2 JSONL packs + folders + progress
  // -------------------------------------------------------------------------
  const providerId = "syosetu";
  const novelId = "n-test-1";
  const webKey = makeWebBookKey(providerId, novelId);

  const ch0 = makeRecord(0, "ch-0", {
    titleJp: "第一話 魔王",
    titleZh: "第一章 魔王",
    paragraphs: [
      "魔王が現れた。魔法少女は戦う。",
      "ASCII Test and 100%_value here.",
      "静かな夜。",
    ],
    gptParagraphs: [
      "魔王出现了。魔法少女正在战斗。",
      "ASCII 测试以及 100%_下划线。",
      "寂静的夜。",
    ],
    sakuraParagraphs: [
      "魔王现身了。魔法少女正在应战。",
      "ASCII 测试以及 100%_下划线。",
      "宁静的夜。",
    ],
  });
  const ch1 = makeRecord(1, "ch-1", {
    titleJp: "第二話 魔界",
    titleZh: "第二章 魔界",
    paragraphs: ["第二話の本文。", "遠くの城。"],
    gptParagraphs: ["第二章正文。", "远方的城堡。"],
    sakuraParagraphs: ["第二话正文。", "远方的城池。"],
  });
  const ch2 = makeRecord(2, "ch-2", {
    titleJp: "第三話 空白",
    titleZh: "第三章 空白",
    paragraphs: ["第三章の本文。", "空っぽの部屋。"],
    gptParagraphs: null,
    sakuraParagraphs: ["第三章正文。", "空房间。"],
  });

  const webPack0 = await writeJsonlAtomic(
    dataRoot,
    webPackPath(dataRoot, providerId, novelId, 0),
    [ch0, ch1],
  );
  const webPack1 = await writeJsonlAtomic(
    dataRoot,
    webPackPath(dataRoot, providerId, novelId, 1),
    [ch2],
  );

  const webMeta: WebNovelDiskMeta = {
    schemaVersion: 1,
    bookKey: webKey,
    providerId,
    novelId,
    wenkuId: null,
    titleJp: "魔法少女の物語",
    titleZh: "魔法少女的故事",
    authors: [{ name: "作者甲", link: null }, { name: "作者乙", link: null }],
    type: "连载中",
    attentions: ["注意"],
    keywords: ["魔法", "冒险"],
    introductionJp: "魔法の物語。",
    introductionZh: "魔法的故事。",
    glossary: {},
    toc: [
      { titleJp: "第一卷 序幕", chapterId: null, createAt: null },
      {
        titleJp: "第一話 魔王",
        titleZh: "第一章 魔王",
        chapterId: "ch-0",
        createAt: 1000,
      },
      {
        titleJp: "第二話 魔界",
        titleZh: "第二章 魔界",
        chapterId: "ch-1",
        createAt: 2000,
      },
      {
        titleJp: "第三話 空白",
        titleZh: "第三章 空白",
        chapterId: "ch-2",
        createAt: 3000,
      },
    ],
    chapterSeqMap: { "ch-0": 0, "ch-1": 1, "ch-2": 2 },
    nextChapterSeq: 3,
    localFolders: [favFolder.id, readingFolder.id],
    foldersHydratedAt: "2026-01-02T00:00:00.000Z",
    autoSyncEnabled: true,
    syncComplete: true,
    syncWatermark: {
      total: 3,
      jp: 3,
      gpt: 2,
      sakura: 3,
      remoteUpdateAt: Date.parse("2026-03-01T00:00:00.000Z"),
    },
    addedAt: "2026-01-01T00:00:00.000Z",
    syncedAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-02T00:00:00.000Z",
  };
  await store.writeWebMeta(webMeta);

  const webProgress: ReadingProgress = {
    schemaVersion: 1,
    bookKey: webKey,
    source: "local",
    volumeKey: null,
    volumeMergeRev: null,
    sectionIndex: 1,
    chapterId: "ch-1",
    pairIndex: 0,
    cfi: null,
    fraction: 0.42,
    displayLabel: "第 2 话 · 42%",
    lastReadAt: "2026-03-10T12:00:00.000Z",
    updatedAt: "2026-03-10T12:00:00.000Z",
    noveliaHydratedAt: null,
    noveliaLastReadChapterId: null,
  };
  await store.writeProgress(webProgress);

  // -------------------------------------------------------------------------
  // (b) Wenku novel: meta + Plan-A EPUB + JSONL volume + sidecars
  // -------------------------------------------------------------------------
  const wenkuId = "w-test-1";
  const wenkuKey = makeWenkuBookKey(wenkuId);
  const wenkuMeta: WenkuNovelDiskMeta = {
    schemaVersion: 1,
    bookKey: wenkuKey,
    wenkuId,
    title: "テスト文庫",
    titleZh: "测试文库",
    coverUrl: null,
    coverFile: "cover.png",
    authors: ["著者A"],
    artists: ["絵師B"],
    keywords: ["魔法", "ファンタジー"],
    publisher: "テスト出版",
    imprint: "テスト文庫",
    latestPublishAt: Date.parse("2026-02-15T00:00:00.000Z"),
    level: "general",
    introduction: "魔法の説明",
    webIds: [],
    glossary: {},
    bibVolumes: [
      {
        asin: "vid-epub",
        title: "第一巻 魔法",
        titleZh: "第一卷 魔法",
        coverFile: "cover.png",
      },
      { asin: "vid-jsonl", title: "第二巻 魔王", titleZh: "第二卷 魔王" },
      { asin: "vid-remote", title: "未訳巻", titleZh: "未译卷" },
    ],
    remoteVolumes: [
      {
        volumeId: "vid-epub",
        volumeKey: "vol-epub",
        total: 2,
        gpt: 2,
        sakura: 1,
        format: "epub",
        status: "ready",
      },
      {
        volumeId: "vid-jsonl",
        volumeKey: "vol-jsonl",
        total: 2,
        gpt: 1,
        sakura: 2,
        format: "jsonl",
        status: "ready",
      },
      {
        volumeId: "vid-remote",
        volumeKey: "vol-remote",
        total: 1,
        gpt: 0,
        sakura: 0,
        format: "epub",
        status: "untranslated_remote_only",
      },
    ],
    localFolders: [favFolder.id],
    foldersHydratedAt: null,
    autoSyncEnabled: true,
    addedAt: "2026-01-03T00:00:00.000Z",
    syncedAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-03T00:00:00.000Z",
  };
  await store.writeWenkuMeta(wenkuMeta);
  await atomicWriteBytes(
    dataRoot,
    join(wenkuBookDir(dataRoot, wenkuId), "cover.png"),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
  );

  const epubBytes = buildPlanAEpub(wenkuId, "vid-epub");
  const epubPath = wenkuVolumeFilePath(dataRoot, wenkuId, "vol-epub", "epub");
  await atomicWriteBytes(dataRoot, epubPath, epubBytes);
  const epubSidecar: WenkuVolumeSidecarMeta = {
    schemaVersion: 1,
    volumeId: "vid-epub",
    volumeKey: "vol-epub",
    file: "vol-epub.epub",
    format: "epub",
    planAVersion: 1,
    mergeRev: 1,
    sourceCounts: { total: 2, gpt: 2, sakura: 1 },
    includedLangs: ["jp", "gpt", "sakura"],
    fileSize: epubBytes.byteLength,
    sha256: await sha256Hex(epubBytes),
    builtAt: "2026-02-01T00:00:00.000Z",
    toc: [{ href: "OEBPS/Text/ch1.xhtml", title: "第一話 魔法" }],
  };
  await store.writeWenkuVolumeSidecar(wenkuId, epubSidecar);

  const wenkuJsonlRecords: ChapterJsonlRecord[] = [
    makeRecord(0, "0000.txt", {
      titleJp: "第一話 魔法",
      titleZh: "第一话 魔法",
      paragraphs: ["魔法の杖。", "魔王の剣。"],
      gptParagraphs: ["魔法之杖。", "魔王之剑。"],
      sakuraParagraphs: ["魔法法杖。", "魔王之剑。"],
    }),
    makeRecord(1, "0001.txt", {
      titleJp: "第二話 村",
      titleZh: "第二话 村庄",
      paragraphs: ["静かな村。", "遠い道。"],
      gptParagraphs: null,
      sakuraParagraphs: ["宁静的村庄。", "遥远的路。"],
    }),
  ];
  const jsonlPath = wenkuVolumeFilePath(dataRoot, wenkuId, "vol-jsonl", "jsonl");
  const wenkuJsonlLines = await writeJsonlAtomic(
    dataRoot,
    jsonlPath,
    wenkuJsonlRecords,
  );
  const jsonlBytes = await Deno.readFile(jsonlPath);
  const jsonlSidecar: WenkuVolumeSidecarMeta = {
    schemaVersion: 1,
    volumeId: "vid-jsonl",
    volumeKey: "vol-jsonl",
    file: "vol-jsonl.jsonl",
    format: "jsonl",
    planAVersion: 1,
    mergeRev: 2,
    sourceCounts: { total: 2, gpt: 1, sakura: 2 },
    includedLangs: ["jp", "gpt", "sakura"],
    fileSize: jsonlBytes.byteLength,
    sha256: await sha256Hex(jsonlBytes),
    builtAt: "2026-02-01T00:00:00.000Z",
    toc: [],
  };
  await store.writeWenkuVolumeSidecar(wenkuId, jsonlSidecar);

  const wenkuProgress: ReadingProgress = {
    schemaVersion: 1,
    bookKey: wenkuKey,
    source: "local",
    volumeKey: "vol-jsonl",
    volumeMergeRev: 2,
    sectionIndex: 0,
    chapterId: "0000.txt",
    pairIndex: 1,
    cfi: null,
    fraction: 0.6,
    displayLabel: "第 2 卷 · 60%",
    lastReadAt: "2026-03-11T09:00:00.000Z",
    updatedAt: "2026-03-11T09:00:00.000Z",
    noveliaHydratedAt: null,
    noveliaLastReadChapterId: null,
  };
  await store.writeProgress(wenkuProgress);

  // -------------------------------------------------------------------------
  // (c) Local TXT book: original.txt + chapters.jsonl + meta
  // -------------------------------------------------------------------------
  const localId = "loc-txt-1";
  const localKey = makeLocalBookKey(localId);
  const localText = [
    "第一章 开始",
    "第一段内容，包含魔法。",
    "第二段内容，包含 100%_以及 ASCII Text。",
    "",
    "第二章 继续",
    "第一段内容。",
    "第二段内容，魔王的传说。",
    "",
  ].join("\n");
  const localTextBytes = encoder.encode(localText);
  const localTextSha = await sha256Hex(localTextBytes);
  const localDir = localBookDir(dataRoot, localId);
  await atomicWriteBytes(
    dataRoot,
    join(localDir, "original.txt"),
    localTextBytes,
  );
  const txtConfig: TxtSplitConfig = {
    preset: "zh-standard",
    customRegex: null,
    fallbackChars: 12_000,
  };
  const localFingerprint = await computeTxtFingerprint(
    localTextSha,
    "utf-8",
    txtConfig,
  );
  const localParsedChapters = splitTxtChapters(localText, txtConfig);
  assert.equal(localParsedChapters.length, 2);
  const localUpdatedAt = "2026-01-15T00:00:00.000Z";
  const localRecords = txtChaptersToJsonlRecords(
    localParsedChapters,
    "zh",
    localUpdatedAt,
  );
  const localLines = await writeJsonlAtomic(
    dataRoot,
    localChaptersJsonlPath(dataRoot, localId),
    localRecords,
  );
  const localOriginalChaptersBytes = await Deno.readFile(
    localChaptersJsonlPath(dataRoot, localId),
  );
  const localMeta: LocalBookDiskMeta = {
    schemaVersion: 1,
    bookKey: localKey,
    localId,
    title: "本地测试小说",
    authors: ["本地作者"],
    introduction: "本地简介",
    language: "zh",
    format: "txt",
    originalFile: "original.txt",
    originalFilename: "local.txt",
    originalSha256: localTextSha,
    coverFile: null,
    detectedEncoding: "utf-8",
    encodingOverride: null,
    txtSplitConfig: txtConfig,
    chaptersFingerprint: localFingerprint,
    chapterCount: localRecords.length,
    localFolders: [favFolder.id],
    tags: ["标签一", "tag2"],
    addedAt: "2026-01-10T00:00:00.000Z",
    updatedAt: localUpdatedAt,
  };
  await store.writeLocalMeta(localMeta);

  const localProgress: ReadingProgress = {
    schemaVersion: 1,
    bookKey: localKey,
    source: "local",
    volumeKey: null,
    volumeMergeRev: null,
    sectionIndex: 0,
    chapterId: "ch-0001",
    pairIndex: 1,
    cfi: null,
    fraction: 0.25,
    displayLabel: "第 1 章 · 25%",
    lastReadAt: "2026-03-12T08:00:00.000Z",
    updatedAt: "2026-03-12T08:00:00.000Z",
    noveliaHydratedAt: null,
    noveliaLastReadChapterId: null,
  };
  await store.writeProgress(localProgress);

  return {
    dataRoot,
    cacheDir,
    store,
    manifest,
    favFolder,
    readingFolder,
    webKey,
    wenkuKey,
    localKey,
    webProgress,
    wenkuProgress,
    localProgress,
    webPack0,
    webPack1,
    wenkuJsonlLines,
    localLines,
    localMeta,
    localTextSha,
    localOriginalChaptersBytes,
    epubBytes,
    webMeta,
    wenkuMeta,
  };
}

async function openStack(fx: Fixture) {
  const libraryDb = new LibraryDb(fx.cacheDir);
  const searchDb = new SearchDb(fx.cacheDir);
  const rebuilder = new LibraryRebuilder({
    store: fx.store,
    libraryDb,
    searchDb,
  });
  return { libraryDb, searchDb, rebuilder };
}

function snapshotEvent(): Extract<ServerSseEvent, { type: "system.snapshot" }> {
  return {
    type: "system.snapshot",
    ts: "2026-03-01T00:00:00.000Z",
    auth: {
      configured: false,
      envKeysDetected: [],
      state: "unconfigured",
      account: null,
      tokenExpiresAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
    sync: {
      activeJob: null,
      queue: [],
      lanes: {
        web: { lane: "web", activeJob: null, queue: [] },
        wenku: { lane: "wenku", activeJob: null, queue: [] },
      },
      autoRetryQueue: [],
      manualRetryQueue: [],
      schedule: {
        enabled: false,
        intervalHours: 24,
        lastRunAt: null,
        nextRunAt: null,
      },
      recentLogs: [],
      history: [],
    },
    rebuild: {
      state: "ready",
      processed: 0,
      total: 0,
      message: null,
      lastRebuiltAt: null,
    },
  };
}

Deno.test("cold rebuild after deleting .cache restores books, folders, TOCs, offsets, volumes, progress, and search", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);

    // First boot populates the cache; then remove the entire .cache directory.
    {
      const { libraryDb, searchDb, rebuilder } = await openStack(fx);
      try {
        await rebuilder.startupBoot();
        await rebuilder.waitForPhase2();
        assert.equal(rebuilder.getState().state, "ready");
        assert.equal(libraryDb.isCompatible(fx.manifest.storeId), true);
        assert.equal(searchDb.isCompatible(fx.manifest.storeId), true);
      } finally {
        libraryDb.close();
        searchDb.close();
      }
    }

    await Deno.remove(fx.cacheDir, { recursive: true });
    assert.equal(await exists(fx.cacheDir), false);

    const { libraryDb, searchDb, rebuilder } = await openStack(fx);
    try {
      await rebuilder.startupBoot();
      await rebuilder.waitForPhase2();

      assert.equal(rebuilder.getState().state, "ready");
      assert.equal(libraryDb.verifyQuickCheck(), true);
      assert.equal(libraryDb.isCompatible(fx.manifest.storeId), true);
      assert.equal(libraryDb.getMeta("rebuild_state"), "ready");
      assert.equal(libraryDb.getMeta("schema_version"), "1");
      assert.equal(searchDb.isCompatible(fx.manifest.storeId), true);
      assert.ok(await exists(fx.cacheDir));

      // Book counts + listBooks + folders.
      assert.deepEqual(libraryDb.getBooksCount(), {
        total: 3,
        web: 1,
        wenku: 1,
        local: 1,
      });
      const listed = libraryDb.listBooks({});
      assert.equal(listed.total, 3);
      assert.equal(listed.items.length, 3);
      const listedWeb = listed.items.find((item) => item.bookKey === fx.webKey);
      assert.ok(listedWeb);
      assert.equal(listedWeb.kind, "web");
      assert.equal(listedWeb.title, "魔法少女的故事");
      assert.equal(listedWeb.titleJp, "魔法少女の物語");
      assert.equal(listedWeb.titleZh, "魔法少女的故事");
      assert.deepEqual(listedWeb.authors, ["作者甲", "作者乙"]);
      assert.deepEqual(
        new Set(listedWeb.folders),
        new Set([fx.favFolder.id, fx.readingFolder.id]),
      );
      assert.ok(listedWeb.folderTitles.includes("收藏"));
      assert.ok(listedWeb.folderTitles.includes("追更"));
      assert.equal(listedWeb.remoteTotalCount, 3);
      assert.equal(listedWeb.localUnitCount, 3);
      assert.equal(listedWeb.localGptCount, 2);
      assert.equal(listedWeb.localSakuraCount, 3);
      assert.ok(Math.abs(listedWeb.gptRatio - 2 / 3) < 1e-9);
      assert.ok(Math.abs(listedWeb.downloadedRatio - 1) < 1e-9);
      assert.equal(listedWeb.autoSyncEnabled, true);
      assert.equal(listedWeb.progressFraction, 0.42);
      assert.equal(listedWeb.progressLabel, "第 2 话 · 42%");
      assert.equal(listedWeb.lastReadAt, fx.webProgress.lastReadAt);

      assert.equal(listed.folders.length, 2);
      const fav = listed.folders.find((f) => f.id === fx.favFolder.id);
      assert.ok(fav);
      assert.equal(fav.count, 3);
      const reading = listed.folders.find((f) => f.id === fx.readingFolder.id);
      assert.ok(reading);
      assert.equal(reading.count, 1);

      // Library list filtering + short/long queries.
      assert.equal(libraryDb.listBooks({ kind: "web" }).total, 1);
      assert.equal(
        libraryDb.listBooks({ folderId: fx.favFolder.id }).total,
        3,
      );
      assert.equal(libraryDb.listBooks({ query: "魔" }).total >= 1, true);
      assert.equal(libraryDb.listBooks({ query: "魔法少女" }).total, 1);
      assert.equal(
        libraryDb.listBooks({ query: '"unterminated' }).total,
        0,
      );
      assert.equal(libraryDb.listBooks({ translation: "gpt" }).total, 2);
      assert.equal(libraryDb.listBooks({ sort: "title" }).total, 3);

      // Web TOC + chapter blob offsets.
      const toc = libraryDb.getWebToc(fx.webKey);
      assert.equal(toc.length, 4);
      assert.equal(toc[0].isHeading, true);
      assert.equal(toc[0].sectionIndex, null);
      assert.equal(toc[0].titleJp, "第一卷 序幕");
      assert.equal(toc[1].chapterId, "ch-0");
      assert.equal(toc[1].sectionIndex, 0);
      assert.equal(toc[1].downloaded, true);
      assert.equal(toc[1].hasJp, true);
      assert.equal(toc[1].hasGpt, true);
      assert.equal(toc[1].hasSakura, true);
      assert.equal(toc[2].sectionIndex, 1);
      assert.equal(toc[3].sectionIndex, 2);
      assert.equal(toc[3].hasGpt, false);
      assert.equal(toc[3].hasSakura, true);

      const blob0 = libraryDb.getWebChapterBlob(fx.webKey, "ch-0");
      assert.ok(blob0);
      assert.equal(blob0.packFile, "pack-0000.jsonl");
      assert.equal(blob0.byteOffset, fx.webPack0[0].byteOffset);
      assert.equal(blob0.byteLength, fx.webPack0[0].byteLength);
      assert.equal(blob0.seq, 0);
      assert.equal(blob0.hasJp, true);
      assert.equal(blob0.hasGpt, true);
      const blob1 = libraryDb.getWebChapterBlob(fx.webKey, "ch-1");
      assert.ok(blob1);
      assert.equal(blob1.byteOffset, fx.webPack0[1].byteOffset);
      assert.equal(blob1.byteLength, fx.webPack0[1].byteLength);
      const blob2 = libraryDb.getWebChapterBlob(fx.webKey, "ch-2");
      assert.ok(blob2);
      assert.equal(blob2.packFile, "pack-0001.jsonl");
      assert.equal(blob2.byteOffset, fx.webPack1[0].byteOffset);
      assert.equal(blob2.byteLength, fx.webPack1[0].byteLength);
      assert.equal(blob2.hasGpt, false);
      assert.equal(blob2.hasSakura, true);
      assert.equal(libraryDb.getWebChapterBlobs(fx.webKey).size, 3);

      // Wenku volumes, sidecars, TOC, JSONL offsets.
      const wenkuSummary = libraryDb.getBookSummary(fx.wenkuKey);
      assert.ok(wenkuSummary);
      assert.equal(wenkuSummary.kind, "wenku");
      assert.equal(wenkuSummary.title, "测试文库");
      assert.equal(wenkuSummary.titleJp, "テスト文庫");
      assert.equal(wenkuSummary.titleZh, "测试文库");
      assert.equal(wenkuSummary.authors.length, 1);
      assert.equal(wenkuSummary.hasCover, true);
      assert.ok(wenkuSummary.coverEtag && wenkuSummary.coverEtag.length > 0);
      assert.equal(wenkuSummary.remoteTotalCount, 3);
      assert.equal(wenkuSummary.localUnitCount, 2);
      assert.equal(wenkuSummary.localGptCount, 2);
      assert.equal(wenkuSummary.localSakuraCount, 2);
      assert.ok(Math.abs(wenkuSummary.downloadedRatio - 2 / 3) < 1e-9);
      assert.ok(Math.abs(wenkuSummary.gptRatio - 2 / 3) < 1e-9);

      const volumes = libraryDb.getWenkuVolumes(fx.wenkuKey);
      assert.equal(volumes.length, 3);
      const volEpub = volumes.find((v) => v.volumeKey === "vol-epub");
      assert.ok(volEpub);
      assert.equal(volEpub.format, "epub");
      assert.equal(volEpub.status, "ready");
      assert.equal(volEpub.volumeId, "vid-epub");
      assert.equal(volEpub.title, "第一巻 魔法");
      assert.equal(volEpub.titleZh, "第一卷 魔法");
      assert.equal(volEpub.hasCover, true);
      assert.equal(volEpub.totalCount, 2);
      assert.equal(volEpub.gptCount, 2);
      assert.equal(volEpub.sakuraCount, 1);
      assert.deepEqual(volEpub.includedLangs, ["jp", "gpt", "sakura"]);
      assert.equal(volEpub.mergeRev, 1);
      assert.equal(volEpub.toc.length, 1);
      assert.equal(volEpub.toc[0].title, "第一話 魔法");
      assert.ok(volEpub.fileSize > 0);
      const volEpubDetail = libraryDb.getWenkuVolume(fx.wenkuKey, "vol-epub");
      assert.ok(volEpubDetail);
      assert.equal(
        volEpubDetail.relPath,
        toRelPath(
          fx.dataRoot,
          wenkuVolumeFilePath(fx.dataRoot, "w-test-1", "vol-epub", "epub"),
        ),
      );

      const volJsonl = volumes.find((v) => v.volumeKey === "vol-jsonl");
      assert.ok(volJsonl);
      assert.equal(volJsonl.format, "jsonl");
      assert.equal(volJsonl.status, "ready");
      assert.equal(volJsonl.totalCount, 2);
      assert.equal(volJsonl.gptCount, 1);
      assert.equal(volJsonl.sakuraCount, 2);
      assert.equal(volJsonl.mergeRev, 2);

      const volRemote = volumes.find((v) => v.volumeKey === "vol-remote");
      assert.ok(volRemote);
      assert.equal(volRemote.status, "untranslated_remote_only");
      assert.equal(volRemote.title, "未訳巻");

      const wenkuSections = libraryDb.getJsonlSections(
        fx.wenkuKey,
        "vol-jsonl",
      );
      assert.equal(wenkuSections.length, 2);
      assert.equal(wenkuSections[0].chapterId, "0000.txt");
      assert.equal(wenkuSections[0].sectionIndex, 0);
      assert.equal(wenkuSections[0].byteOffset, fx.wenkuJsonlLines[0].byteOffset);
      assert.equal(wenkuSections[0].byteLength, fx.wenkuJsonlLines[0].byteLength);
      assert.equal(wenkuSections[1].chapterId, "0001.txt");
      assert.equal(wenkuSections[1].sectionIndex, 1);
      assert.equal(wenkuSections[1].byteOffset, fx.wenkuJsonlLines[1].byteOffset);
      assert.equal(wenkuSections[1].hasGpt, false);
      assert.equal(wenkuSections[1].hasSakura, true);
      const singleSection = libraryDb.getJsonlSection(
        fx.wenkuKey,
        "vol-jsonl",
        1,
      );
      assert.ok(singleSection);
      assert.equal(singleSection.chapterId, "0001.txt");

      // Local TXT book, chapters, tags, sha256 lookup.
      const localSummary = libraryDb.getBookSummary(fx.localKey);
      assert.ok(localSummary);
      assert.equal(localSummary.kind, "local");
      assert.equal(localSummary.localFormat, "txt");
      assert.equal(localSummary.title, "本地测试小说");
      assert.deepEqual(localSummary.authors, ["本地作者"]);
      assert.equal(localSummary.localUnitCount, 2);
      assert.deepEqual(new Set(localSummary.folders), new Set([fx.favFolder.id]));
      assert.equal(localSummary.hasCover, false);
      const localSections = libraryDb.getJsonlSections(fx.localKey);
      assert.equal(localSections.length, 2);
      assert.equal(localSections[0].chapterId, "ch-0001");
      assert.equal(localSections[0].titleJp, "第一章 开始");
      assert.equal(localSections[0].byteOffset, fx.localLines[0].byteOffset);
      assert.equal(localSections[0].byteLength, fx.localLines[0].byteLength);
      assert.equal(localSections[1].sectionIndex, 1);
      assert.equal(localSections[1].byteOffset, fx.localLines[1].byteOffset);
      assert.equal(localSections[1].byteLength, fx.localLines[1].byteLength);
      assert.equal(
        await libraryDb.findLocalBookBySha256(fx.localTextSha, fx.store),
        fx.localKey,
      );
      assert.equal(
        await libraryDb.findLocalBookBySha256("not-a-real-sha", fx.store),
        null,
      );

      // Reading progress (table + denormalized columns).
      assert.deepEqual(libraryDb.getProgress(fx.webKey), fx.webProgress);
      assert.deepEqual(libraryDb.getProgress(fx.wenkuKey), fx.wenkuProgress);
      assert.deepEqual(libraryDb.getProgress(fx.localKey), fx.localProgress);
      assert.equal(
        libraryDb.getBookSummary(fx.wenkuKey)?.progressFraction,
        0.6,
      );
      assert.equal(
        libraryDb.getBookSummary(fx.localKey)?.progressLabel,
        "第 1 章 · 25%",
      );

      // Content revisions exist and search indexes are compatible/built.
      for (const key of [fx.webKey, fx.wenkuKey, fx.localKey]) {
        const rev = libraryDb.getContentRevision(key);
        assert.ok(rev && rev.length > 0);
        assert.equal(searchDb.isBookIndexed(key, rev), true);
      }

      // Tracked files exist for all canonical files.
      const tracked = libraryDb.getAllTrackedFiles();
      assert.ok(tracked.size > 10);
      assert.ok(
        tracked.has(toRelPath(fx.dataRoot, join(fx.dataRoot, "state", "folders.json"))),
      );
      const webPackRel = toRelPath(
        fx.dataRoot,
        webPackPath(fx.dataRoot, "syosetu", "n-test-1", 0),
      );
      assert.ok(tracked.has(webPackRel));
      assert.equal(tracked.get(webPackRel)?.bookKey, fx.webKey);

      // Baseline reconcile on unchanged disk is a no-op.
      const noop = await rebuilder.reconcile();
      assert.deepEqual(noop, { added: 0, updated: 0, removed: 0 });
    } finally {
      libraryDb.close();
      searchDb.close();
    }
  });
});

Deno.test("cold rebuild regenerates missing Local TXT chapters.jsonl deterministically", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const chaptersPath = localChaptersJsonlPath(fx.dataRoot, "loc-txt-1");
    await Deno.remove(chaptersPath);
    assert.equal(await exists(chaptersPath), false);
    await Deno.remove(fx.cacheDir, { recursive: true });
    assert.equal(await exists(fx.cacheDir), false);

    {
      const { libraryDb, searchDb, rebuilder } = await openStack(fx);
      try {
        await rebuilder.startupBoot();
        await rebuilder.waitForPhase2();
        assert.equal(
          await exists(chaptersPath),
          true,
          "chapters.jsonl must be regenerated",
        );
        const regenerated = await Deno.readFile(chaptersPath);
        assert.deepEqual(
          regenerated,
          fx.localOriginalChaptersBytes,
          "regenerated chapters.jsonl must be byte-identical to deterministic records",
        );
        const entries = await readJsonlWithOffsets(chaptersPath);
        assert.equal(entries.length, 2);
        assert.equal(entries[0].record.chapterId, "ch-0001");
        assert.equal(entries[1].record.chapterId, "ch-0002");
        assert.equal(entries[1].record.paragraphs[1], "第二段内容，魔王的传说。");
        assert.equal(libraryDb.getJsonlSections(fx.localKey).length, 2);

        // Search index built from regenerated chapters.
        const res = searchDb.searchBook({
          bookKey: fx.localKey,
          query: "魔王",
          lang: "plain",
        });
        assert.equal(res.indexed, true);
        assert.equal(res.totalHits, 1);
        assert.equal(res.groups[0].sectionIndex, 1);
        assert.equal(res.groups[0].hits[0].pairIndex, 1);
      } finally {
        libraryDb.close();
        searchDb.close();
      }
    }

    // Force regeneration again with a stale fingerprint + garbage file, delete
    // cache, and verify the deterministic output is identical.
    await Deno.writeTextFile(chaptersPath, "garbage\n");
    const metaPath = localMetaPath(fx.dataRoot, "loc-txt-1");
    const meta = JSON.parse(await Deno.readTextFile(metaPath)) as LocalBookDiskMeta;
    meta.chaptersFingerprint = "stale-fingerprint";
    await Deno.writeTextFile(metaPath, JSON.stringify(meta, null, 2));
    await Deno.remove(fx.cacheDir, { recursive: true });
    {
      const { libraryDb, searchDb, rebuilder } = await openStack(fx);
      try {
        await rebuilder.startupBoot();
        await rebuilder.waitForPhase2();
        const regeneratedAgain = await Deno.readFile(chaptersPath);
        assert.deepEqual(regeneratedAgain, fx.localOriginalChaptersBytes);
      } finally {
        libraryDb.close();
        searchDb.close();
      }
    }
  });
});

Deno.test("cold rebuild regenerates a missing Wenku EPUB sidecar from embedded manifest", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const sidecarPath = wenkuVolumeMetaPath(fx.dataRoot, "w-test-1", "vol-epub");
    await Deno.remove(sidecarPath);
    assert.equal(await exists(sidecarPath), false);

    const { libraryDb, searchDb, rebuilder } = await openStack(fx);
    try {
      await rebuilder.startupBoot();
      await rebuilder.waitForPhase2();
      assert.equal(await exists(sidecarPath), true);
      const regenerated = JSON.parse(
        await Deno.readTextFile(sidecarPath),
      ) as WenkuVolumeSidecarMeta;
      assert.equal(regenerated.volumeKey, "vol-epub");
      assert.equal(regenerated.volumeId, "vid-epub");
      assert.equal(regenerated.format, "epub");
      assert.equal(regenerated.mergeRev, 1);
      assert.deepEqual(regenerated.sourceCounts, { total: 2, gpt: 2, sakura: 1 });
      const vol = libraryDb.getWenkuVolume(fx.wenkuKey, "vol-epub");
      assert.ok(vol);
      assert.equal(vol.status, "ready");
      assert.ok(vol.relPath && vol.relPath.endsWith("vol-epub.epub"));
    } finally {
      libraryDb.close();
      searchDb.close();
    }
  });
});

Deno.test("incremental reconcile picks up added/edited files and removes deleted books", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const { libraryDb, searchDb, rebuilder } = await openStack(fx);
    try {
      await rebuilder.startupBoot();
      await rebuilder.waitForPhase2();

      // Edit web meta TOC + add new pack file + edit an existing pack file.
      const ch2Edited = makeRecord(2, "ch-2", {
        titleJp: "第三話 空白",
        titleZh: "第三章 空白",
        paragraphs: ["第三章 改訂版。", "賑やかな朝。"],
        gptParagraphs: null,
        sakuraParagraphs: ["第三章 修订版。", "热闹的早晨。"],
      });
      const updatedPack1 = await writeJsonlAtomic(
        fx.dataRoot,
        webPackPath(fx.dataRoot, "syosetu", "n-test-1", 1),
        [ch2Edited],
      );
      const ch3 = makeRecord(200, "ch-3", {
        titleJp: "第四話 新章",
        titleZh: "第四章 新章",
        paragraphs: ["新章の魔法が輝く。", "新しい朝。"],
        gptParagraphs: ["新章的魔法在闪耀。", "新的早晨。"],
        sakuraParagraphs: null,
      });
      const newPack2 = await writeJsonlAtomic(
        fx.dataRoot,
        webPackPath(fx.dataRoot, "syosetu", "n-test-1", 2),
        [ch3],
      );
      const updatedWebMeta: WebNovelDiskMeta = {
        ...fx.webMeta,
        toc: [
          ...fx.webMeta.toc,
          {
            titleJp: "第四話 新章",
            titleZh: "第四章 新章",
            chapterId: "ch-3",
            createAt: 4000,
          },
        ],
        chapterSeqMap: { ...fx.webMeta.chapterSeqMap, "ch-3": 200 },
        nextChapterSeq: 201,
        syncWatermark: {
          ...fx.webMeta.syncWatermark,
          total: 4,
          jp: 4,
          gpt: 3,
          sakura: 3,
        },
      };
      await fx.store.writeWebMeta(updatedWebMeta);

      // Delete the entire Wenku book (directory + progress).
      await fx.store.deleteBookDirectory(fx.wenkuKey);
      assert.equal(await exists(wenkuBookDir(fx.dataRoot, "w-test-1")), false);

      const result = await rebuilder.reconcile();
      assert.equal(result.added, 1, "new pack file must be counted as added");
      assert.equal(result.updated, 2, "meta + edited pack must be updated");
      assert.equal(result.removed >= 1, true, "wenku book files must be removed");

      // Wenku book is gone from the library, volumes, progress, and search.
      assert.equal(libraryDb.getBookSummary(fx.wenkuKey), null);
      assert.deepEqual(libraryDb.getWenkuVolumes(fx.wenkuKey), []);
      assert.equal(libraryDb.getProgress(fx.wenkuKey), null);
      assert.equal(
        searchDb.searchBook({ bookKey: fx.wenkuKey, query: "魔法" }).indexed,
        false,
      );
      assert.equal(
        libraryDb.getAllTrackedFiles().has(
          toRelPath(fx.dataRoot, wenkuMetaPath(fx.dataRoot, "w-test-1")),
        ),
        false,
      );

      // Web book reflects the newly added chapter + edited pack offsets.
      const toc = libraryDb.getWebToc(fx.webKey);
      assert.equal(toc.length, 5);
      assert.equal(toc[4].chapterId, "ch-3");
      assert.equal(toc[4].sectionIndex, 3);
      assert.equal(toc[4].downloaded, true);
      assert.equal(toc[4].hasGpt, true);
      assert.equal(toc[4].hasSakura, false);
      const blob3 = libraryDb.getWebChapterBlob(fx.webKey, "ch-3");
      assert.ok(blob3);
      assert.equal(blob3.packFile, "pack-0002.jsonl");
      assert.equal(blob3.byteOffset, newPack2[0].byteOffset);
      assert.equal(blob3.byteLength, newPack2[0].byteLength);
      const blob2 = libraryDb.getWebChapterBlob(fx.webKey, "ch-2");
      assert.ok(blob2);
      assert.equal(blob2.byteOffset, updatedPack1[0].byteOffset);
      assert.equal(blob2.byteLength, updatedPack1[0].byteLength);
      const webSummary = libraryDb.getBookSummary(fx.webKey);
      assert.ok(webSummary);
      assert.equal(webSummary.remoteTotalCount, 4);
      assert.equal(webSummary.localUnitCount, 4);
      assert.equal(webSummary.localGptCount, 3);

      // Search was invalidated and lazily rebuilt on demand.
      const rev = libraryDb.getContentRevision(fx.webKey);
      assert.ok(rev);
      assert.equal(searchDb.isBookIndexed(fx.webKey, rev), false);
      await rebuilder.ensureBookPackIndexed(fx.webKey);
      assert.equal(searchDb.isBookIndexed(fx.webKey, rev), true);

      const newHits = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "新章の魔法",
        lang: "jp",
      });
      assert.equal(newHits.totalHits, 1);
      assert.equal(newHits.groups[0].sectionIndex, 3);
      assert.equal(newHits.groups[0].chapterId, "ch-3");
      assert.equal(newHits.groups[0].hits[0].pairIndex, 0);

      const editedHits = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "賑やかな朝",
        lang: "jp",
      });
      assert.equal(editedHits.totalHits, 1);
      assert.equal(editedHits.groups[0].sectionIndex, 2);
      assert.equal(editedHits.groups[0].hits[0].pairIndex, 1);
      const oldHits = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "空っぽの部屋",
        lang: "jp",
      });
      assert.equal(oldHits.totalHits, 0);

      // Second reconcile with no further changes is a no-op (tracked stats updated).
      const noop = await rebuilder.reconcile();
      assert.deepEqual(noop, { added: 0, updated: 0, removed: 0 });
    } finally {
      libraryDb.close();
      searchDb.close();
    }
  });
});

Deno.test("in-book search: CJK lengths, ASCII case-insensitivity, literal %/_, ruby-stripped EPUB pairIndex", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const { libraryDb, searchDb, rebuilder } = await openStack(fx);
    try {
      await rebuilder.startupBoot();
      await rebuilder.waitForPhase2();

      // 1-char query (LIKE path).
      const oneChar = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "魔",
        lang: "jp",
      });
      assert.equal(oneChar.indexed, true);
      assert.ok(oneChar.totalHits > 0);
      for (const group of oneChar.groups) {
        for (const hit of group.hits) {
          assert.equal(hit.match, "魔");
        }
      }
      assert.ok(
        oneChar.groups.some((g) => g.chapterId === "ch-0" && g.hits[0].pairIndex === 0),
      );

      // 2-char CJK query.
      const twoChar = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "魔王",
        lang: "jp",
      });
      assert.equal(twoChar.totalHits, 1);
      assert.equal(twoChar.groups[0].chapterId, "ch-0");
      assert.equal(twoChar.groups[0].hits[0].pairIndex, 0);
      assert.equal(twoChar.groups[0].hits[0].match, "魔王");
      assert.ok(twoChar.groups[0].hits[0].post.includes("が現れた"));

      // 4-char CJK query across translations.
      const fourChar = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "魔法少女",
        lang: "all",
      });
      assert.ok(fourChar.totalHits >= 3);
      assert.deepEqual(
        fourChar.groups[0].hits.map((hit) => hit.lang).sort(),
        ["gpt", "jp", "sakura"],
      );
      for (const hit of fourChar.groups[0].hits) {
        assert.equal(hit.pairIndex, 0);
        assert.equal(hit.match, "魔法少女");
      }

      // ASCII case-insensitive search preserves original casing in `match`.
      const ascii = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "aScIi TeSt",
        lang: "jp",
      });
      assert.equal(ascii.totalHits, 1);
      assert.equal(ascii.groups[0].hits[0].pairIndex, 1);
      assert.equal(ascii.groups[0].hits[0].match, "ASCII Test");
      assert.equal(ascii.groups[0].hits[0].pre, "");
      assert.ok(ascii.groups[0].hits[0].post.includes(" and "));

      // `%` and `_` must be treated literally (not as LIKE wildcards).
      const percent = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "%",
        lang: "jp",
      });
      assert.equal(percent.totalHits, 1);
      assert.equal(percent.groups[0].hits[0].pairIndex, 1);
      assert.equal(percent.groups[0].hits[0].match, "%");
      const underscore = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "_",
        lang: "jp",
      });
      assert.equal(underscore.totalHits, 1);
      assert.equal(underscore.groups[0].hits[0].pairIndex, 1);
      assert.equal(underscore.groups[0].hits[0].match, "_");
      const literalEdge = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "魔%",
        lang: "jp",
      });
      assert.equal(literalEdge.totalHits, 0);
      const percentUnderscore = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "100%_",
        lang: "jp",
      });
      assert.equal(percentUnderscore.totalHits, 1);
      assert.equal(percentUnderscore.groups[0].hits[0].match, "100%_");
      assert.equal(percentUnderscore.groups[0].hits[0].pairIndex, 1);

      // Limit + truncated flag.
      const limited = searchDb.searchBook({
        bookKey: fx.webKey,
        query: "魔",
        lang: "all",
        limit: 1,
      });
      assert.equal(limited.totalHits, 1);
      assert.equal(limited.truncated, true);

      // Ruby-stripped EPUB search: `魔法` matches `<ruby>魔法<rt>まほう</rt></ruby>`,
      // but the furigana `まほう` does NOT match (rt is stripped by parser).
      const rubyMatch = searchDb.searchBook({
        bookKey: fx.wenkuKey,
        volumeKey: "vol-epub",
        query: "魔法",
        lang: "all",
      });
      assert.equal(rubyMatch.indexed, true);
      assert.ok(rubyMatch.totalHits >= 1);
      for (const group of rubyMatch.groups) {
        assert.equal(group.volumeKey, "vol-epub");
      }
      const jpHit = rubyMatch.groups[0].hits.find((hit) => hit.lang === "jp");
      assert.ok(jpHit);
      assert.equal(jpHit.pairIndex, 0);
      assert.equal(jpHit.match, "魔法");
      assert.equal(jpHit.pre, "");
      assert.ok(jpHit.post.startsWith("少女の物語"));
      assert.equal(jpHit.post.includes("まほう"), false);

      const furigana = searchDb.searchBook({
        bookKey: fx.wenkuKey,
        query: "まほう",
        lang: "all",
      });
      assert.equal(furigana.totalHits, 0);

      const epubPairIndex = searchDb.searchBook({
        bookKey: fx.wenkuKey,
        volumeKey: "vol-epub",
        query: "魔王",
        lang: "jp",
      });
      assert.equal(epubPairIndex.totalHits, 1);
      assert.equal(epubPairIndex.groups[0].sectionIndex, 0);
      assert.equal(epubPairIndex.groups[0].hits[0].pairIndex, 1);
      assert.equal(epubPairIndex.groups[0].hits[0].match, "魔王");

      // Wenku JSONL exact pairIndex and volume scoping.
      const jsonlHits = searchDb.searchBook({
        bookKey: fx.wenkuKey,
        volumeKey: "vol-jsonl",
        query: "魔王",
        lang: "gpt",
      });
      assert.equal(jsonlHits.totalHits, 1);
      assert.equal(jsonlHits.groups[0].volumeKey, "vol-jsonl");
      assert.equal(jsonlHits.groups[0].sectionIndex, 0);
      assert.equal(jsonlHits.groups[0].hits[0].pairIndex, 1);
      assert.equal(jsonlHits.groups[0].hits[0].match, "魔王");

      // Local TXT plain-language search + escaping.
      const localHit = searchDb.searchBook({
        bookKey: fx.localKey,
        query: "魔王",
        lang: "plain",
      });
      assert.equal(localHit.totalHits, 1);
      assert.equal(localHit.groups[0].sectionIndex, 1);
      assert.equal(localHit.groups[0].chapterId, "ch-0002");
      assert.equal(localHit.groups[0].hits[0].pairIndex, 1);
      const localAscii = searchDb.searchBook({
        bookKey: fx.localKey,
        query: "ascii text",
        lang: "plain",
      });
      assert.equal(localAscii.totalHits, 1);
      assert.equal(localAscii.groups[0].sectionIndex, 0);
      assert.equal(localAscii.groups[0].hits[0].pairIndex, 1);
      assert.equal(localAscii.groups[0].hits[0].match, "ASCII Text");
      const localPercent = searchDb.searchBook({
        bookKey: fx.localKey,
        query: "%",
        lang: "plain",
      });
      assert.equal(localPercent.totalHits, 1);
      assert.equal(localPercent.groups[0].hits[0].pairIndex, 1);

      // Unknown / invalidated book reports indexed=false.
      const unknown = searchDb.searchBook({
        bookKey: "web:unknown:missing",
        query: "魔",
      });
      assert.equal(unknown.indexed, false);
      assert.equal(unknown.groups.length, 0);

      // occurrenceInScope resets per (section, lang, pairIndex) when hasPairs=true,
      // and tracks section-level occurrence with pairIndex=null when hasPairs=false.
      await searchDb.ensureBookIndexed("local:scope-check", "rev-scope", async () => [
        {
          volumeKey: "",
          sectionIndex: 0,
          chapterId: "c0",
          title: "Scope 0",
          hasPairs: true,
          jpParagraphs: ["Hero met hero.", "Another hero here."],
          gptParagraphs: [],
          sakuraParagraphs: [],
          plainParagraphs: [],
        },
        {
          volumeKey: "",
          sectionIndex: 1,
          chapterId: "c1",
          title: "Scope 1 (plain EPUB)",
          hasPairs: false,
          jpParagraphs: [],
          gptParagraphs: [],
          sakuraParagraphs: [],
          plainParagraphs: ["Alpha hero beta", "Gamma HERO delta"],
        },
      ]);
      const scoped = searchDb.searchBook({
        bookKey: "local:scope-check",
        query: "hero",
        lang: "all",
      });
      assert.equal(scoped.totalHits, 5);
      assert.equal(scoped.groups.length, 2);
      assert.deepEqual(
        scoped.groups[0].hits.map((h) => [h.pairIndex, h.occurrenceInScope, h.match]),
        [
          [0, 0, "Hero"],
          [0, 1, "hero"],
          [1, 0, "hero"],
        ],
      );
      assert.deepEqual(
        scoped.groups[1].hits.map((h) => [h.pairIndex, h.occurrenceInScope, h.match]),
        [
          [null, 0, "hero"],
          [null, 1, "HERO"],
        ],
      );

      searchDb.invalidateBook(fx.webKey);
      assert.equal(
        searchDb.searchBook({ bookKey: fx.webKey, query: "魔" }).indexed,
        false,
      );
      const revision = libraryDb.getContentRevision(fx.webKey);
      assert.ok(revision);
      await rebuilder.ensureBookPackIndexed(fx.webKey);
      assert.equal(searchDb.isBookIndexed(fx.webKey, revision), true);
      assert.ok(
        searchDb.searchBook({ bookKey: fx.webKey, query: "魔" }).totalHits > 0,
      );
    } finally {
      libraryDb.close();
      searchDb.close();
    }
  });
});

Deno.test("cold rebuild regenerates Wenku JSONL sidecar with cover, ignores .assets, restores sections and exact search hits", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const wenkuId = "w-test-1";
    const volumeKey = "vol-jsonl";
    const jsonlPath = wenkuVolumeFilePath(fx.dataRoot, wenkuId, volumeKey, "jsonl");

    const convertedRecords: ChapterJsonlRecord[] = [
      makeRecord(0, "0000.txt", {
        volumeKey,
        volumeTitle: "第二巻 魔王",
        volumeTitleZh: "第二卷 魔王",
        volumeCover: "volumes/vol-jsonl.cover.jpg",
        titleJp: "第一話 星霜",
        titleZh: "第一话 星霜",
        paragraphs: ["星霜の魔法。", "光の剣。"],
        gptParagraphs: ["星霜的魔法。", "光之剑。"],
        sakuraParagraphs: ["星霜魔法。", "光之剑。"],
      }),
      makeRecord(1, "0001.txt", {
        titleJp: "第二話 村",
        titleZh: "第二话 村庄",
        paragraphs: ["静かな村。", "遠い道。"],
        gptParagraphs: null,
        sakuraParagraphs: ["宁静的村庄。", "遥远的路。"],
      }),
    ];
    await writeJsonlAtomic(fx.dataRoot, jsonlPath, convertedRecords);

    const coverPath = wenkuVolumeCoverPath(
      fx.dataRoot,
      wenkuId,
      volumeKey,
      "jpg",
    );
    await atomicWriteBytes(
      fx.dataRoot,
      coverPath,
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    );
    const assetsDir = join(
      wenkuVolumesDir(fx.dataRoot, wenkuId),
      `${volumeKey}.assets`,
    );
    const assetPath = join(assetsDir, "img-001.jpg");
    await atomicWriteBytes(
      fx.dataRoot,
      assetPath,
      new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 4, 5, 6]),
    );

    const sidecarPath = wenkuVolumeMetaPath(fx.dataRoot, wenkuId, volumeKey);
    await Deno.remove(sidecarPath);
    assert.equal(await exists(sidecarPath), false);

    let firstSidecarBytes: Uint8Array;
    {
      const { libraryDb, searchDb, rebuilder } = await openStack(fx);
      try {
        await rebuilder.startupBoot();
        await rebuilder.waitForPhase2();

        assert.equal(await exists(sidecarPath), true);
        firstSidecarBytes = await Deno.readFile(sidecarPath);
        const regenerated = JSON.parse(
          new TextDecoder().decode(firstSidecarBytes),
        ) as WenkuVolumeSidecarMeta;
        assert.equal(regenerated.volumeKey, volumeKey);
        assert.equal(regenerated.format, "jsonl");
        assert.equal(regenerated.title, "第二巻 魔王");
        assert.equal(regenerated.titleZh, "第二卷 魔王");
        assert.equal(regenerated.coverFile, "volumes/vol-jsonl.cover.jpg");
        assert.equal(regenerated.chapterCount, 2);
        assert.deepEqual(regenerated.sourceCounts, {
          total: 2,
          gpt: 1,
          sakura: 2,
        });
        assert.deepEqual(regenerated.includedLangs, ["jp", "gpt", "sakura"]);
        assert.deepEqual(regenerated.toc, [
          { href: "ch:0000.txt", title: "第一话 星霜" },
          { href: "ch:0001.txt", title: "第二话 村庄" },
        ]);

        const volumes = libraryDb.getWenkuVolumes(fx.wenkuKey);
        assert.equal(volumes.length, 3);
        assert.equal(
          volumes.some((v) => v.volumeKey.includes("assets")),
          false,
        );
        const vol = volumes.find((v) => v.volumeKey === volumeKey);
        assert.ok(vol);
        assert.equal(vol.format, "jsonl");
        assert.equal(vol.status, "ready");
        assert.equal(vol.hasCover, true);
        const detail = libraryDb.getWenkuVolume(fx.wenkuKey, volumeKey);
        assert.ok(detail);
        assert.equal(detail.coverRelPath, toRelPath(fx.dataRoot, coverPath));
        assert.equal(detail.relPath, toRelPath(fx.dataRoot, jsonlPath));
        assert.equal(detail.title, "第二巻 魔王");
        assert.equal(detail.titleZh, "第二卷 魔王");

        const tracked = libraryDb.getAllTrackedFiles();
        const sidecarRel = toRelPath(fx.dataRoot, sidecarPath);
        assert.equal(tracked.get(sidecarRel)?.kind, "wenku_volume_meta");
        assert.equal(tracked.get(sidecarRel)?.bookKey, fx.wenkuKey);
        const coverRel = toRelPath(fx.dataRoot, coverPath);
        assert.equal(tracked.get(coverRel)?.kind, "wenku_volume_cover");
        assert.equal(tracked.has(toRelPath(fx.dataRoot, assetPath)), false);

        const sections = libraryDb.getJsonlSections(fx.wenkuKey, volumeKey);
        assert.equal(sections.length, 2);
        assert.equal(sections[0].chapterId, "0000.txt");
        assert.equal(sections[0].titleZh, "第一话 星霜");
        assert.equal(sections[0].hasGpt, true);
        assert.equal(sections[0].hasSakura, true);
        assert.equal(sections[1].chapterId, "0001.txt");
        assert.equal(sections[1].hasGpt, false);
        assert.equal(sections[1].hasSakura, true);

        const res = searchDb.searchBook({
          bookKey: fx.wenkuKey,
          volumeKey,
          query: "星霜",
          lang: "all",
        });
        assert.equal(res.indexed, true);
        assert.equal(res.totalHits, 3);
        assert.equal(res.groups.length, 1);
        assert.equal(res.groups[0].volumeKey, volumeKey);
        assert.equal(res.groups[0].sectionIndex, 0);
        assert.equal(res.groups[0].chapterId, "0000.txt");
        assert.equal(res.groups[0].sectionTitle, "第一话 星霜");
        assert.deepEqual(
          res.groups[0].hits.map((hit) => hit.lang).sort(),
          ["gpt", "jp", "sakura"],
        );
        for (const hit of res.groups[0].hits) {
          assert.equal(hit.pairIndex, 0);
          assert.equal(hit.match, "星霜");
        }

        const swordHit = searchDb.searchBook({
          bookKey: fx.wenkuKey,
          volumeKey,
          query: "光之剑",
          lang: "gpt",
        });
        assert.equal(swordHit.totalHits, 1);
        assert.equal(swordHit.groups[0].hits[0].pairIndex, 1);

        assert.deepEqual(await rebuilder.reconcile(), {
          added: 0,
          updated: 0,
          removed: 0,
        });
      } finally {
        libraryDb.close();
        searchDb.close();
      }
    }

    // Cold rebuild again with the cache and sidecar removed must regenerate
    // byte-identical sidecar content.
    await Deno.remove(fx.cacheDir, { recursive: true });
    await Deno.remove(sidecarPath);
    {
      const { libraryDb, searchDb, rebuilder } = await openStack(fx);
      try {
        await rebuilder.startupBoot();
        await rebuilder.waitForPhase2();
        const secondSidecarBytes = await Deno.readFile(sidecarPath);
        assert.deepEqual(secondSidecarBytes, firstSidecarBytes);
      } finally {
        libraryDb.close();
        searchDb.close();
      }
    }
  });
});

Deno.test("getWebVolumes groups multi-arc Web novels by TOC headings with accurate counts", async () => {
  await withTempDir(async (root) => {
    const fx = await createFixture(root);
    const updatedWebMeta: WebNovelDiskMeta = {
      ...fx.webMeta,
      toc: [
        { titleJp: "第一卷 序幕", titleZh: "第一卷 序幕", chapterId: null, createAt: null },
        {
          titleJp: "第一話 魔王",
          titleZh: "第一章 魔王",
          chapterId: "ch-0",
          createAt: 1000,
        },
        {
          titleJp: "第二話 魔界",
          titleZh: "第二章 魔界",
          chapterId: "ch-1",
          createAt: 2000,
        },
        { titleJp: "第二卷 魔界", titleZh: "第二卷 魔界", chapterId: null, createAt: 2500 },
        {
          titleJp: "第三話 空白",
          titleZh: "第三章 空白",
          chapterId: "ch-2",
          createAt: 3000,
        },
        {
          titleJp: "第四話 未下载",
          titleZh: "第四章 未下载",
          chapterId: "ch-missing",
          createAt: 4000,
        },
      ],
      volumes: [
        {
          volumeKey: "arc-1",
          title: "第一卷 序幕",
          titleZh: "第一卷 序幕",
          coverFile: "volumes/arc-1.cover.jpg",
        },
        {
          volumeKey: "arc-2",
          title: "第二卷 魔界",
          titleZh: "第二卷 魔界",
          coverFile: null,
        },
      ],
    };
    await fx.store.writeWebMeta(updatedWebMeta);

    const { libraryDb, searchDb, rebuilder } = await openStack(fx);
    try {
      await rebuilder.startupBoot();
      await rebuilder.waitForPhase2();

      const groups = libraryDb.getWebVolumes(
        fx.webKey,
        updatedWebMeta.volumes,
      );
      assert.equal(groups.length, 2);

      assert.equal(groups[0].volumeKey, "arc-1");
      assert.equal(groups[0].title, "第一卷 序幕");
      assert.equal(groups[0].titleZh, "第一卷 序幕");
      assert.equal(groups[0].hasCover, true);
      assert.equal(
        groups[0].coverUrl,
        `/api/books/${encodeURIComponent(fx.webKey)}/cover?volumeKey=${
          encodeURIComponent("arc-1")
        }`,
      );
      assert.equal(groups[0].chapterCount, 2);
      assert.equal(groups[0].downloadedCount, 2);
      assert.equal(groups[0].gptCount, 2);
      assert.equal(groups[0].sakuraCount, 2);
      assert.equal(groups[0].startTocIndex, 0);
      assert.equal(groups[0].endTocIndex, 2);

      assert.equal(groups[1].volumeKey, "arc-2");
      assert.equal(groups[1].title, "第二卷 魔界");
      assert.equal(groups[1].titleZh, "第二卷 魔界");
      assert.equal(groups[1].hasCover, false);
      assert.equal(groups[1].coverUrl, null);
      assert.equal(groups[1].chapterCount, 2);
      assert.equal(groups[1].downloadedCount, 1);
      assert.equal(groups[1].gptCount, 0);
      assert.equal(groups[1].sakuraCount, 1);
      assert.equal(groups[1].startTocIndex, 3);
      assert.equal(groups[1].endTocIndex, 5);

      const groupsWithoutMeta = libraryDb.getWebVolumes(fx.webKey);
      assert.equal(groupsWithoutMeta.length, 2);
      assert.equal(groupsWithoutMeta[0].hasCover, false);
      assert.equal(groupsWithoutMeta[0].coverUrl, null);
      assert.equal(groupsWithoutMeta[1].chapterCount, 2);
      assert.equal(groupsWithoutMeta[1].downloadedCount, 1);

      // Web novels without heading rows return no volume groups.
      const noHeadingsKey = makeWebBookKey("syosetu", "no-headings");
      libraryDb.upsertWebBookMeta(
        {
          ...updatedWebMeta,
          bookKey: noHeadingsKey,
          novelId: "no-headings",
          toc: updatedWebMeta.toc.filter((item) => !!item.chapterId),
        },
        "rev-no-headings",
      );
      assert.deepEqual(libraryDb.getWebVolumes(noHeadingsKey), []);
    } finally {
      libraryDb.close();
      searchDb.close();
    }
  });
});

Deno.test("SseEventHub multiplexes events, isolates listener errors, and streams SSE", async () => {
  const hub = new SseEventHub();
  const seen: string[] = [];
  const badUnsub = hub.subscribe(() => {
    throw new Error("listener boom");
  });
  const goodUnsub = hub.subscribe((event) => {
    seen.push(event.type);
  });

  const snapshot = snapshotEvent();
  const liveEvent: ServerSseEvent = {
    type: "rebuild.started",
    ts: "2026-03-01T00:00:01.000Z",
    phase: "phase1",
    total: 3,
  };
  hub.publish(liveEvent);
  assert.deepEqual(seen, ["rebuild.started"]);
  badUnsub();
  goodUnsub();

  const response = hub.createResponse(snapshot);
  assert.equal(
    response.headers.get("content-type"),
    "text/event-stream; charset=utf-8",
  );
  assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(response.headers.get("connection"), "keep-alive");
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.ok(response.body);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(
    decoder.decode(first.value),
    `data: ${JSON.stringify(snapshot)}\n\n`,
  );

  hub.publish(liveEvent);
  const second = await reader.read();
  assert.equal(second.done, false);
  assert.equal(
    decoder.decode(second.value),
    `data: ${JSON.stringify(liveEvent)}\n\n`,
  );

  // Cancel cleans up subscription; later publishes must not throw.
  await reader.cancel();
  hub.publish({ ...liveEvent, total: 99 });

  // AbortSignal closes the stream and cleans up.
  const controller = new AbortController();
  const abortRes = hub.createResponse(snapshot, controller.signal);
  assert.ok(abortRes.body);
  const abortReader = abortRes.body!.getReader();
  const firstAbort = await abortReader.read();
  assert.equal(firstAbort.done, false);
  controller.abort();
  const done = await abortReader.read();
  assert.equal(done.done, true);
});
