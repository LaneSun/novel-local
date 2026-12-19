// Tests for LocalImportService: two-step TXT/EPUB import, staging cleanup,
// metadata patching, zero-drift reconciliation, and cold rebuild verification.

import assert from "node:assert/strict";
import { join } from "@std/path";
import { strToU8, zipSync } from "fflate";
import type {
  BookPatchRequest,
  BookSummaryDto,
} from "@shared/api.ts";
import type {
  FolderDefinition,
  LocalBookDiskMeta,
  TxtSplitConfig,
  WebNovelDiskMeta,
  WenkuNovelDiskMeta,
} from "@shared/models.ts";
import {
  makeLocalBookKey,
  makeWebBookKey,
  makeWenkuBookKey,
  parseBookKey,
} from "@shared/models.ts";
import { LibraryDb } from "../server/db/library_db.ts";
import { LibraryRebuilder } from "../server/db/rebuilder.ts";
import { SearchDb } from "../server/db/search_db.ts";
import {
  ImportServiceError,
  LocalImportService,
} from "../server/import/importer.ts";
import { computeTxtFingerprint, SUPPORTED_TXT_ENCODINGS } from "../server/import/txt_parser.ts";
import { atomicWriteBytes, sha256Hex } from "../server/storage/fs_atomic.ts";
import { readJsonlWithOffsets } from "../server/storage/jsonl.ts";
import {
  importStagingDir,
  localBookDir,
  localChaptersJsonlPath,
  localMetaPath,
  toRelPath,
  webMetaPath,
  wenkuBookDir,
  wenkuMetaPath,
} from "../server/storage/paths.ts";
import { NovelStore } from "../server/storage/store.ts";

const encoder = new TextEncoder();

async function withTempDir(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "novel-importer-test-" });
  try {
    await fn(root);
  } finally {
    try {
      await Deno.remove(root, { recursive: true });
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

async function assertImportError(
  fn: () => Promise<unknown>,
  expected: { code: string; status: number },
): Promise<ImportServiceError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(
      err instanceof ImportServiceError,
      `expected ImportServiceError, got ${err}`,
    );
    assert.equal(err.code, expected.code);
    assert.equal(err.status, expected.status);
    return err;
  }
  assert.fail(`expected ImportServiceError ${expected.code}`);
}

interface TestEnv {
  root: string;
  dataRoot: string;
  cacheDir: string;
  store: NovelStore;
  libraryDb: LibraryDb;
  searchDb: SearchDb;
  rebuilder: LibraryRebuilder;
  service: LocalImportService;
  folderA: FolderDefinition;
  folderB: FolderDefinition;
}

interface SeedContext {
  store: NovelStore;
  dataRoot: string;
  folderA: FolderDefinition;
  folderB: FolderDefinition;
}

async function createEnv(
  root: string,
  seed?: (ctx: SeedContext) => Promise<void>,
): Promise<TestEnv> {
  const dataRoot = join(root, "NovelStore");
  const cacheDir = join(dataRoot, ".cache");
  const store = new NovelStore({ dataRoot, cacheDir });
  await store.ensureInitialized();
  const folderA = await store.createFolder("收藏");
  const folderB = await store.createFolder("阅读");
  if (seed) {
    await seed({ store, dataRoot, folderA, folderB });
  }
  const libraryDb = new LibraryDb(cacheDir);
  const searchDb = new SearchDb(cacheDir);
  const rebuilder = new LibraryRebuilder({ store, libraryDb, searchDb });
  await rebuilder.startupBoot();
  await rebuilder.waitForPhase2();
  const service = new LocalImportService({ store, libraryDb, searchDb });
  return {
    root,
    dataRoot,
    cacheDir,
    store,
    libraryDb,
    searchDb,
    rebuilder,
    service,
    folderA,
    folderB,
  };
}

async function withEnv(
  fn: (env: TestEnv) => Promise<void>,
  seed?: (ctx: SeedContext) => Promise<void>,
): Promise<void> {
  await withTempDir(async (root) => {
    const env = await createEnv(root, seed);
    try {
      await fn(env);
    } finally {
      try {
        env.libraryDb.close();
      } catch {
        // Ignore close errors during teardown.
      }
      try {
        env.searchDb.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  });
}

function localIdFromKey(bookKey: string): string {
  const parsed = parseBookKey(bookKey);
  assert.ok(parsed && parsed.kind === "local", `not a local key: ${bookKey}`);
  return parsed.localId;
}

async function assertTrackedMatch(
  libraryDb: LibraryDb,
  dataRoot: string,
  absPath: string,
  kind: string,
  bookKey: string,
): Promise<void> {
  const tracked = libraryDb.getAllTrackedFiles();
  const relPath = toRelPath(dataRoot, absPath);
  const entry = tracked.get(relPath);
  assert.ok(entry, `missing tracked file ${relPath}`);
  assert.equal(entry.kind, kind);
  assert.equal(entry.bookKey, bookKey);
  const stat = await Deno.stat(absPath);
  assert.equal(entry.size, stat.size);
  assert.equal(entry.mtimeMs, Math.trunc(stat.mtime?.getTime() ?? 0));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SHIFT_JIS_TEXT =
  "第一章 始まり\n吾輩は猫である。名前はまだ無い。\nこれは日本語の小説のテキストです。";
const SHIFT_JIS_BYTES = new Uint8Array([
  145,
  230,
  136,
  234,
  143,
  205,
  32,
  142,
  110,
  130,
  220,
  130,
  232,
  10,
  140,
  225,
  148,
  121,
  130,
  205,
  148,
  76,
  130,
  197,
  130,
  160,
  130,
  233,
  129,
  66,
  150,
  188,
  145,
  79,
  130,
  205,
  130,
  220,
  130,
  190,
  150,
  179,
  130,
  162,
  129,
  66,
  10,
  130,
  177,
  130,
  234,
  130,
  205,
  147,
  250,
  150,
  123,
  140,
  234,
  130,
  204,
  143,
  172,
  144,
  224,
  130,
  204,
  131,
  101,
  131,
  76,
  131,
  88,
  131,
  103,
  130,
  197,
  130,
  183,
  129,
  66,
]);

const GBK_TEXT =
  "第一章 开始\n这是一个中文小说的测试文本。我们在这里讲述一个关于冒险的故事。\n";
const GBK_BYTES = new Uint8Array([
  181,
  218,
  210,
  187,
  213,
  194,
  32,
  191,
  170,
  202,
  188,
  10,
  213,
  226,
  202,
  199,
  210,
  187,
  184,
  246,
  214,
  208,
  206,
  196,
  208,
  161,
  203,
  181,
  181,
  196,
  178,
  226,
  202,
  212,
  206,
  196,
  177,
  190,
  161,
  163,
  206,
  210,
  195,
  199,
  212,
  218,
  213,
  226,
  192,
  239,
  189,
  178,
  202,
  246,
  210,
  187,
  184,
  246,
  185,
  216,
  211,
  218,
  195,
  176,
  207,
  213,
  181,
  196,
  185,
  202,
  202,
  194,
  161,
  163,
  10,
]);

const UTF8_TEXT = [
  "第一章 初见",
  "这是第一章的正文内容。",
  "第二章 再会",
  "这是第二章的正文内容。",
].join("\n");

const PNG_COVER_BYTES = new Uint8Array([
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
]);

const JPG_COVER_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

function makeZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const zippable: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(files)) {
    zippable[name] = typeof data === "string" ? strToU8(data) : data;
  }
  return zipSync(zippable);
}

function baseEpubFiles(): Record<string, string | Uint8Array> {
  return {
    "mimetype": "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    "OEBPS/content.opf": `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>星のテスト</dc:title>
    <dc:creator>テスト著者</dc:creator>
    <dc:creator>第二著者</dc:creator>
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
</package>`,
    "OEBPS/toc.ncx": `<?xml version="1.0" encoding="UTF-8"?>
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
</ncx>`,
    "OEBPS/images/cover.png": PNG_COVER_BYTES,
    "OEBPS/Text/ch1.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第一章</title></head>
<body>
  <h1>第一章 魔法</h1>
  <p>魔法少女の物語が始まる。</p>
</body>
</html>`,
    "OEBPS/Text/ch2.xhtml": `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>第二章</title></head>
<body>
  <h1>第二章 普通</h1>
  <p>第二章の本文です。</p>
</body>
</html>`,
  };
}

function makeEpub(): Uint8Array {
  return makeZip(baseEpubFiles());
}

function makeDrmEpub(): Uint8Array {
  const files = baseEpubFiles();
  files["META-INF/encryption.xml"] = `<?xml version="1.0" encoding="UTF-8"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container"
  xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/Text/ch1.xhtml"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>`;
  return makeZip(files);
}

// ---------------------------------------------------------------------------
// TXT import tests
// ---------------------------------------------------------------------------

Deno.test("TXT: preview, repreview, commit, exact files/DB rows, and duplicate detection", async () => {
  await withEnv(async (env) => {
    const filename = "[测试作者] 本地小说.txt";
    const bytes = encoder.encode(UTF8_TEXT);
    const expectedSha = await sha256Hex(bytes);

    const preview = await env.service.previewUpload({
      filename,
      bytes,
    });
    assert.match(preview.importToken, /^[0-9A-HJKMNP-TV-Z]{26}$/i);
    assert.equal(preview.format, "txt");
    assert.equal(preview.originalFilename, filename);
    assert.equal(preview.fileSize, bytes.byteLength);
    assert.equal(preview.sha256, expectedSha);
    assert.equal(preview.duplicateBookKey, null);
    assert.equal(preview.suggestedTitle, "本地小说");
    assert.deepEqual(preview.suggestedAuthors, ["测试作者"]);
    assert.equal(preview.suggestedLanguage, "zh");
    assert.equal(preview.hasCover, false);
    assert.equal(preview.epub, undefined);
    assert.deepEqual(preview.warnings, []);
    assert.ok(preview.txt);
    assert.equal(preview.txt.detectedEncoding, "utf-8");
    assert.equal(preview.txt.effectiveEncoding, "utf-8");
    assert.deepEqual(
      preview.txt.encodingCandidates,
      Array.from(SUPPORTED_TXT_ENCODINGS),
    );
    assert.equal(preview.txt.snippet, UTF8_TEXT.slice(0, 600));
    assert.equal(preview.txt.splitPreset, "auto");
    assert.equal(preview.txt.customRegex, null);
    assert.equal(preview.txt.chapterCount, 2);
    assert.deepEqual(preview.txt.sampleToc, [
      { index: 0, title: "第一章 初见", volumeTitle: null },
      { index: 1, title: "第二章 再会", volumeTitle: null },
    ]);

    const stagingDir = importStagingDir(env.dataRoot);
    const rawPath = join(stagingDir, `${preview.importToken}.raw`);
    const metaPath = join(stagingDir, `${preview.importToken}.meta.json`);
    assert.equal(await pathExists(rawPath), true);
    assert.equal(await pathExists(metaPath), true);
    assert.deepEqual(await Deno.readFile(rawPath), bytes);
    const stagingMeta = JSON.parse(await Deno.readTextFile(metaPath));
    assert.equal(stagingMeta.token, preview.importToken);
    assert.equal(stagingMeta.originalFilename, filename);
    assert.equal(stagingMeta.format, "txt");
    assert.equal(stagingMeta.fileSize, bytes.byteLength);
    assert.equal(stagingMeta.sha256, expectedSha);
    assert.equal(typeof stagingMeta.createdAtMs, "number");

    // Repreview reuses the exact same token and bytes with new options.
    const repreview = await env.service.repreviewStaging({
      importToken: preview.importToken,
      encodingOverride: "utf-8",
      splitPreset: "chunk-only",
    });
    assert.equal(repreview.importToken, preview.importToken);
    assert.equal(repreview.originalFilename, filename);
    assert.equal(repreview.sha256, expectedSha);
    assert.equal(repreview.duplicateBookKey, null);
    assert.ok(repreview.txt);
    assert.equal(repreview.txt.effectiveEncoding, "utf-8");
    assert.equal(repreview.txt.splitPreset, "chunk-only");
    assert.equal(repreview.txt.chapterCount, 1);
    assert.equal(repreview.txt.sampleToc[0]?.title, "第 1 节");
    assert.deepEqual(await Deno.readFile(rawPath), bytes);

    await assertImportError(
      () =>
        env.service.repreviewStaging({
          importToken: preview.importToken,
          splitPreset: "custom",
          customRegex: "[",
        }),
      { code: "INVALID_CUSTOM_REGEX", status: 400 },
    );

    const summary = await env.service.commitImport({
      importToken: preview.importToken,
      title: "  自定义标题  ",
      authors: ["作者甲", "作者乙"],
      introduction: "书籍简介",
      language: "zh",
      folders: [env.folderA.id, "missing-folder", env.folderA.id],
      tags: [" 标签1 ", "标签1", "", "tag2"],
      encodingOverride: null,
      splitPreset: "auto",
      customRegex: null,
    });

    assert.ok(summary.bookKey.startsWith("local:"));
    assert.equal(summary.kind, "local");
    assert.equal(summary.localFormat, "txt");
    assert.equal(summary.title, "自定义标题");
    assert.deepEqual(summary.authors, ["作者甲", "作者乙"]);
    assert.deepEqual(summary.folders, [env.folderA.id]);
    assert.deepEqual(summary.folderTitles, [env.folderA.title]);
    assert.equal(summary.hasCover, false);
    assert.equal(summary.localUnitCount, 2);

    assert.equal(await pathExists(rawPath), false);
    assert.equal(await pathExists(metaPath), false);

    const localId = localIdFromKey(summary.bookKey);
    const meta = await env.store.readLocalMeta(localId);
    assert.ok(meta);
    assert.equal(meta.bookKey, summary.bookKey);
    assert.equal(meta.localId, localId);
    assert.equal(meta.title, "自定义标题");
    assert.deepEqual(meta.authors, ["作者甲", "作者乙"]);
    assert.equal(meta.introduction, "书籍简介");
    assert.equal(meta.language, "zh");
    assert.equal(meta.format, "txt");
    assert.equal(meta.originalFile, "original.txt");
    assert.equal(meta.originalFilename, filename);
    assert.equal(meta.originalSha256, expectedSha);
    assert.equal(meta.coverFile, null);
    assert.equal(meta.detectedEncoding, "utf-8");
    assert.equal(meta.encodingOverride, null);
    assert.deepEqual(meta.txtSplitConfig, {
      preset: "auto",
      customRegex: null,
      fallbackChars: 12_000,
    });
    assert.equal(meta.chapterCount, 2);
    assert.equal(
      meta.chaptersFingerprint,
      await computeTxtFingerprint(expectedSha, "utf-8", {
        preset: "auto",
        customRegex: null,
        fallbackChars: 12_000,
      }),
    );
    assert.deepEqual(meta.localFolders, [env.folderA.id]);
    assert.deepEqual(meta.tags, ["标签1", "tag2"]);
    assert.equal(meta.addedAt, meta.updatedAt);

    const bookDir = localBookDir(env.dataRoot, localId);
    const originalPath = join(bookDir, "original.txt");
    const chaptersPath = localChaptersJsonlPath(env.dataRoot, localId);
    assert.deepEqual(await Deno.readFile(originalPath), bytes);
    const entries = await readJsonlWithOffsets(chaptersPath);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].record.seq, 0);
    assert.equal(entries[0].record.chapterId, "ch-0001");
    assert.equal(entries[0].record.titleJp, "第一章 初见");
    assert.equal(entries[0].record.titleZh, "第一章 初见");
    assert.deepEqual(entries[0].record.paragraphs, ["这是第一章的正文内容。"]);
    assert.equal(entries[0].record.gptParagraphs, null);
    assert.equal(entries[0].record.sakuraParagraphs, null);
    assert.equal(entries[0].record.lang, "zh");
    assert.equal(entries[0].record.updatedAt, meta.updatedAt);
    assert.equal(entries[1].record.seq, 1);
    assert.equal(entries[1].record.chapterId, "ch-0002");
    assert.equal(entries[1].record.titleJp, "第二章 再会");

    const sections = env.libraryDb.getJsonlSections(summary.bookKey, "");
    assert.equal(sections.length, 2);
    assert.equal(sections[0].sectionIndex, 0);
    assert.equal(sections[0].chapterId, "ch-0001");
    assert.equal(sections[0].titleJp, "第一章 初见");
    assert.equal(sections[0].byteOffset, entries[0].byteOffset);
    assert.equal(sections[0].byteLength, entries[0].byteLength);
    assert.equal(sections[0].hasJp, true);
    assert.equal(sections[0].hasGpt, false);
    assert.equal(sections[0].hasSakura, false);
    assert.equal(sections[1].sectionIndex, 1);
    assert.equal(sections[1].chapterId, "ch-0002");

    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      originalPath,
      "local_original",
      summary.bookKey,
    );
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      chaptersPath,
      "local_chapters",
      summary.bookKey,
    );
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      localMetaPath(env.dataRoot, localId),
      "local_meta",
      summary.bookKey,
    );

    // Duplicate SHA-256 is surfaced on the second preview.
    const duplicatePreview = await env.service.previewUpload({
      filename,
      bytes,
    });
    assert.notEqual(duplicatePreview.importToken, preview.importToken);
    assert.equal(duplicatePreview.duplicateBookKey, summary.bookKey);
    assert.equal(duplicatePreview.sha256, expectedSha);
    assert.equal(
      duplicatePreview.warnings.some((warning) =>
        warning.includes(summary.bookKey)
      ),
      true,
    );
  });
});

Deno.test("TXT: Shift-JIS / GBK encoding detection, repreview overrides, and commit", async () => {
  await withEnv(async (env) => {
    const jpPreview = await env.service.previewUpload({
      filename: "吾輩は猫である.txt",
      bytes: SHIFT_JIS_BYTES,
    });
    assert.equal(jpPreview.suggestedTitle, "吾輩は猫である");
    assert.deepEqual(jpPreview.suggestedAuthors, []);
    assert.equal(jpPreview.suggestedLanguage, "ja");
    assert.ok(jpPreview.txt);
    assert.equal(jpPreview.txt.detectedEncoding, "shift_jis");
    assert.equal(jpPreview.txt.effectiveEncoding, "shift_jis");
    assert.equal(jpPreview.txt.snippet, SHIFT_JIS_TEXT.slice(0, 600));
    assert.equal(jpPreview.txt.chapterCount, 1);
    assert.equal(jpPreview.txt.sampleToc[0]?.title, "第一章 始まり");

    const repreview = await env.service.repreviewStaging({
      importToken: jpPreview.importToken,
      encodingOverride: "euc-jp",
      splitPreset: "chunk-only",
    });
    assert.equal(repreview.importToken, jpPreview.importToken);
    assert.ok(repreview.txt);
    assert.equal(repreview.txt.detectedEncoding, "shift_jis");
    assert.equal(repreview.txt.effectiveEncoding, "euc-jp");
    assert.equal(repreview.txt.splitPreset, "chunk-only");
    assert.notEqual(repreview.txt.snippet, jpPreview.txt.snippet);

    await assertImportError(
      () =>
        env.service.repreviewStaging({
          importToken: jpPreview.importToken,
          encodingOverride: "not-an-encoding",
        }),
      { code: "UNSUPPORTED_ENCODING", status: 400 },
    );

    const summary = await env.service.commitImport({
      importToken: jpPreview.importToken,
      title: "吾輩は猫である",
      authors: ["夏目漱石"],
      language: "ja",
      folders: [env.folderA.id],
      tags: ["日本", "经典"],
      encodingOverride: "shift_jis",
      splitPreset: "auto",
    });
    const localId = localIdFromKey(summary.bookKey);
    const meta = await env.store.readLocalMeta(localId);
    assert.ok(meta);
    assert.equal(meta.detectedEncoding, "shift_jis");
    assert.equal(meta.encodingOverride, "shift_jis");
    assert.equal(meta.language, "ja");
    assert.equal(meta.chapterCount, 1);
    assert.deepEqual(
      await Deno.readFile(join(localBookDir(env.dataRoot, localId), "original.txt")),
      SHIFT_JIS_BYTES,
    );
    const records = await readJsonlWithOffsets(
      localChaptersJsonlPath(env.dataRoot, localId),
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].record.titleJp, "第一章 始まり");
    assert.equal(records[0].record.titleZh, null);
    assert.deepEqual(records[0].record.paragraphs, [
      "吾輩は猫である。名前はまだ無い。",
      "これは日本語の小説のテキストです。",
    ]);

    const gbkPreview = await env.service.previewUpload({
      filename: "中文小说.txt",
      bytes: GBK_BYTES,
    });
    assert.equal(gbkPreview.suggestedLanguage, "zh");
    assert.ok(gbkPreview.txt);
    assert.equal(gbkPreview.txt.detectedEncoding, "gb18030");
    assert.equal(gbkPreview.txt.effectiveEncoding, "gb18030");
    assert.equal(gbkPreview.txt.snippet, GBK_TEXT.slice(0, 600));
    assert.equal(gbkPreview.txt.sampleToc[0]?.title, "第一章 开始");
  });
});

// ---------------------------------------------------------------------------
// EPUB import and staging cleanup tests
// ---------------------------------------------------------------------------

Deno.test("EPUB: preview, commit with cover extraction, DRM rejection, errors, and expired staging", async () => {
  await withEnv(async (env) => {
    const epubBytes = makeEpub();
    const preview = await env.service.previewUpload({
      filename: "star.epub",
      bytes: epubBytes,
    });
    assert.equal(preview.format, "epub");
    assert.equal(preview.originalFilename, "star.epub");
    assert.equal(preview.fileSize, epubBytes.byteLength);
    assert.equal(preview.sha256, await sha256Hex(epubBytes));
    assert.equal(preview.duplicateBookKey, null);
    assert.equal(preview.suggestedTitle, "星のテスト");
    assert.deepEqual(preview.suggestedAuthors, ["テスト著者", "第二著者"]);
    assert.equal(preview.suggestedLanguage, "ja");
    assert.equal(preview.hasCover, true);
    assert.deepEqual(preview.warnings, []);
    assert.equal(preview.txt, undefined);
    assert.deepEqual(preview.epub, {
      spineCount: 2,
      isVerticalRtl: true,
      publisher: "テスト出版",
      description: "テストの説明です。",
    });

    const repreview = await env.service.repreviewStaging({
      importToken: preview.importToken,
    });
    assert.equal(repreview.importToken, preview.importToken);
    assert.equal(repreview.suggestedTitle, "星のテスト");
    assert.deepEqual(repreview.epub, preview.epub);

    // Empty title falls back to filename stem; omitted fields use EPUB metadata.
    const summary = await env.service.commitImport({
      importToken: preview.importToken,
      title: "   ",
      folders: [env.folderA.id, "bogus", env.folderA.id],
      tags: [" 轻小说 ", "轻小说", "", "星"],
    });
    assert.equal(summary.kind, "local");
    assert.equal(summary.localFormat, "epub");
    assert.equal(summary.title, "star");
    assert.deepEqual(summary.authors, ["テスト著者", "第二著者"]);
    assert.deepEqual(summary.folders, [env.folderA.id]);
    assert.equal(summary.hasCover, true);
    assert.equal(summary.coverEtag, await sha256Hex(PNG_COVER_BYTES));
    assert.equal(summary.localUnitCount, 1);

    const localId = localIdFromKey(summary.bookKey);
    const bookDir = localBookDir(env.dataRoot, localId);
    const meta = await env.store.readLocalMeta(localId);
    assert.ok(meta);
    assert.equal(meta.format, "epub");
    assert.equal(meta.language, "ja");
    assert.equal(meta.introduction, "テストの説明です。");
    assert.equal(meta.originalFile, "original.epub");
    assert.equal(meta.originalFilename, "star.epub");
    assert.equal(meta.originalSha256, preview.sha256);
    assert.equal(meta.coverFile, "cover.png");
    assert.deepEqual(meta.localFolders, [env.folderA.id]);
    assert.deepEqual(meta.tags, ["轻小说", "星"]);
    assert.equal(meta.addedAt, meta.updatedAt);

    const originalPath = join(bookDir, "original.epub");
    const coverPath = join(bookDir, "cover.png");
    assert.deepEqual(await Deno.readFile(originalPath), epubBytes);
    assert.deepEqual(await Deno.readFile(coverPath), PNG_COVER_BYTES);
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      originalPath,
      "local_original",
      summary.bookKey,
    );
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      coverPath,
      "cover",
      summary.bookKey,
    );
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      localMetaPath(env.dataRoot, localId),
      "local_meta",
      summary.bookKey,
    );
    const stagingDir = importStagingDir(env.dataRoot);
    assert.equal(
      await pathExists(join(stagingDir, `${preview.importToken}.raw`)),
      false,
    );
    assert.equal(
      await pathExists(join(stagingDir, `${preview.importToken}.meta.json`)),
      false,
    );

    const duplicate = await env.service.previewUpload({
      filename: "star-copy.epub",
      bytes: epubBytes,
    });
    assert.equal(duplicate.duplicateBookKey, summary.bookKey);
    assert.equal(
      duplicate.warnings.some((warning) =>
        warning.includes(summary.bookKey)
      ),
      true,
    );

    // DRM rejection happens during preview with status 422.
    const drmError = await assertImportError(
      () =>
        env.service.previewUpload({
          filename: "protected.epub",
          bytes: makeDrmEpub(),
        }),
      { code: "EPUB_DRM_PROTECTED", status: 422 },
    );
    assert.ok(drmError.message.length > 0);

    await assertImportError(
      () =>
        env.service.previewUpload({
          filename: "book.pdf",
          bytes: encoder.encode("not supported"),
        }),
      { code: "UNSUPPORTED_FORMAT", status: 400 },
    );
    await assertImportError(
      () =>
        env.service.previewUpload({
          filename: "empty.txt",
          bytes: new Uint8Array(),
        }),
      { code: "EMPTY_FILE", status: 400 },
    );
    const tinyService = new LocalImportService({
      store: env.store,
      libraryDb: env.libraryDb,
      searchDb: env.searchDb,
      maxUploadBytes: 4,
    });
    await assertImportError(
      () =>
        tinyService.previewUpload({
          filename: "large.txt",
          bytes: encoder.encode("more than four bytes"),
        }),
      { code: "FILE_TOO_LARGE", status: 413 },
    );

    // Expired staging files are swept explicitly and lazily on preview/commit.
    const shortService = new LocalImportService({
      store: env.store,
      libraryDb: env.libraryDb,
      searchDb: env.searchDb,
      stagingTtlMs: 1_000,
    });
    const oldPreview = await shortService.previewUpload({
      filename: "old.txt",
      bytes: encoder.encode("第一章 旧\n旧内容"),
    });
    const oldRaw = join(stagingDir, `${oldPreview.importToken}.raw`);
    const oldMeta = join(stagingDir, `${oldPreview.importToken}.meta.json`);
    const oldSeconds = (Date.now() - 60_000) / 1000;
    await Deno.utime(oldRaw, oldSeconds, oldSeconds);
    await Deno.utime(oldMeta, oldSeconds, oldSeconds);
    assert.equal(await shortService.sweepExpiredStaging(), 2);
    assert.equal(await pathExists(oldRaw), false);
    assert.equal(await pathExists(oldMeta), false);

    const lazyPreview = await shortService.previewUpload({
      filename: "lazy.txt",
      bytes: encoder.encode("第一章 懒\n懒内容"),
    });
    const lazyRaw = join(stagingDir, `${lazyPreview.importToken}.raw`);
    const lazyMeta = join(stagingDir, `${lazyPreview.importToken}.meta.json`);
    await Deno.utime(lazyRaw, oldSeconds, oldSeconds);
    await Deno.utime(lazyMeta, oldSeconds, oldSeconds);
    const freshPreview = await shortService.previewUpload({
      filename: "fresh.txt",
      bytes: encoder.encode("第一章 新\n新内容"),
    });
    assert.equal(await pathExists(lazyRaw), false);
    assert.equal(await pathExists(lazyMeta), false);
    assert.equal(
      await pathExists(join(stagingDir, `${freshPreview.importToken}.raw`)),
      true,
    );

    const expiredCommit = await shortService.previewUpload({
      filename: "expired-commit.txt",
      bytes: encoder.encode("第一章 过期\n过期内容"),
    });
    const expiredRaw = join(
      stagingDir,
      `${expiredCommit.importToken}.raw`,
    );
    const expiredMeta = join(
      stagingDir,
      `${expiredCommit.importToken}.meta.json`,
    );
    await Deno.utime(expiredRaw, oldSeconds, oldSeconds);
    await Deno.utime(expiredMeta, oldSeconds, oldSeconds);
    await assertImportError(
      () =>
        shortService.commitImport({
          importToken: expiredCommit.importToken,
          title: "expired",
        }),
      { code: "STAGING_NOT_FOUND", status: 404 },
    );
  });
});

// ---------------------------------------------------------------------------
// Metadata patching tests
// ---------------------------------------------------------------------------

function makeWebMeta(bookKey: string, folderId: string): WebNovelDiskMeta {
  const iso = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    bookKey,
    providerId: "syosetu",
    novelId: "n1",
    titleJp: "魔王の物語",
    titleZh: null,
    authors: [{ name: "Web作者", link: null }],
    type: "连载中",
    attentions: [],
    keywords: ["web"],
    introductionJp: "紹介",
    introductionZh: null,
    glossary: {},
    toc: [],
    chapterSeqMap: {},
    nextChapterSeq: 0,
    localFolders: [folderId],
    foldersHydratedAt: iso,
    autoSyncEnabled: true,
    syncComplete: false,
    syncWatermark: {
      total: 1,
      jp: 1,
      gpt: 0,
      sakura: 0,
      remoteUpdateAt: null,
    },
    addedAt: iso,
    syncedAt: null,
    updatedAt: iso,
  };
}

function makeWenkuMeta(bookKey: string): WenkuNovelDiskMeta {
  const iso = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: 1,
    bookKey,
    wenkuId: "wk-1",
    title: "魔法の書",
    titleZh: null,
    coverUrl: null,
    coverFile: "cover.jpg",
    authors: ["文库作者"],
    artists: [],
    keywords: ["wenku"],
    publisher: "文库出版",
    imprint: null,
    latestPublishAt: null,
    level: "文库",
    introduction: "文库简介",
    webIds: [],
    glossary: {},
    bibVolumes: [],
    remoteVolumes: [],
    localFolders: [],
    foldersHydratedAt: iso,
    autoSyncEnabled: true,
    addedAt: iso,
    syncedAt: null,
    updatedAt: iso,
  };
}

Deno.test("patchBookMeta: Web and Wenku folders, titleZh, autoSyncEnabled, and cover preservation", async () => {
  const webKey = makeWebBookKey("syosetu", "n1");
  const wenkuKey = makeWenkuBookKey("wk-1");

  await withEnv(
    async (env) => {
      const initialWeb = env.libraryDb.getBookSummary(webKey);
      assert.ok(initialWeb);
      assert.deepEqual(initialWeb.folders, [env.folderA.id]);
      assert.equal(initialWeb.autoSyncEnabled, true);

      const webSummary = await env.service.patchBookMeta(webKey, {
        title: "魔王新译",
        folders: [env.folderB.id, "missing", env.folderB.id],
        autoSyncEnabled: false,
      });
      assert.equal(webSummary.title, "魔王新译");
      assert.equal(webSummary.titleZh, "魔王新译");
      assert.deepEqual(webSummary.folders, [env.folderB.id]);
      assert.deepEqual(webSummary.folderTitles, [env.folderB.title]);
      assert.equal(webSummary.autoSyncEnabled, false);

      const webMeta = await env.store.readWebMeta("syosetu", "n1");
      assert.ok(webMeta);
      assert.equal(webMeta.titleJp, "魔王の物語");
      assert.equal(webMeta.titleZh, "魔王新译");
      assert.deepEqual(webMeta.localFolders, [env.folderB.id]);
      assert.equal(webMeta.autoSyncEnabled, false);
      assert.notEqual(webMeta.updatedAt, "2026-01-01T00:00:00.000Z");
      await assertTrackedMatch(
        env.libraryDb,
        env.dataRoot,
        webMetaPath(env.dataRoot, "syosetu", "n1"),
        "web_meta",
        webKey,
      );

      const initialWenku = env.libraryDb.getBookSummary(wenkuKey);
      assert.ok(initialWenku);
      assert.equal(initialWenku.hasCover, true);

      const wenkuSummary = await env.service.patchBookMeta(wenkuKey, {
        title: "魔法书中文名",
        folders: [env.folderA.id, "missing"],
        autoSyncEnabled: false,
      });
      assert.equal(wenkuSummary.titleZh, "魔法书中文名");
      assert.deepEqual(wenkuSummary.folders, [env.folderA.id]);
      assert.deepEqual(wenkuSummary.folderTitles, [env.folderA.title]);
      assert.equal(wenkuSummary.autoSyncEnabled, false);
      assert.equal(wenkuSummary.hasCover, true);
      assert.ok(wenkuSummary.coverEtag);

      const wenkuMeta = await env.store.readWenkuMeta("wk-1");
      assert.ok(wenkuMeta);
      assert.equal(wenkuMeta.titleZh, "魔法书中文名");
      assert.deepEqual(wenkuMeta.localFolders, [env.folderA.id]);
      assert.equal(wenkuMeta.autoSyncEnabled, false);
      assert.equal(wenkuMeta.coverFile, "cover.jpg");
      assert.notEqual(wenkuMeta.updatedAt, "2026-01-01T00:00:00.000Z");
      await assertTrackedMatch(
        env.libraryDb,
        env.dataRoot,
        wenkuMetaPath(env.dataRoot, "wk-1"),
        "wenku_meta",
        wenkuKey,
      );
      assert.equal(
        await pathExists(join(wenkuBookDir(env.dataRoot, "wk-1"), "cover.jpg")),
        true,
      );

      await assertImportError(
        () =>
          env.service.patchBookMeta("not-a-book-key", {
            title: "x",
          }),
        { code: "INVALID_BOOK_KEY", status: 400 },
      );
      await assertImportError(
        () =>
          env.service.patchBookMeta(makeLocalBookKey("missing-local"), {
            title: "x",
          }),
        { code: "BOOK_NOT_FOUND", status: 404 },
      );
    },
    async ({ store, dataRoot, folderA }) => {
      await store.writeWebMeta(makeWebMeta(webKey, folderA.id));
      const wenkuMeta = makeWenkuMeta(wenkuKey);
      await store.writeWenkuMeta(wenkuMeta);
      await atomicWriteBytes(
        dataRoot,
        join(wenkuBookDir(dataRoot, "wk-1"), "cover.jpg"),
        JPG_COVER_BYTES,
      );
    },
  );
});

Deno.test("patchBookMeta: local TXT metadata + lossless re-decode/re-split updates chapters and invalidates search", async () => {
  await withEnv(async (env) => {
    const bytes = encoder.encode(UTF8_TEXT);
    const preview = await env.service.previewUpload({
      filename: "本地重排.txt",
      bytes,
    });
    const summary = await env.service.commitImport({
      importToken: preview.importToken,
      title: "原始标题",
      authors: ["原作者"],
      introduction: "原简介",
      language: "zh",
      folders: [env.folderA.id],
      tags: ["原标签"],
    });
    assert.equal(summary.localUnitCount, 2);

    const bookKey = summary.bookKey;
    const localId = localIdFromKey(bookKey);
    const revisionBefore = env.libraryDb.getContentRevision(bookKey);
    assert.ok(revisionBefore);
    await env.rebuilder.ensureBookPackIndexed(bookKey);
    assert.equal(
      env.searchDb.isBookIndexed(bookKey, revisionBefore),
      true,
    );
    const searchBefore = env.searchDb.searchBook({
      bookKey,
      query: "正文内容",
    });
    assert.equal(searchBefore.indexed, true);
    assert.ok(searchBefore.totalHits > 0);

    const originalPath = join(
      localBookDir(env.dataRoot, localId),
      "original.txt",
    );
    const chaptersPath = localChaptersJsonlPath(env.dataRoot, localId);
    const originalBefore = await Deno.readFile(originalPath);
    const chaptersBefore = await Deno.readFile(chaptersPath);
    const metaBefore = await env.store.readLocalMeta(localId);
    assert.ok(metaBefore);

    const newConfig: TxtSplitConfig = {
      preset: "chunk-only",
      customRegex: null,
      fallbackChars: 6,
    };
    const patched = await env.service.patchBookMeta(bookKey, {
      title: " 新标题 ",
      authors: [" 新作者 ", "", "作者二"],
      introduction: "新简介",
      folders: [env.folderB.id, "missing", env.folderB.id],
      tags: [" 标签A ", "标签A", "标签B"],
      encodingOverride: "utf-8",
      txtSplitConfig: newConfig,
    });
    assert.equal(patched.title, "新标题");
    assert.deepEqual(patched.authors, ["新作者", "作者二"]);
    assert.deepEqual(patched.folders, [env.folderB.id]);
    assert.deepEqual(patched.folderTitles, [env.folderB.title]);
    assert.ok(patched.localUnitCount > 2);

    const meta = await env.store.readLocalMeta(localId);
    assert.ok(meta);
    assert.equal(meta.title, "新标题");
    assert.deepEqual(meta.authors, ["新作者", "作者二"]);
    assert.equal(meta.introduction, "新简介");
    assert.equal(meta.localFolders[0], env.folderB.id);
    assert.deepEqual(meta.tags, ["标签A", "标签B"]);
    assert.equal(meta.encodingOverride, "utf-8");
    assert.deepEqual(meta.txtSplitConfig, newConfig);
    assert.ok(meta.chapterCount && meta.chapterCount > 2);
    assert.equal(
      meta.chaptersFingerprint,
      await computeTxtFingerprint(meta.originalSha256, "utf-8", newConfig),
    );

    // Original TXT bytes are untouched; chapters.jsonl is rewritten.
    assert.deepEqual(await Deno.readFile(originalPath), originalBefore);
    const chaptersAfter = await Deno.readFile(chaptersPath);
    assert.notDeepEqual(chaptersAfter, chaptersBefore);
    const records = await readJsonlWithOffsets(chaptersPath);
    assert.equal(records.length, meta.chapterCount);
    assert.deepEqual(
      records.flatMap((entry) => entry.record.paragraphs),
      UTF8_TEXT.split("\n"),
    );
    assert.equal(
      env.libraryDb.getJsonlSections(bookKey, "").length,
      meta.chapterCount,
    );

    const revisionAfter = env.libraryDb.getContentRevision(bookKey);
    assert.ok(revisionAfter);
    assert.equal(await env.searchDb.isBookIndexed(bookKey, revisionAfter), false);
    const searchAfter = env.searchDb.searchBook({
      bookKey,
      query: "正文内容",
    });
    assert.equal(searchAfter.indexed, false);
    assert.equal(searchAfter.totalHits, 0);

    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      localMetaPath(env.dataRoot, localId),
      "local_meta",
      bookKey,
    );
    await assertTrackedMatch(
      env.libraryDb,
      env.dataRoot,
      chaptersPath,
      "local_chapters",
      bookKey,
    );

    // Invalid override / regex fail before mutating any files or metadata.
    const chaptersBeforeInvalid = await Deno.readFile(chaptersPath);
    await assertImportError(
      () =>
        env.service.patchBookMeta(bookKey, {
          encodingOverride: "bogus",
        }),
      { code: "UNSUPPORTED_ENCODING", status: 400 },
    );
    await assertImportError(
      () =>
        env.service.patchBookMeta(bookKey, {
          txtSplitConfig: {
            preset: "custom",
            customRegex: "[",
            fallbackChars: 12_000,
          },
        }),
      { code: "INVALID_CUSTOM_REGEX", status: 400 },
    );
    assert.deepEqual(await env.store.readLocalMeta(localId), meta);
    assert.deepEqual(await Deno.readFile(chaptersPath), chaptersBeforeInvalid);
    assert.deepEqual(await Deno.readFile(originalPath), originalBefore);

    // Metadata-only patch keeps content/chapter files intact.
    const folderOnly = await env.service.patchBookMeta(bookKey, {
      folders: [env.folderA.id],
      tags: ["仅文件夹"],
    });
    assert.deepEqual(folderOnly.folders, [env.folderA.id]);
    assert.deepEqual(await Deno.readFile(chaptersPath), chaptersBeforeInvalid);
  });
});

// ---------------------------------------------------------------------------
// Zero-drift reconciliation and cold rebuild
// ---------------------------------------------------------------------------

function summarySnapshot(summary: BookSummaryDto): Record<string, unknown> {
  return {
    bookKey: summary.bookKey,
    kind: summary.kind,
    localFormat: summary.localFormat,
    title: summary.title,
    titleJp: summary.titleJp,
    titleZh: summary.titleZh,
    authors: summary.authors,
    hasCover: summary.hasCover,
    coverEtag: summary.coverEtag,
    folders: summary.folders,
    folderTitles: summary.folderTitles,
    localUnitCount: summary.localUnitCount,
    localGptCount: summary.localGptCount,
    localSakuraCount: summary.localSakuraCount,
    autoSyncEnabled: summary.autoSyncEnabled,
    addedAt: summary.addedAt,
  };
}

Deno.test("zero-drift reconcile and cold rebuild after TXT + EPUB import and folder patches", async () => {
  await withTempDir(async (root) => {
    const env = await createEnv(root);
    let libraryDb: LibraryDb | null = env.libraryDb;
    let searchDb: SearchDb | null = env.searchDb;
    let rebuiltLibraryDb: LibraryDb | null = null;
    let rebuiltSearchDb: SearchDb | null = null;
    try {
      const txtBytes = encoder.encode(UTF8_TEXT);
      const txtPreview = await env.service.previewUpload({
        filename: "重排零漂移.txt",
        bytes: txtBytes,
      });
      const txtSummary = await env.service.commitImport({
        importToken: txtPreview.importToken,
        title: "本地TXT",
        authors: ["TXT作者"],
        introduction: "TXT简介",
        language: "zh",
        folders: [env.folderA.id],
        tags: ["标签A", "标签B"],
      });

      const epubBytes = makeEpub();
      const epubPreview = await env.service.previewUpload({
        filename: "零漂移.epub",
        bytes: epubBytes,
      });
      const epubSummary = await env.service.commitImport({
        importToken: epubPreview.importToken,
        title: "本地EPUB",
        authors: ["EPUB作者"],
        introduction: "EPUB简介",
        language: "ja",
        folders: [env.folderB.id],
        tags: ["封面标签"],
      });

      const txtPatch: BookPatchRequest = {
        folders: [env.folderB.id],
        tags: ["标签B", "终态标签"],
      };
      const epubPatch: BookPatchRequest = {
        folders: [env.folderA.id, env.folderB.id],
      };
      const patchedTxt = await env.service.patchBookMeta(
        txtSummary.bookKey,
        txtPatch,
      );
      const patchedEpub = await env.service.patchBookMeta(
        epubSummary.bookKey,
        epubPatch,
      );
      assert.deepEqual(patchedTxt.folders, [env.folderB.id]);
      assert.deepEqual(patchedEpub.folders, [
        env.folderA.id,
        env.folderB.id,
      ]);

      const reconcile = await env.rebuilder.reconcile();
      assert.deepEqual(reconcile, { added: 0, updated: 0, removed: 0 });

      const listBefore = env.libraryDb.listBooks({ sort: "added" });
      assert.equal(listBefore.total, 2);
      const booksBefore = listBefore.items
        .map(summarySnapshot)
        .sort((a, b) =>
          String(a.bookKey).localeCompare(String(b.bookKey))
        );
      const foldersBefore = listBefore.folders.map((folder) => ({
        id: folder.id,
        title: folder.title,
        sortOrder: folder.sortOrder,
        count: folder.count,
      }));
      assert.deepEqual(
        foldersBefore.map((folder) => ({ id: folder.id, count: folder.count })),
        [
          { id: env.folderA.id, count: 1 },
          { id: env.folderB.id, count: 2 },
        ],
      );

      const txtId = localIdFromKey(txtSummary.bookKey);
      const epubId = localIdFromKey(epubSummary.bookKey);
      const txtMetaPath = localMetaPath(env.dataRoot, txtId);
      const epubMetaPath = localMetaPath(env.dataRoot, epubId);
      const txtMetaBefore = await Deno.readTextFile(txtMetaPath);
      const epubMetaBefore = await Deno.readTextFile(epubMetaPath);
      const txtSectionsBefore = env.libraryDb.getJsonlSections(
        txtSummary.bookKey,
        "",
      );
      const txtLayersPath = localChaptersJsonlPath(env.dataRoot, txtId);
      const txtChaptersBytesBefore = await Deno.readFile(txtLayersPath);

      // Delete the entire cache and cold rebuild from canonical disk files.
      libraryDb.close();
      libraryDb = null;
      searchDb.close();
      searchDb = null;
      await Deno.remove(env.cacheDir, { recursive: true });
      assert.equal(await pathExists(env.cacheDir), false);

      rebuiltLibraryDb = new LibraryDb(env.cacheDir);
      rebuiltSearchDb = new SearchDb(env.cacheDir);
      const rebuilder2 = new LibraryRebuilder({
        store: env.store,
        libraryDb: rebuiltLibraryDb,
        searchDb: rebuiltSearchDb,
      });
      await rebuilder2.startupBoot();
      await rebuilder2.waitForPhase2();
      assert.equal(rebuilder2.getState().state, "ready");
      const manifest = await env.store.ensureInitialized();
      assert.equal(
        rebuiltLibraryDb.isCompatible(manifest.storeId),
        true,
      );

      const listAfter = rebuiltLibraryDb.listBooks({ sort: "added" });
      assert.equal(listAfter.total, 2);
      const booksAfter = listAfter.items
        .map(summarySnapshot)
        .sort((a, b) =>
          String(a.bookKey).localeCompare(String(b.bookKey))
        );
      assert.deepEqual(booksAfter, booksBefore);
      const foldersAfter = listAfter.folders.map((folder) => ({
        id: folder.id,
        title: folder.title,
        sortOrder: folder.sortOrder,
        count: folder.count,
      }));
      assert.deepEqual(foldersAfter, foldersBefore);

      assert.equal(await Deno.readTextFile(txtMetaPath), txtMetaBefore);
      assert.equal(await Deno.readTextFile(epubMetaPath), epubMetaBefore);
      assert.deepEqual(
        rebuiltLibraryDb.getJsonlSections(txtSummary.bookKey, ""),
        txtSectionsBefore,
      );
      assert.equal(
        (await Deno.readFile(txtLayersPath)).byteLength,
        txtChaptersBytesBefore.byteLength,
      );

      const rebuiltTxtMeta = await env.store.readLocalMeta(txtId);
      const rebuiltEpubMeta = await env.store.readLocalMeta(epubId);
      assert.ok(rebuiltTxtMeta);
      assert.ok(rebuiltEpubMeta);
      assert.deepEqual(rebuiltTxtMeta.tags, ["标签B", "终态标签"]);
      assert.deepEqual(rebuiltTxtMeta.localFolders, [env.folderB.id]);
      assert.equal(rebuiltEpubMeta.coverFile, "cover.png");
      assert.deepEqual(rebuiltEpubMeta.localFolders, [
        env.folderA.id,
        env.folderB.id,
      ]);
      const resolvedCover = await env.store.resolveCoverFile(
        epubSummary.bookKey,
        rebuiltEpubMeta.coverFile,
      );
      assert.ok(resolvedCover);
      assert.deepEqual(
        await Deno.readFile(resolvedCover.absPath),
        PNG_COVER_BYTES,
      );

      const tagSearch = rebuiltLibraryDb.listBooks({ query: "标签" });
      assert.equal(
        tagSearch.items.some((item) => item.bookKey === txtSummary.bookKey),
        true,
      );

      await rebuilder2.ensureBookPackIndexed(txtSummary.bookKey);
      const searchAfter = rebuiltSearchDb.searchBook({
        bookKey: txtSummary.bookKey,
        query: "正文内容",
      });
      assert.equal(searchAfter.indexed, true);
      assert.ok(searchAfter.totalHits > 0);

      const finalReconcile = await rebuilder2.reconcile();
      assert.deepEqual(finalReconcile, {
        added: 0,
        updated: 0,
        removed: 0,
      });
    } finally {
      try {
        libraryDb?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      try {
        searchDb?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      try {
        rebuiltLibraryDb?.close();
      } catch {
        // Ignore close errors during teardown.
      }
      try {
        rebuiltSearchDb?.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  });
});
