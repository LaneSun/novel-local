import assert from "node:assert/strict";
import { join } from "@std/path";
import type { ChapterJsonlRecord } from "@shared/jsonl.ts";
import { computePrimaryUtf8Bytes } from "@shared/jsonl.ts";
import type {
  LocalBookDiskMeta,
  ReadingProgress,
  SyncStatusDiskState,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
  WenkuVolumeSidecarMeta,
} from "@shared/models.ts";
import {
  makeLocalBookKey,
  makeWebBookKey,
  makeWenkuBookKey,
  safeBookKeyFilename,
  safePathSegment,
} from "@shared/models.ts";
import {
  createDefaultAppSettings,
  DEFAULT_READER_PREFS,
} from "@shared/prefs.ts";
import {
  atomicWriteBytes,
  atomicWriteJson,
  ensureDir,
  KeyedMutex,
  readJsonIfExists,
  sha256Hex,
  sweepTmpDir,
  writeJsonExclusive,
} from "../server/storage/fs_atomic.ts";
import {
  bookDirForKey,
  cacheThumbsDir,
  foldersPath,
  fontsDir,
  importStagingDir,
  localBookDir,
  localChaptersJsonlPath,
  localMetaPath,
  progressDir,
  progressPath,
  settingsPath,
  stateDir,
  storeManifestPath,
  syncStatusPath,
  tmpDir,
  toRelPath,
  webBookDir,
  webChaptersDir,
  webMetaPath,
  webPackPath,
  wenkuBookDir,
  wenkuMetaPath,
  wenkuVolumeFilePath,
  wenkuVolumeMetaPath,
  wenkuVolumesDir,
} from "../server/storage/paths.ts";
import {
  readJsonlSliceBytes,
  readJsonlWithOffsets,
  upsertWebPackRecords,
  writeJsonlAtomic,
} from "../server/storage/jsonl.ts";
import { NovelStore } from "../server/storage/store.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "novel-storage-test-" });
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
  const paragraphs = overrides.paragraphs ??
    ["これは日本語の本文です。", "二番目の段落です。"];
  const gptParagraphs = overrides.gptParagraphs ?? null;
  const sakuraParagraphs = overrides.sakuraParagraphs ?? ["这是中文译文。", "第二段。"];
  return {
    v: 1,
    seq,
    chapterId,
    volumeTitle: null,
    titleJp: `第${seq}話 日本語タイトル`,
    titleZh: `第${seq}章 中文标题`,
    paragraphs,
    gptParagraphs,
    sakuraParagraphs,
    gptGlossaryUuid: null,
    sakuraGlossaryUuid: null,
    lang: "ja",
    primaryUtf8Bytes: computePrimaryUtf8Bytes({
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
    }),
    createAt: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    contentHash: null,
    ...overrides,
  };
}

function makeProgress(
  bookKey: string,
  overrides: Partial<ReadingProgress> = {},
): ReadingProgress {
  const now = "2026-02-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    bookKey,
    source: "local",
    volumeKey: null,
    volumeMergeRev: null,
    sectionIndex: 1,
    chapterId: "ch-1",
    pairIndex: null,
    cfi: null,
    fraction: 0.25,
    displayLabel: "第 1 话 · 25%",
    lastReadAt: now,
    updatedAt: now,
    noveliaHydratedAt: null,
    noveliaLastReadChapterId: null,
    ...overrides,
  };
}

Deno.test("fs_atomic: atomic writes, exclusive create, sweep, sha256, mutex", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "nested", "dir", "data.bin");
    const data = encoder.encode("hello 世界\nline2");
    await atomicWriteBytes(root, target, data);
    assert.deepEqual(await Deno.readFile(target), data);

    // No stray temp file remains after a successful rename.
    const tmpEntries: string[] = [];
    for await (const entry of Deno.readDir(tmpDir(root))) {
      tmpEntries.push(entry.name);
    }
    assert.deepEqual(tmpEntries, []);

    const jsonPath = join(root, "nested", "state.json");
    await atomicWriteJson(root, jsonPath, { a: 1, b: "中文", nested: { ok: true } });
    assert.deepEqual(await readJsonIfExists(jsonPath), {
      a: 1,
      b: "中文",
      nested: { ok: true },
    });
    const rawJson = await Deno.readTextFile(jsonPath);
    assert.ok(rawJson.endsWith("\n"));
    assert.ok(rawJson.includes('\n  "a": 1'));
    assert.equal(await readJsonIfExists(join(root, "missing.json")), null);

    const exclusivePath = join(root, "exclusive.json");
    assert.equal(await writeJsonExclusive(exclusivePath, { version: 1 }), true);
    assert.equal(await writeJsonExclusive(exclusivePath, { version: 2 }), false);
    assert.deepEqual(await readJsonIfExists(exclusivePath), { version: 1 });

    const staging = importStagingDir(root);
    await ensureDir(staging);
    const strayTmp = join(tmpDir(root), "stray.tmp");
    const freshStagingFile = join(staging, "fresh.part");
    const staleStagingFile = join(staging, "stale.part");
    await Deno.writeTextFile(strayTmp, "tmp");
    await Deno.writeTextFile(freshStagingFile, "fresh");
    await Deno.writeTextFile(staleStagingFile, "stale");
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await Deno.utime(staleStagingFile, oldTime, oldTime);

    const removed = await sweepTmpDir(root);
    assert.equal(removed, 2);
    assert.equal(await exists(strayTmp), false);
    assert.equal(await exists(staleStagingFile), false);
    assert.equal(await exists(freshStagingFile), true);
    assert.equal(await exists(staging), true);

    assert.equal(
      await sha256Hex(new Uint8Array()),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(
      await sha256Hex(encoder.encode("abc")),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );

    const mutex = new KeyedMutex();
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;
    await Promise.all(
      [1, 2, 3].map((n) =>
        mutex.withLock("same-key", async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          order.push(n);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active--;
          return n;
        })
      ),
    );
    assert.deepEqual(order, [1, 2, 3]);
    assert.equal(maxActive, 1);
    await assert.rejects(
      () => mutex.withLock("same-key", () => Promise.reject(new Error("boom"))),
      /boom/,
    );
    assert.equal(await mutex.withLock("same-key", () => Promise.resolve(42)), 42);
  });
});

Deno.test("paths: canonical storage path helpers", async () => {
  await withTempDir(async (root) => {
    assert.equal(storeManifestPath(root), join(root, "store.json"));
    assert.equal(tmpDir(root), join(root, ".tmp"));
    assert.equal(importStagingDir(root), join(root, ".tmp", "import-staging"));
    assert.equal(
      webBookDir(root, "Provider", "Novel:1"),
      join(root, "web", safePathSegment("Provider"), safePathSegment("Novel:1")),
    );
    assert.equal(
      webMetaPath(root, "syosetu", "n1"),
      join(root, "web", "syosetu", "n1", "meta.json"),
    );
    assert.equal(
      webChaptersDir(root, "syosetu", "n1"),
      join(root, "web", "syosetu", "n1", "chapters"),
    );
    assert.ok(webPackPath(root, "syosetu", "n1", 3).endsWith("pack-0003.jsonl"));
    assert.equal(
      wenkuBookDir(root, "W1"),
      join(root, "wenku", safePathSegment("W1")),
    );
    assert.equal(wenkuMetaPath(root, "w1"), join(root, "wenku", "w1", "meta.json"));
    assert.equal(
      wenkuVolumesDir(root, "w1"),
      join(root, "wenku", "w1", "volumes"),
    );
    assert.equal(
      wenkuVolumeFilePath(root, "w1", "vol:1", "jsonl"),
      join(root, "wenku", "w1", "volumes", `${safePathSegment("vol:1")}.jsonl`),
    );
    assert.equal(
      wenkuVolumeMetaPath(root, "w1", "vol:1"),
      join(
        root,
        "wenku",
        "w1",
        "volumes",
        `${safePathSegment("vol:1")}.meta.json`,
      ),
    );
    assert.equal(
      localBookDir(root, "Local1"),
      join(root, "local", safePathSegment("Local1")),
    );
    assert.equal(
      localMetaPath(root, "l1"),
      join(root, "local", "l1", "meta.json"),
    );
    assert.equal(
      localChaptersJsonlPath(root, "l1"),
      join(root, "local", "l1", "chapters.jsonl"),
    );
    assert.equal(stateDir(root), join(root, "state"));
    assert.equal(settingsPath(root), join(root, "state", "settings.json"));
    assert.equal(foldersPath(root), join(root, "state", "folders.json"));
    assert.equal(syncStatusPath(root), join(root, "state", "sync-status.json"));
    assert.equal(progressDir(root), join(root, "state", "progress"));
    assert.equal(
      progressPath(root, "wenku:w1"),
      join(root, "state", "progress", `${safeBookKeyFilename("wenku:w1")}.json`),
    );
    assert.equal(fontsDir(root), join(root, "fonts"));
    assert.equal(cacheThumbsDir(join(root, "cache")), join(root, "cache", "thumbs"));
    assert.equal(
      bookDirForKey(root, "web:syosetu:n1"),
      webBookDir(root, "syosetu", "n1"),
    );
    assert.equal(
      bookDirForKey(root, "wenku:w1"),
      wenkuBookDir(root, "w1"),
    );
    assert.equal(
      bookDirForKey(root, "local:l1"),
      localBookDir(root, "l1"),
    );
    assert.throws(() => bookDirForKey(root, "not-a-key"), /Invalid bookKey/);
    assert.equal(toRelPath(root, join(root, "a", "b", "c.json")), "a/b/c.json");
  });
});

Deno.test("jsonl: exact UTF-8 byte offsets with CJK and zero-parse slicing", async () => {
  await withTempDir(async (root) => {
    const packPath = webPackPath(root, "syosetu", "n9669bk", 0);
    const missing = await readJsonlWithOffsets(join(root, "missing.jsonl"));
    assert.deepEqual(missing, []);

    const r1 = makeRecord(0, "ch-0", {
      volumeTitle: "第一章卷",
      gptParagraphs: ["GPT translation 1", "GPT 第二段"],
      gptGlossaryUuid: "glossary-gpt",
    });
    const r2 = makeRecord(1, "ch-1", {
      titleJp: "第二話「日本語」",
      titleZh: "第二章「中文」",
      paragraphs: ["複数行を含む\n段落と絵文字🎉", "😀😀"],
      sakuraParagraphs: ["包含\n换行的段落与表情🎉", "😀😀"],
      sakuraGlossaryUuid: "glossary-sakura",
      contentHash: "abc123",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    const index = await writeJsonlAtomic(root, packPath, [r1, r2]);
    assert.equal(index.length, 2);
    assert.equal(index[0].seq, 0);
    assert.equal(index[0].chapterId, "ch-0");
    assert.equal(index[0].volumeTitle, "第一章卷");
    assert.equal(index[0].titleJp, r1.titleJp ?? null);
    assert.equal(index[0].titleZh, r1.titleZh ?? null);
    assert.equal(index[0].byteOffset, 0);
    assert.equal(index[0].paragraphCount, 2);
    assert.equal(index[0].hasJp, true);
    assert.equal(index[0].hasGpt, true);
    assert.equal(index[0].hasSakura, true);
    assert.equal(index[0].gptGlossaryUuid, "glossary-gpt");
    assert.equal(index[0].sakuraGlossaryUuid, null);
    assert.equal(index[0].primaryUtf8Bytes, r1.primaryUtf8Bytes);
    assert.equal(index[0].updatedAt, r1.updatedAt);
    assert.equal(index[0].contentHash, null);

    assert.equal(index[1].hasGpt, false);
    assert.equal(index[1].hasSakura, true);
    assert.equal(index[1].sakuraGlossaryUuid, "glossary-sakura");
    assert.equal(index[1].contentHash, "abc123");
    assert.equal(index[1].volumeTitle, null);

    const raw = await Deno.readFile(packPath);
    // Multibyte CJK content means byte length is strictly larger than JS char/UTF-16 length.
    assert.ok(index[0].byteLength > JSON.stringify(r1).length);
    for (let i = 0; i < index.length; i++) {
      const line = index[i];
      assert.equal(raw[line.byteOffset + line.byteLength], 0x0a);
      const slice = raw.subarray(line.byteOffset, line.byteOffset + line.byteLength);
      assert.deepEqual(
        JSON.parse(decoder.decode(slice)),
        i === 0 ? r1 : r2,
      );
      const fileSlice = await readJsonlSliceBytes(
        packPath,
        line.byteOffset,
        line.byteLength,
      );
      assert.deepEqual(fileSlice, slice);
      // Zero-parse verification: bytes decode directly to the original JSON line.
      assert.equal(
        decoder.decode(fileSlice),
        JSON.stringify(i === 0 ? r1 : r2),
      );
    }
    assert.equal(index[1].byteOffset, index[0].byteOffset + index[0].byteLength + 1);

    const reread = await readJsonlWithOffsets(packPath);
    assert.equal(reread.length, 2);
    assert.deepEqual(reread[0].record, r1);
    assert.deepEqual(reread[1].record, r2);
    assert.equal(reread[0].byteOffset, index[0].byteOffset);
    assert.equal(reread[0].byteLength, index[0].byteLength);
    assert.equal(reread[1].byteOffset, index[1].byteOffset);
    assert.equal(reread[1].byteLength, index[1].byteLength);

    // CRLF lines are accepted, with byteLength excluding \r\n.
    const crlfPath = join(root, "crlf.jsonl");
    const line1 = JSON.stringify(r1);
    const line2 = JSON.stringify(r2);
    const crlfBytes = encoder.encode(`${line1}\r\n${line2}\r\n`);
    await Deno.writeFile(crlfPath, crlfBytes);
    const crlf = await readJsonlWithOffsets(crlfPath);
    assert.equal(crlf.length, 2);
    assert.deepEqual(crlf[0].record, r1);
    assert.equal(crlf[0].byteOffset, 0);
    assert.equal(crlf[0].byteLength, encoder.encode(line1).byteLength);
    assert.deepEqual(
      await readJsonlSliceBytes(crlfPath, crlf[1].byteOffset, crlf[1].byteLength),
      encoder.encode(line2),
    );
  });
});

Deno.test("jsonl: upsertWebPackRecords merges by chapterId and sorts by seq", async () => {
  await withTempDir(async (root) => {
    const packPath = webPackPath(root, "syosetu", "n9669bk", 1);
    const initialB = makeRecord(20, "ch-b", { titleZh: "B old" });
    const initialD = makeRecord(40, "ch-d", { titleZh: "D" });
    await writeJsonlAtomic(root, packPath, [initialB, initialD]);

    const updatedB = makeRecord(20, "ch-b", { titleZh: "B new" });
    const newC = makeRecord(30, "ch-c", { titleZh: "C" });
    const newA = makeRecord(10, "ch-a", { titleZh: "A" });
    const index = await upsertWebPackRecords(root, packPath, [newC, updatedB, newA]);

    assert.deepEqual(index.map((line) => line.seq), [10, 20, 30, 40]);
    assert.deepEqual(
      index.map((line) => line.chapterId),
      ["ch-a", "ch-b", "ch-c", "ch-d"],
    );
    assert.equal(index[1].titleZh, "B new");
    for (let i = 0; i < index.length; i++) {
      if (i > 0) {
        assert.ok(index[i].byteOffset > index[i - 1].byteOffset);
      }
    }

    const reread = await readJsonlWithOffsets(packPath);
    assert.deepEqual(
      reread.map((entry) => entry.record.chapterId),
      ["ch-a", "ch-b", "ch-c", "ch-d"],
    );
    assert.equal(reread[1].record.titleZh, "B new");
    assert.deepEqual(
      await readJsonlSliceBytes(packPath, index[2].byteOffset, index[2].byteLength),
      encoder.encode(JSON.stringify(newC)),
    );

    // Upsert into a missing pack also creates it in seq order.
    const freshPack = webPackPath(root, "syosetu", "fresh", 0);
    const freshIndex = await upsertWebPackRecords(root, freshPack, [
      makeRecord(2, "x2"),
      makeRecord(1, "x1"),
    ]);
    assert.deepEqual(freshIndex.map((line) => line.seq), [1, 2]);
    assert.equal(freshIndex[0].chapterId, "x1");
  });
});

Deno.test("store: initialization, settings LWW, folders CRUD, progress and deletion", async () => {
  await withTempDir(async (root) => {
    const dataRoot = join(root, "data");
    const cacheDir = join(root, "cache");
    const store = new NovelStore({ dataRoot, cacheDir });

    const manifest = await store.ensureInitialized();
    assert.equal(manifest.formatVersion, 1);
    assert.ok(manifest.storeId.length > 0);
    assert.ok(!Number.isNaN(Date.parse(manifest.createdAt)));

    for (
      const dir of [
        dataRoot,
        join(dataRoot, "web"),
        join(dataRoot, "wenku"),
        join(dataRoot, "local"),
        stateDir(dataRoot),
        progressDir(dataRoot),
        fontsDir(dataRoot),
        tmpDir(dataRoot),
        cacheDir,
        cacheThumbsDir(cacheDir),
      ]
    ) {
      assert.equal(await exists(dir), true, `missing dir ${dir}`);
    }
    assert.equal(await exists(storeManifestPath(dataRoot)), true);
    assert.equal(await exists(settingsPath(dataRoot)), true);
    assert.equal(await exists(foldersPath(dataRoot)), true);

    const manifestAgain = await store.ensureInitialized();
    assert.equal(manifestAgain.storeId, manifest.storeId);

    // Settings defaults exist on disk.
    const defaults = await store.readSettings();
    assert.deepEqual(defaults, createDefaultAppSettings());

    // Patch sync/ui only; reader prefs remain untouched.
    const patched = await store.patchAppSettings({
      sync: { autoSyncIntervalHours: 12 },
      ui: { libraryView: "grid" },
    });
    assert.equal(patched.sync.autoSyncIntervalHours, 12);
    assert.equal(patched.ui.libraryView, "grid");
    assert.deepEqual(patched.readerPrefs, DEFAULT_READER_PREFS);

    const prefs1 = structuredClone(DEFAULT_READER_PREFS);
    prefs1.theme = "slate-dark";
    prefs1.fontSize = 22;
    const r1 = await store.patchReaderPrefs(prefs1, 2000);
    assert.equal(r1.readerPrefsUpdatedAt, 2000);
    assert.equal(r1.readerPrefs.theme, "slate-dark");
    assert.equal(r1.readerPrefs.fontSize, 22);

    // patchReaderPrefs never clobbers sync/ui.
    const afterR1 = await store.readSettings();
    assert.equal(afterR1.sync.autoSyncIntervalHours, 12);
    assert.equal(afterR1.ui.libraryView, "grid");

    // patchAppSettings never clobbers reader prefs.
    await store.patchAppSettings({ ui: { defaultSort: "title" } });
    const afterUiPatch = await store.readSettings();
    assert.equal(afterUiPatch.readerPrefsUpdatedAt, 2000);
    assert.equal(afterUiPatch.readerPrefs.theme, "slate-dark");
    assert.equal(afterUiPatch.sync.autoSyncIntervalHours, 12);
    assert.equal(afterUiPatch.ui.libraryView, "grid");
    assert.equal(afterUiPatch.ui.defaultSort, "title");

    // Stale reader prefs timestamp is rejected.
    const stalePrefs = structuredClone(DEFAULT_READER_PREFS);
    stalePrefs.fontSize = 14;
    stalePrefs.theme = "oled-black";
    const staleResult = await store.patchReaderPrefs(stalePrefs, 1000);
    assert.equal(staleResult.readerPrefsUpdatedAt, 2000);
    assert.equal(staleResult.readerPrefs.fontSize, 22);
    assert.equal(staleResult.readerPrefs.theme, "slate-dark");
    const afterStale = await store.readSettings();
    assert.equal(afterStale.readerPrefs.fontSize, 22);
    assert.equal(afterStale.sync.autoSyncIntervalHours, 12);
    assert.equal(afterStale.ui.defaultSort, "title");

    // Equal timestamp is accepted; reader prefs are sanitized.
    const equalPrefs = structuredClone(prefs1);
    equalPrefs.fontSize = 999;
    const equalResult = await store.patchReaderPrefs(equalPrefs, 2000);
    assert.equal(equalResult.readerPrefsUpdatedAt, 2000);
    assert.equal(equalResult.readerPrefs.fontSize, 28);

    // Folders CRUD and case-exact ensure.
    const initialFolders = await store.readFolders();
    assert.deepEqual(initialFolders.folders, []);
    const f1 = await store.createFolder("  Favorites  ");
    assert.equal(f1.title, "Favorites");
    assert.equal(f1.sortOrder, 0);
    assert.ok(f1.id.length > 0);

    const ensuredSame = await store.ensureFolderByTitle(" Favorites ");
    assert.equal(ensuredSame.id, f1.id);
    const ensuredDifferentCase = await store.ensureFolderByTitle("favorites");
    assert.notEqual(ensuredDifferentCase.id, f1.id);
    assert.equal(ensuredDifferentCase.sortOrder, 1);

    const f3 = await store.createFolder("Later");
    assert.equal(f3.sortOrder, 2);

    const renamed = await store.renameFolder(f1.id, "  Starred ");
    assert.equal(renamed?.title, "Starred");
    assert.equal(await store.renameFolder("missing-id", "X"), null);
    assert.equal(await store.deleteFolder(ensuredDifferentCase.id), true);
    assert.equal(await store.deleteFolder(ensuredDifferentCase.id), false);

    // Durable across a fresh store instance.
    const store2 = new NovelStore({ dataRoot, cacheDir });
    const persistedFolders = await store2.readFolders();
    assert.deepEqual(
      persistedFolders.folders.map((f) => f.title),
      ["Starred", "Later"],
    );
    assert.equal(persistedFolders.folders[0].id, f1.id);

    // Sync status round-trip.
    assert.deepEqual(await store.readSyncStatus(), {
      schemaVersion: 1,
      lastScheduledRunAt: null,
      nextScheduledRunAt: null,
      history: [],
      manualRetryQueue: [],
    });
    const syncStatus: SyncStatusDiskState = {
      schemaVersion: 1,
      lastScheduledRunAt: "2026-02-01T00:00:00.000Z",
      nextScheduledRunAt: "2026-02-02T00:00:00.000Z",
      history: [{
        jobId: "job-1",
        scope: "full",
        trigger: "manual",
        startedAt: "2026-01-31T23:00:00.000Z",
        finishedAt: "2026-01-31T23:10:00.000Z",
        status: "completed",
        booksChecked: 2,
        booksUpdated: 1,
        chaptersDownloaded: 3,
        volumesMerged: 0,
        warningsCount: 0,
        errorMessage: null,
      }],
      manualRetryQueue: [],
    };
    await store.writeSyncStatus(syncStatus);
    assert.deepEqual(await store.readSyncStatus(), syncStatus);

    // Progress write/read and hydrateProgressOnce non-overwrite guarantee.
    const localKey = makeLocalBookKey("local-1");
    assert.equal(await store.readProgress(localKey), null);
    const localProgress = makeProgress(localKey, { fraction: 0.4 });
    await store.writeProgress(localProgress);
    assert.deepEqual(await store.readProgress(localKey), localProgress);

    const hydrated = makeProgress(localKey, {
      source: "novelia-hydrated",
      chapterId: "remote-chapter",
      noveliaHydratedAt: "2026-01-01T00:00:00.000Z",
      noveliaLastReadChapterId: "remote-chapter",
      lastReadAt: "2025-12-01T00:00:00.000Z",
      fraction: 0.9,
    });
    assert.equal(await store.hydrateProgressOnce(hydrated), false);
    assert.deepEqual(await store.readProgress(localKey), localProgress);

    const hydrateKey = makeWenkuBookKey("w-hydrate");
    const initialHydration = makeProgress(hydrateKey, {
      source: "novelia-hydrated",
      chapterId: "c-initial",
      noveliaLastReadChapterId: "c-initial",
    });
    assert.equal(await store.hydrateProgressOnce(initialHydration), true);
    assert.deepEqual(await store.readProgress(hydrateKey), initialHydration);
    const secondHydration = makeProgress(hydrateKey, {
      source: "novelia-hydrated",
      chapterId: "c-other",
      noveliaLastReadChapterId: "c-other",
    });
    assert.equal(await store.hydrateProgressOnce(secondHydration), false);
    assert.deepEqual(await store.readProgress(hydrateKey), initialHydration);

    // Book metadata, sidecar, and deleteBookDirectory.
    const wenkuId = "w-delete";
    const wenkuKey = makeWenkuBookKey(wenkuId);
    const wenkuMeta: WenkuNovelDiskMeta = {
      schemaVersion: 1,
      bookKey: wenkuKey,
      wenkuId,
      title: "テスト文庫",
      titleZh: "测试文库",
      coverUrl: null,
      coverFile: null,
      authors: ["Author"],
      artists: [],
      keywords: [],
      publisher: null,
      imprint: null,
      latestPublishAt: null,
      level: "general",
      introduction: "intro",
      webIds: [],
      glossary: {},
      bibVolumes: [],
      remoteVolumes: [],
      localFolders: [],
      foldersHydratedAt: null,
      autoSyncEnabled: true,
      addedAt: "2026-01-01T00:00:00.000Z",
      syncedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await store.writeWenkuMeta(wenkuMeta);
    assert.deepEqual(await store.readWenkuMeta(wenkuId), wenkuMeta);

    const volumeKey = "vol-1";
    const sidecar: WenkuVolumeSidecarMeta = {
      schemaVersion: 1,
      volumeId: "vid-1",
      volumeKey,
      file: `${safePathSegment(volumeKey)}.jsonl`,
      format: "jsonl",
      planAVersion: 1,
      mergeRev: 1,
      sourceCounts: { total: 2, gpt: 1, sakura: 1 },
      includedLangs: ["gpt", "sakura", "jp"],
      fileSize: 123,
      sha256: "deadbeef",
      builtAt: "2026-01-01T00:00:00.000Z",
      toc: [],
    };
    await store.writeWenkuVolumeSidecar(wenkuId, sidecar);
    assert.deepEqual(await store.readWenkuVolumeSidecar(wenkuId, volumeKey), sidecar);

    const volumeFilePath = wenkuVolumeFilePath(dataRoot, wenkuId, volumeKey, "jsonl");
    await ensureDir(wenkuVolumesDir(dataRoot, wenkuId));
    await Deno.writeTextFile(volumeFilePath, "volume-bytes");
    await store.writeProgress(makeProgress(wenkuKey));
    assert.equal(await exists(wenkuBookDir(dataRoot, wenkuId)), true);
    assert.equal(await exists(progressPath(dataRoot, wenkuKey)), true);

    await store.deleteBookDirectory(wenkuKey);
    assert.equal(await exists(wenkuBookDir(dataRoot, wenkuId)), false);
    assert.equal(await exists(progressPath(dataRoot, wenkuKey)), false);
    assert.equal(await store.readWenkuMeta(wenkuId), null);
    assert.equal(await store.readProgress(wenkuKey), null);
    // Deleting an already-missing directory is a no-op.
    await store.deleteBookDirectory(wenkuKey);

    const webId = "n-web";
    const webKey = makeWebBookKey("syosetu", webId);
    const webMeta: WebNovelDiskMeta = {
      schemaVersion: 1,
      bookKey: webKey,
      providerId: "syosetu",
      novelId: webId,
      wenkuId: null,
      titleJp: "Web作品",
      titleZh: "网络作品",
      authors: [{ name: "Author", link: null }],
      type: "连载中",
      attentions: [],
      keywords: [],
      introductionJp: "",
      introductionZh: null,
      glossary: {},
      toc: [],
      chapterSeqMap: {},
      nextChapterSeq: 0,
      localFolders: [],
      foldersHydratedAt: null,
      autoSyncEnabled: true,
      syncComplete: false,
      syncWatermark: {
        total: 0,
        jp: 0,
        gpt: 0,
        sakura: 0,
        remoteUpdateAt: null,
      },
      addedAt: "2026-01-01T00:00:00.000Z",
      syncedAt: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await store.writeWebMeta(webMeta);
    assert.deepEqual(await store.readWebMeta("syosetu", webId), webMeta);

    const localId = "local-meta";
    const localKey2 = makeLocalBookKey(localId);
    const localMeta: LocalBookDiskMeta = {
      schemaVersion: 1,
      bookKey: localKey2,
      localId,
      title: "本地书",
      authors: [],
      introduction: "",
      language: "zh",
      format: "txt",
      originalFile: "original.txt",
      originalFilename: "book.txt",
      originalSha256: "hash",
      coverFile: null,
      localFolders: [],
      tags: [],
      addedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    await store.writeLocalMeta(localMeta);
    assert.deepEqual(await store.readLocalMeta(localId), localMeta);
    assert.equal(await store.readWebMeta("syosetu", "absent"), null);
    assert.equal(await store.readWenkuMeta("absent"), null);
    assert.equal(await store.readLocalMeta("absent"), null);
    assert.equal(await store.readWenkuVolumeSidecar("absent", "v"), null);
  });
});

Deno.test("store: font scanner, saveFont validation, resolve and delete", async () => {
  await withTempDir(async (root) => {
    const dataRoot = join(root, "data");
    const cacheDir = join(root, "cache");
    const store = new NovelStore({ dataRoot, cacheDir });
    await store.ensureInitialized();

    const bytes = encoder.encode("fake-font-bytes");
    const info = await store.saveFont("TestFont.ttf", bytes);
    assert.equal(info.filename, "TestFont.ttf");
    assert.equal(info.familyName, "TestFont");
    assert.equal(info.format, "ttf");
    assert.equal(info.sizeBytes, bytes.byteLength);
    assert.equal(info.id, safePathSegment("TestFont.ttf"));
    assert.match(info.etag, /^\d+-\d+$/);
    assert.deepEqual(
      await Deno.readFile(join(fontsDir(dataRoot), "TestFont.ttf")),
      bytes,
    );

    await assert.rejects(() => store.saveFont("bad.exe", bytes));
    await assert.rejects(() => store.saveFont("../evil.ttf", bytes));
    await assert.rejects(() => store.saveFont("dir/evil.ttf", bytes));
    await assert.rejects(() => store.saveFont("dir\\evil.ttf", bytes));
    await assert.rejects(() => store.saveFont("", bytes));

    // Manual files: .ttc/.otc are skipped with ttc_unsupported, unknown ext unsupported_ext.
    const fontsPath = fontsDir(dataRoot);
    await Deno.writeFile(join(fontsPath, "Collection.ttc"), new Uint8Array([1, 2, 3]));
    await Deno.writeFile(join(fontsPath, "Other.OTC"), new Uint8Array([1, 2, 3]));
    await Deno.writeFile(join(fontsPath, "notes.txt"), encoder.encode("not a font"));

    const scanned = await store.scanFonts();
    assert.equal(scanned.fonts.length, 1);
    assert.deepEqual(scanned.fonts[0], info);
    assert.deepEqual(scanned.skipped, [
      { filename: "Collection.ttc", reason: "ttc_unsupported" },
      { filename: "Other.OTC", reason: "ttc_unsupported" },
      { filename: "notes.txt", reason: "unsupported_ext" },
    ]);

    const resolved = await store.resolveFontPath(info.id);
    assert.ok(resolved);
    assert.equal(resolved.path, join(fontsPath, "TestFont.ttf"));
    assert.deepEqual(resolved.info, info);
    assert.equal(await store.resolveFontPath("nonexistent-font-id"), null);
    assert.equal(await store.resolveFontPath("../TestFont.ttf"), null);

    assert.equal(await store.deleteFont(info.id), true);
    assert.equal(await store.deleteFont(info.id), false);
    assert.equal(await exists(join(fontsPath, "TestFont.ttf")), false);
    assert.equal((await store.scanFonts()).fonts.length, 0);

    // Saving a woff2 updates scanner output; uppercase extension is normalized.
    const woff2Bytes = new Uint8Array([4, 5, 6, 7]);
    const woff2Info = await store.saveFont("second-font.WOFF2", woff2Bytes);
    assert.equal(woff2Info.format, "woff2");
    assert.equal(woff2Info.familyName, "second-font");
    const scan2 = await store.scanFonts();
    assert.equal(scan2.fonts.length, 1);
    assert.equal(scan2.fonts[0].id, woff2Info.id);
  });
});

Deno.test("store: cover resolution, traversal rejection, and mime types", async () => {
  await withTempDir(async (root) => {
    const dataRoot = join(root, "data");
    const cacheDir = join(root, "cache");
    const store = new NovelStore({ dataRoot, cacheDir });
    await store.ensureInitialized();

    const localKey = makeLocalBookKey("local-cover");
    const localDir = localBookDir(dataRoot, "local-cover");
    await ensureDir(localDir);
    const coverBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await Deno.writeFile(join(localDir, "cover.png"), coverBytes);

    const resolved = await store.resolveCoverFile(localKey, "cover.png");
    assert.ok(resolved);
    assert.equal(resolved.absPath, join(localDir, "cover.png"));
    assert.equal(resolved.mimeType, "image/png");
    assert.equal(resolved.size, coverBytes.byteLength);
    assert.ok(Number.isFinite(resolved.mtimeMs));
    assert.match(resolved.etag, /^\d+-\d+$/);

    // Wenku cover resolution works under the wenku book directory.
    const wenkuKey = makeWenkuBookKey("w-cover");
    const wenkuDir = wenkuBookDir(dataRoot, "w-cover");
    await ensureDir(wenkuDir);
    await Deno.writeFile(join(wenkuDir, "portrait.JPG"), new Uint8Array([1, 2]));
    const wenkuCover = await store.resolveCoverFile(wenkuKey, "portrait.JPG");
    assert.ok(wenkuCover);
    assert.equal(wenkuCover.mimeType, "image/jpeg");

    // Missing/traversal/web cases return null.
    await Deno.writeFile(join(dataRoot, "secret.png"), coverBytes);
    assert.equal(await store.resolveCoverFile(localKey, null), null);
    assert.equal(await store.resolveCoverFile(localKey, "missing.png"), null);
    assert.equal(await store.resolveCoverFile(localKey, "../secret.png"), null);
    assert.equal(await store.resolveCoverFile(localKey, "sub/../../secret.png"), null);
    assert.equal(await store.resolveCoverFile(localKey, "..\\secret.png"), null);
    assert.equal(await store.resolveCoverFile(localKey, "/etc/passwd"), null);
    assert.equal(await store.resolveCoverFile("web:syosetu:n1", "cover.png"), null);
    assert.equal(await store.resolveCoverFile("invalid-key", "cover.png"), null);

    assert.equal(store.mimeTypeForExt(".jpg"), "image/jpeg");
    assert.equal(store.mimeTypeForExt("jpeg"), "image/jpeg");
    assert.equal(store.mimeTypeForExt(".PNG"), "image/png");
    assert.equal(store.mimeTypeForExt(".webp"), "image/webp");
    assert.equal(store.mimeTypeForExt(".gif"), "image/gif");
    assert.equal(store.mimeTypeForExt(".avif"), "image/avif");
    assert.equal(store.mimeTypeForExt(".svg"), "image/svg+xml");
    assert.equal(store.mimeTypeForExt(".bmp"), "application/octet-stream");
  });
});

Deno.test("regressions: idempotent pure-ASCII safePathSegment, live ensureInitialized preserves fresh .tmp, updateSyncStatus preserves manualRetryQueue", async () => {
  await withTempDir(async (root) => {
    // 1. Japanese long Wenku volume names must produce pure [a-z0-9._-] without % and stay 100% idempotent.
    const jpVol1 =
      "城塞幼女シルヴィア ～実は万能な生活魔術を使って見捨てられた都市を発展させます～ 1【電子限定おまけ付き】 (GCノベルズ) ";
    const jpVol2 =
      "城塞幼女シルヴィア ～実は万能な生活魔術を使って見捨てられた都市を発展させます～ 2【電子限定おまけ付き】 (GCノベルズ) ";
    const seg1 = safePathSegment(jpVol1);
    const seg2 = safePathSegment(jpVol2);
    assert.match(seg1, /^[a-z0-9._-]+$/);
    assert.match(seg2, /^[a-z0-9._-]+$/);
    assert.equal(seg1.includes("%"), false);
    assert.equal(safePathSegment(seg1), seg1);
    assert.notEqual(seg1, seg2);
    assert.notEqual(safePathSegment("Novel"), safePathSegment("novel"));

    // 2. Second ensureInitialized() during live runtime must never delete fresh in-flight .tmp files.
    const dataRoot = join(root, "data");
    const store = new NovelStore({ dataRoot, cacheDir: join(root, "cache") });
    await store.ensureInitialized({ sweepAllTmp: true });
    const inFlightTmp = join(tmpDir(dataRoot), "in-flight.tmp");
    const staleTmp = join(tmpDir(dataRoot), "stale.tmp");
    await Deno.writeTextFile(inFlightTmp, "writing");
    await Deno.writeTextFile(staleTmp, "old");
    const oldTime = new Date(Date.now() - 30 * 60 * 1000);
    await Deno.utime(staleTmp, oldTime, oldTime);

    await store.ensureInitialized();
    assert.equal(await exists(inFlightTmp), true);
    assert.equal(await exists(staleTmp), false);

    // 3. updateSyncStatus / readSyncStatus preserves manualRetryQueue across scheduler updates.
    await store.writeSyncStatus({
      schemaVersion: 1,
      lastScheduledRunAt: null,
      nextScheduledRunAt: null,
      history: [],
      manualRetryQueue: [
        {
          bookKey: "web:syosetu:n1",
          lane: "web",
          title: "Test",
          mode: "delta",
          attempts: 3,
          firstFailedAt: "2026-01-01T00:00:00.000Z",
          lastFailedAt: "2026-01-01T00:01:00.000Z",
          lastErrorCode: "NETWORK",
          lastErrorMessage: "timeout",
        },
      ],
    });
    await store.updateSyncStatus((disk) => ({
      ...disk,
      nextScheduledRunAt: "2026-01-02T00:00:00.000Z",
    }));
    const after = await store.readSyncStatus();
    assert.equal(after.nextScheduledRunAt, "2026-01-02T00:00:00.000Z");
    assert.equal(after.manualRetryQueue?.length, 1);
    assert.equal(after.manualRetryQueue?.[0].bookKey, "web:syosetu:n1");
  });
});
