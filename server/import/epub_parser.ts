// Local EPUB security validation, metadata/cover/TOC parsing, and section text extraction.

import { unzipSync } from "fflate";
import { DOMParser } from "linkedom";
import type { BookLanguage } from "@shared/models.ts";

export const EPUB_MAX_UNCOMPRESSED_BYTES = 500 * 1024 * 1024;
export const EPUB_MAX_ENTRIES = 10_000;
export const EPUB_MAX_COMPRESSION_RATIO = 100;

const MAX_SMALL_ARCHIVE_BYTES = 64 * 1024;

const ALLOWED_FONT_OBFUSCATION_ALGORITHMS = new Set([
  "http://www.idpf.org/2008/embedding",
  "http://ns.adobe.com/pdf/enc#RC",
]);

export class EpubValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "EpubValidationError";
    this.code = code;
  }
}

export interface ParsedEpubInfo {
  title: string;
  authors: string[];
  language: BookLanguage;
  publisher: string | null;
  description: string;
  spineCount: number;
  isVerticalRtl: boolean;
  cover: { bytes: Uint8Array; ext: string; mimeType: string } | null;
  toc: { href: string; title: string }[];
  warnings: string[];
}

type EntryResolver = (path: string) => Uint8Array | null;

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
  resolvedHref: string;
}

interface OpfData {
  doc: Document;
  opfPath: string;
  opfDir: string;
  metadataEl: Element | null;
  metaElements: Element[];
  manifestItems: ManifestItem[];
  manifestById: Map<string, ManifestItem>;
  spineEl: Element | null;
  spineItemRefs: string[];
  tocId: string | null;
}

interface LoadedEpub {
  zip: Record<string, Uint8Array>;
  resolve: EntryResolver;
  opf: OpfData;
}

// ---------------------------------------------------------------------------
// Generic extraction helpers
// ---------------------------------------------------------------------------

function decodeMarkupBytes(bytes: Uint8Array): string {
  let text: string;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = new TextDecoder("utf-16le").decode(bytes);
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    text = new TextDecoder("utf-16be").decode(bytes);
  } else {
    text = new TextDecoder("utf-8").decode(bytes);
  }
  return text.replace(/^\uFEFF/, "");
}

function stripXmlPrologue(markup: string): string {
  return markup
    .replace(/^\uFEFF/, "")
    .replace(/^\s*<\?xml[^>]*\?>/i, "");
}

function parseXmlDocument(markup: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(
    stripXmlPrologue(markup),
    "text/xml",
  ) as unknown as Document;
}

function parseHtmlDocument(markup: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(
    stripXmlPrologue(markup),
    "text/html",
  ) as unknown as Document;
}

function elementChildren(el: Element): Element[] {
  const out: Element[] = [];
  const nodes = el.childNodes;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.nodeType === 1) out.push(node as Element);
  }
  return out;
}

function walkElements(root: Element): Element[] {
  const out: Element[] = [];
  const stack: Element[] = [root];
  while (stack.length > 0) {
    const el = stack.pop()!;
    out.push(el);
    const kids = elementChildren(el);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out;
}

function allElements(doc: Document): Element[] {
  const root = doc.documentElement;
  return root ? walkElements(root) : [];
}

function localNameOf(el: Element): string {
  const raw = el.localName || el.tagName || el.nodeName || "";
  const idx = raw.indexOf(":");
  return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase();
}

function findDirectChildByLocalName(
  el: Element,
  name: string,
): Element | null {
  const target = name.toLowerCase();
  for (const child of elementChildren(el)) {
    if (localNameOf(child) === target) return child;
  }
  return null;
}

function findFirstDescendantByLocalName(
  el: Element,
  name: string,
): Element | null {
  const target = name.toLowerCase();
  for (const child of walkElements(el)) {
    if (child !== el && localNameOf(child) === target) return child;
  }
  return null;
}

function cleanText(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\s+/gu, " ").trim();
}

function cleanDescription(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeParagraphText(raw: string): string {
  return raw
    .replace(/\u001E/g, " ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeZipPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function dirNameOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function resolveZipHref(baseDir: string, href: string): string {
  const raw = (href ?? "").trim();
  if (!raw) return "";
  const noFrag = raw.split("#")[0].split("?")[0];
  if (!noFrag) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(noFrag) || noFrag.startsWith("//")) {
    return "";
  }
  const decoded = safeDecodeURIComponent(noFrag).replace(/\\/g, "/");
  const combined = decoded.startsWith("/")
    ? decoded.slice(1)
    : (baseDir ? `${baseDir}/${decoded}` : decoded);
  return normalizeZipPath(combined);
}

function createEntryResolver(
  entries: Record<string, Uint8Array>,
): EntryResolver {
  const map = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(entries)) {
    map.set(name, data);
    const normalized = normalizeZipPath(safeDecodeURIComponent(name));
    if (normalized && !map.has(normalized)) map.set(normalized, data);
  }
  return (path: string): Uint8Array | null => {
    if (!path) return null;
    const direct = map.get(path);
    if (direct) return direct;
    const normalized = normalizeZipPath(path);
    const fromNorm = map.get(normalized);
    if (fromNorm) return fromNorm;
    const decodedNorm = normalizeZipPath(safeDecodeURIComponent(path));
    const fromDecoded = map.get(decodedNorm);
    if (fromDecoded) return fromDecoded;
    return null;
  };
}

// ---------------------------------------------------------------------------
// ZIP safety validation
// ---------------------------------------------------------------------------

function isUnsafeEntryName(name: string): boolean {
  if (name.startsWith("/") || name.startsWith("\\")) return true;
  if (name.includes("\0")) return true;
  const segments = name.split(/[\\/]/);
  return segments.some((seg) => seg === "..");
}

function unzipEpubSafely(bytes: Uint8Array): Record<string, Uint8Array> {
  if (
    bytes.length < 4 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    throw new EpubValidationError(
      "INVALID_ZIP",
      "不是有效的 ZIP/EPUB 文件：缺少 ZIP 文件头",
    );
  }

  let entryCount = 0;
  let totalUncompressed = 0;
  let totalCompressed = 0;
  const archiveIsLarge = bytes.byteLength > MAX_SMALL_ARCHIVE_BYTES;

  try {
    // First pass: validate all central-directory metadata without decompressing.
    unzipSync(bytes, {
      filter(file) {
        if (isUnsafeEntryName(file.name)) {
          throw new EpubValidationError(
            "PATH_TRAVERSAL",
            `EPUB 包含不安全的路径：${file.name}`,
          );
        }
        entryCount++;
        if (entryCount > EPUB_MAX_ENTRIES) {
          throw new EpubValidationError(
            "TOO_MANY_ENTRIES",
            `EPUB 条目数量超过上限（${EPUB_MAX_ENTRIES}）`,
          );
        }
        totalUncompressed += file.originalSize;
        totalCompressed += file.size;
        if (totalUncompressed > EPUB_MAX_UNCOMPRESSED_BYTES) {
          throw new EpubValidationError(
            "ARCHIVE_TOO_LARGE",
            "EPUB 解压后体积超出安全上限",
          );
        }
        return false;
      },
    });

    if (archiveIsLarge) {
      const ratioByEntries = totalUncompressed / Math.max(1, totalCompressed);
      const ratioByArchive = totalUncompressed / Math.max(1, bytes.byteLength);
      if (
        ratioByEntries > EPUB_MAX_COMPRESSION_RATIO ||
        ratioByArchive > EPUB_MAX_COMPRESSION_RATIO
      ) {
        throw new EpubValidationError(
          "COMPRESSION_RATIO_EXCEEDED",
          "EPUB 压缩比异常，疑似 ZIP 炸弹",
        );
      }
    }

    // Second pass: all entries have been validated, extract them.
    return unzipSync(bytes);
  } catch (err) {
    if (err instanceof EpubValidationError) throw err;
    throw new EpubValidationError(
      "INVALID_ZIP",
      `无法解析 EPUB 压缩包：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// DRM / encryption validation
// ---------------------------------------------------------------------------

function checkEncryption(resolve: EntryResolver): void {
  const encBytes = resolve("META-INF/encryption.xml");
  if (!encBytes) return;
  const doc = parseXmlDocument(decodeMarkupBytes(encBytes));
  const elements = allElements(doc);
  const encryptedDatas = elements.filter((el) =>
    localNameOf(el) === "encrypteddata"
  );
  for (const encrypted of encryptedDatas) {
    const methods = walkElements(encrypted).filter((el) =>
      el !== encrypted && localNameOf(el) === "encryptionmethod"
    );
    let allowed = methods.length > 0;
    for (const method of methods) {
      const algorithm = (
        method.getAttribute("Algorithm") ??
          method.getAttribute("algorithm") ??
          ""
      ).trim();
      if (!ALLOWED_FONT_OBFUSCATION_ALGORITHMS.has(algorithm)) {
        allowed = false;
        break;
      }
    }
    if (!allowed) {
      throw new EpubValidationError(
        "DRM_PROTECTED",
        "该 EPUB 包含 DRM 加密保护，无法导入",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// OPF loading
// ---------------------------------------------------------------------------

function loadEpub(bytes: Uint8Array): LoadedEpub {
  const zip = unzipEpubSafely(bytes);
  const resolve = createEntryResolver(zip);
  checkEncryption(resolve);

  const containerBytes = resolve("META-INF/container.xml");
  if (!containerBytes) {
    throw new EpubValidationError(
      "INVALID_EPUB",
      "EPUB 缺少 META-INF/container.xml",
    );
  }
  const containerDoc = parseXmlDocument(decodeMarkupBytes(containerBytes));
  const rootFiles = allElements(containerDoc).filter((el) =>
    localNameOf(el) === "rootfile"
  );
  let fullPath = "";
  for (const rootFile of rootFiles) {
    const candidate = (
      rootFile.getAttribute("full-path") ??
        rootFile.getAttribute("fullPath") ??
        ""
    ).trim();
    if (candidate) {
      fullPath = candidate;
      break;
    }
  }
  if (!fullPath) {
    throw new EpubValidationError(
      "INVALID_EPUB",
      "EPUB 的 container.xml 未指定 OPF 文件",
    );
  }

  const opfPath = normalizeZipPath(safeDecodeURIComponent(fullPath));
  const opfBytes = resolve(opfPath) ?? resolve(fullPath);
  if (!opfBytes) {
    throw new EpubValidationError(
      "INVALID_EPUB",
      `找不到 EPUB 的 OPF 文件：${fullPath}`,
    );
  }

  const opfDoc = parseXmlDocument(decodeMarkupBytes(opfBytes));
  const opfRoot = opfDoc.documentElement;
  if (!opfRoot) {
    throw new EpubValidationError("INVALID_EPUB", "EPUB 的 OPF 文件无效");
  }
  const opfDir = dirNameOf(opfPath);
  const elements = allElements(opfDoc);

  const metadataEl =
    elements.find((el) => localNameOf(el) === "metadata") ?? null;
  const metaElements = metadataEl
    ? walkElements(metadataEl).filter((el) =>
      el !== metadataEl && localNameOf(el) === "meta"
    )
    : elements.filter((el) => localNameOf(el) === "meta");

  const manifestEl =
    elements.find((el) => localNameOf(el) === "manifest") ?? null;
  const manifestItems: ManifestItem[] = [];
  if (manifestEl) {
    for (const itemEl of walkElements(manifestEl)) {
      if (itemEl === manifestEl || localNameOf(itemEl) !== "item") continue;
      const href = (itemEl.getAttribute("href") ?? "").trim();
      if (!href) continue;
      const id = (itemEl.getAttribute("id") ?? "").trim();
      const mediaType = (itemEl.getAttribute("media-type") ?? "").trim();
      const properties = (itemEl.getAttribute("properties") ?? "").trim();
      manifestItems.push({
        id,
        href,
        mediaType,
        properties,
        resolvedHref: resolveZipHref(opfDir, href),
      });
    }
  }
  const manifestById = new Map<string, ManifestItem>();
  for (const item of manifestItems) {
    if (item.id && !manifestById.has(item.id)) manifestById.set(item.id, item);
  }

  const spineEl = elements.find((el) => localNameOf(el) === "spine") ?? null;
  const spineItemRefs: string[] = [];
  if (spineEl) {
    for (const el of walkElements(spineEl)) {
      if (el === spineEl || localNameOf(el) !== "itemref") continue;
      spineItemRefs.push((el.getAttribute("idref") ?? "").trim());
    }
  }
  const tocAttr = spineEl?.getAttribute("toc") ?? "";

  const opf: OpfData = {
    doc: opfDoc,
    opfPath,
    opfDir,
    metadataEl,
    metaElements,
    manifestItems,
    manifestById,
    spineEl,
    spineItemRefs,
    tocId: tocAttr.trim() || null,
  };
  return { zip, resolve, opf };
}

// ---------------------------------------------------------------------------
// Metadata, cover, TOC, vertical detection
// ---------------------------------------------------------------------------

function mapBookLanguage(rawLanguage: string): BookLanguage {
  const value = rawLanguage.trim().toLowerCase();
  if (!value) return "other";
  if (
    value.startsWith("zh") ||
    value.includes("chinese") ||
    value.startsWith("cmn") ||
    value.startsWith("yue")
  ) {
    return "zh";
  }
  if (value.startsWith("ja") || value.startsWith("jp") || value.includes("japanese")) {
    return "ja";
  }
  if (value.startsWith("en") || value.includes("english")) return "en";
  return "other";
}

function isImageMediaType(mediaType: string): boolean {
  return mediaType.trim().toLowerCase().startsWith("image/");
}

function coverImageInfo(
  item: ManifestItem,
): { ext: string; mimeType: string } | null {
  const mediaType = item.mediaType.split(";")[0].trim().toLowerCase();
  switch (mediaType) {
    case "image/jpeg":
    case "image/jpg":
      return { ext: ".jpg", mimeType: "image/jpeg" };
    case "image/png":
      return { ext: ".png", mimeType: "image/png" };
    case "image/webp":
      return { ext: ".webp", mimeType: "image/webp" };
    case "image/gif":
      return { ext: ".gif", mimeType: "image/gif" };
    default:
      break;
  }
  const hrefLower = (item.href.split("#")[0].split("?")[0] || "").toLowerCase();
  const dot = hrefLower.lastIndexOf(".");
  const ext = dot >= 0 ? hrefLower.slice(dot) : "";
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return { ext: ".jpg", mimeType: "image/jpeg" };
    case ".png":
      return { ext: ".png", mimeType: "image/png" };
    case ".webp":
      return { ext: ".webp", mimeType: "image/webp" };
    case ".gif":
      return { ext: ".gif", mimeType: "image/gif" };
    default:
      return null;
  }
}

function extractCover(
  opf: OpfData,
  resolve: EntryResolver,
  warnings: string[],
): { bytes: Uint8Array; ext: string; mimeType: string } | null {
  const imageItems = opf.manifestItems.filter((item) =>
    isImageMediaType(item.mediaType)
  );
  const candidates: ManifestItem[] = [];

  // Priority 1: EPUB 3 cover-image property.
  for (const item of opf.manifestItems) {
    const props = item.properties.toLowerCase().split(/\s+/);
    if (props.includes("cover-image")) candidates.push(item);
  }

  // Priority 2: EPUB 2 <meta name="cover" content="item-id"/>.
  for (const meta of opf.metaElements) {
    const name = (meta.getAttribute("name") ?? "").trim().toLowerCase();
    if (name !== "cover") continue;
    const contentId = (meta.getAttribute("content") ?? "").trim();
    if (!contentId) continue;
    const exact = opf.manifestById.get(contentId);
    if (exact) {
      candidates.push(exact);
    } else {
      const lower = contentId.toLowerCase();
      const matched = opf.manifestItems.find((item) =>
        item.id.toLowerCase() === lower
      );
      if (matched) candidates.push(matched);
    }
  }

  // Priority 3: manifest image item whose id/href mentions "cover".
  const fuzzyCover = imageItems.find((item) =>
    /cover/i.test(item.id) || /cover/i.test(item.href)
  );
  if (fuzzyCover) candidates.push(fuzzyCover);

  // Priority 4: any image item in manifest order.
  for (const item of imageItems) candidates.push(item);

  const seen = new Set<string>();
  for (const item of candidates) {
    const key = item.id || item.href;
    if (seen.has(key)) continue;
    seen.add(key);
    const info = coverImageInfo(item);
    if (!info) continue;
    const data = resolve(item.resolvedHref);
    if (!data) continue;
    return { bytes: data, ext: info.ext, mimeType: info.mimeType };
  }

  warnings.push("未找到可用的封面图片");
  return null;
}

function resolveTocHref(
  docPath: string,
  opfDir: string,
  rawHref: string,
  resolve: EntryResolver,
): string {
  const primary = resolveZipHref(dirNameOf(docPath), rawHref);
  if (primary && resolve(primary)) return primary;
  const fromOpfDir = resolveZipHref(opfDir, rawHref);
  if (fromOpfDir && resolve(fromOpfDir)) return fromOpfDir;
  return primary || fromOpfDir;
}

function extractToc(
  opf: OpfData,
  resolve: EntryResolver,
  warnings: string[],
): { href: string; title: string }[] {
  // EPUB 3 navigation document.
  const navItem = opf.manifestItems.find((item) =>
    item.properties.toLowerCase().split(/\s+/).includes("nav")
  );
  if (navItem) {
    const data = resolve(navItem.resolvedHref);
    if (data) {
      try {
        const doc = parseHtmlDocument(decodeMarkupBytes(data));
        const navs = Array.from(doc.querySelectorAll("nav"));
        const tocNav = navs.find((nav) => {
          const type = (
            nav.getAttribute("epub:type") ??
              nav.getAttribute("type") ??
              ""
          ).toLowerCase();
          return type.split(/\s+/).includes("toc");
        }) ?? navs[0] ?? null;
        if (tocNav) {
          const entries: { href: string; title: string }[] = [];
          for (const anchor of Array.from(tocNav.querySelectorAll("a[href]"))) {
            const rawHref = anchor.getAttribute("href") ?? "";
            const href = resolveTocHref(
              navItem.resolvedHref,
              opf.opfDir,
              rawHref,
              resolve,
            );
            const title = cleanText(anchor.textContent);
            if (href && title) entries.push({ href, title });
          }
          if (entries.length > 0) return entries;
        }
      } catch {
        // Fall through to NCX.
      }
    }
  }

  // EPUB 2 NCX document.
  const ncxItem =
    opf.manifestItems.find((item) =>
      item.mediaType.toLowerCase().split(";")[0].trim() ===
        "application/x-dtbncx+xml"
    ) ??
      (opf.tocId ? opf.manifestById.get(opf.tocId) : undefined) ??
      opf.manifestItems.find((item) =>
        item.href.toLowerCase().split("#")[0].endsWith(".ncx")
      );
  if (ncxItem) {
    const data = resolve(ncxItem.resolvedHref);
    if (data) {
      try {
        const doc = parseXmlDocument(decodeMarkupBytes(data));
        const navPoints = allElements(doc).filter((el) =>
          localNameOf(el) === "navpoint"
        );
        const entries: { href: string; title: string }[] = [];
        for (const navPoint of navPoints) {
          const navLabel =
            findDirectChildByLocalName(navPoint, "navlabel") ??
              findFirstDescendantByLocalName(navPoint, "navlabel");
          const textEl = navLabel
            ? (findDirectChildByLocalName(navLabel, "text") ??
              findFirstDescendantByLocalName(navLabel, "text"))
            : findFirstDescendantByLocalName(navPoint, "text");
          const contentEl =
            findDirectChildByLocalName(navPoint, "content") ??
              findFirstDescendantByLocalName(navPoint, "content");
          const rawHref = contentEl?.getAttribute("src") ?? "";
          const title = cleanText(textEl?.textContent);
          const href = resolveTocHref(
            ncxItem.resolvedHref,
            opf.opfDir,
            rawHref,
            resolve,
          );
          if (href && title) entries.push({ href, title });
        }
        if (entries.length > 0) return entries;
      } catch {
        // Ignore malformed NCX and warn below.
      }
    }
  }

  warnings.push("未找到可用的目录信息");
  return [];
}

function detectVerticalRtl(opf: OpfData, resolve: EntryResolver): boolean {
  const progression = (
    opf.spineEl?.getAttribute("page-progression-direction") ?? ""
  ).trim().toLowerCase();
  if (progression === "rtl") return true;

  for (const meta of opf.metaElements) {
    const key = `${meta.getAttribute("property") ?? ""} ${
      meta.getAttribute("name") ?? ""
    }`;
    if (!/primary-writing-mode/i.test(key)) continue;
    const value = `${meta.getAttribute("content") ?? ""} ${
      meta.textContent ?? ""
    }`;
    if (/vertical/i.test(value)) return true;
  }

  const styleRegex = /writing-mode\s*:\s*vertical-rl/i;
  const spineItems = opf.spineItemRefs
    .map((idref) => opf.manifestById.get(idref))
    .filter((item): item is ManifestItem => Boolean(item))
    .slice(0, 3);

  for (const item of spineItems) {
    const data = resolve(item.resolvedHref);
    if (!data) continue;
    const text = decodeMarkupBytes(data);
    if (styleRegex.test(text)) return true;
    const linkTags = text.match(/<link\b[^>]*>/gi) ?? [];
    for (const tag of linkTags) {
      const hrefMatch = tag.match(
        /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
      );
      const href = hrefMatch
        ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "")
        : "";
      if (!href) continue;
      const cssPath = resolveZipHref(
        dirNameOf(item.resolvedHref),
        href,
      );
      if (!cssPath) continue;
      const cssData = resolve(cssPath);
      if (cssData && styleRegex.test(decodeMarkupBytes(cssData))) return true;
    }
  }

  const cssItems = opf.manifestItems.filter((item) =>
    item.mediaType.toLowerCase().split(";")[0].trim() === "text/css"
  );
  for (const cssItem of cssItems) {
    const data = resolve(cssItem.resolvedHref);
    if (data && styleRegex.test(decodeMarkupBytes(data))) return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function validateAndParseEpub(bytes: Uint8Array): ParsedEpubInfo {
  const loaded = loadEpub(bytes);
  const { opf, resolve } = loaded;
  const warnings: string[] = [];

  const metadataElements = opf.metadataEl
    ? walkElements(opf.metadataEl).filter((el) => el !== opf.metadataEl)
    : [];

  const titleValues = metadataElements
    .filter((el) => localNameOf(el) === "title")
    .map((el) => cleanText(el.textContent))
    .filter((text) => text.length > 0);
  const title = titleValues[0] ?? "Untitled";
  if (titleValues.length === 0) warnings.push("缺少书名元数据");

  const authors = metadataElements
    .filter((el) => localNameOf(el) === "creator")
    .map((el) => cleanText(el.textContent))
    .filter((text) => text.length > 0);

  const languageRaw = metadataElements
    .filter((el) => localNameOf(el) === "language")
    .map((el) => cleanText(el.textContent))
    .find((text) => text.length > 0) ?? "";
  const language = mapBookLanguage(languageRaw);

  const publisherRaw = metadataElements
    .filter((el) => localNameOf(el) === "publisher")
    .map((el) => cleanText(el.textContent))
    .find((text) => text.length > 0) ?? "";
  const publisher = publisherRaw || null;

  const descriptionRaw = metadataElements
    .filter((el) => localNameOf(el) === "description")
    .map((el) => cleanDescription(el.textContent ?? ""))
    .find((text) => text.length > 0) ?? "";
  const description = descriptionRaw || "";

  const isVerticalRtl = detectVerticalRtl(opf, resolve);
  const cover = extractCover(opf, resolve, warnings);
  const toc = extractToc(opf, resolve, warnings);

  return {
    title,
    authors,
    language,
    publisher,
    description,
    spineCount: opf.spineItemRefs.length,
    isVerticalRtl,
    cover,
    toc,
    warnings,
  };
}

function extractPlainParagraphs(root: Element): string[] {
  const selector = "p, h1, h2, h3, h4, h5, h6, blockquote, li, dt, dd, pre";
  const candidates = Array.from(root.querySelectorAll(selector));
  const leafCandidates = candidates.filter((el) =>
    el.querySelector(selector) === null
  );
  const paragraphs: string[] = [];
  for (const el of leafCandidates) {
    const text = normalizeParagraphText(el.textContent ?? "");
    if (text) paragraphs.push(text);
  }
  if (paragraphs.length > 0) return paragraphs;

  const blockSelector = "div, section, article, main, td, th";
  const blocks = Array.from(root.querySelectorAll(blockSelector)).filter((el) =>
    el.querySelector(blockSelector) === null
  );
  for (const el of blocks) {
    const text = normalizeParagraphText(el.textContent ?? "");
    if (text) paragraphs.push(text);
  }
  if (paragraphs.length > 0) return paragraphs;

  const raw = root.textContent ?? "";
  for (const line of raw.split(/\r?\n/)) {
    const text = normalizeParagraphText(line);
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

export function extractEpubSectionTexts(bytes: Uint8Array): Array<{
  sectionIndex: number;
  href: string;
  title: string;
  isPlanA: boolean;
  jpParagraphs: string[];
  gptParagraphs: string[];
  sakuraParagraphs: string[];
  plainParagraphs: string[];
}> {
  const loaded = loadEpub(bytes);
  const { opf, resolve } = loaded;
  const warnings: string[] = [];
  const toc = extractToc(opf, resolve, warnings);
  const tocMap = new Map<string, string>();
  for (const entry of toc) {
    if (!tocMap.has(entry.href)) tocMap.set(entry.href, entry.title);
  }

  type Section = {
    sectionIndex: number;
    href: string;
    title: string;
    isPlanA: boolean;
    jpParagraphs: string[];
    gptParagraphs: string[];
    sakuraParagraphs: string[];
    plainParagraphs: string[];
  };
  const sections: Section[] = [];

  for (const idref of opf.spineItemRefs) {
    if (!idref) continue;
    const item = opf.manifestById.get(idref);
    if (!item) continue;

    const mediaType = item.mediaType.toLowerCase().split(";")[0].trim();
    const hrefLower = item.href.toLowerCase().split("#")[0].split("?")[0];
    const looksHtmlLike = mediaType === "application/xhtml+xml" ||
      mediaType === "text/html" ||
      mediaType === "application/xml" ||
      mediaType === "text/xml" ||
      mediaType === "" ||
      /\.(xhtml|html|htm)$/i.test(hrefLower);
    if (!looksHtmlLike) continue;

    const data = resolve(item.resolvedHref);
    if (!data) continue;

    const doc = parseHtmlDocument(decodeMarkupBytes(data));
    const root = doc.body ?? doc.documentElement;
    if (!root) continue;

    // Preserve visual line breaks before collapsing whitespace.
    for (const br of Array.from(root.querySelectorAll("br"))) {
      const textNode = doc.createTextNode(" ");
      br.parentNode?.replaceChild(textNode, br);
    }

    // Strip scripts, styles, and ruby annotations so furigana never pollutes text.
    for (
      const el of Array.from(root.querySelectorAll("script, style, rt, rp"))
    ) {
      el.parentNode?.removeChild(el);
    }

    const pairEls = Array.from(root.querySelectorAll(".nl-pair[data-p]"));
    let isPlanA = false;
    let jpParagraphs: string[] = [];
    let gptParagraphs: string[] = [];
    let sakuraParagraphs: string[] = [];
    let plainParagraphs: string[] = [];

    if (pairEls.length > 0) {
      isPlanA = true;
      const pairs: Array<{ index: number; el: Element }> = [];
      for (const el of pairEls) {
        const raw = el.getAttribute("data-p");
        if (raw === null || raw.trim() === "") continue;
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 0) continue;
        pairs.push({ index: Math.trunc(num), el });
      }
      if (pairs.length > 0) {
        pairs.sort((a, b) => a.index - b.index);
        const maxIndex = pairs[pairs.length - 1].index;
        jpParagraphs = new Array<string>(maxIndex + 1).fill("");
        gptParagraphs = new Array<string>(maxIndex + 1).fill("");
        sakuraParagraphs = new Array<string>(maxIndex + 1).fill("");

        for (const { index, el } of pairs) {
          const lines = Array.from(el.querySelectorAll(".nl-line"));
          const pickLine = (lang: string): string => {
            const matched = lines.filter((line) =>
              (line.getAttribute("data-lang") ?? "").trim().toLowerCase() ===
                lang
            );
            if (matched.length === 0) return "";
            return matched
              .map((line) => normalizeParagraphText(line.textContent ?? ""))
              .filter((text) => text.length > 0)
              .join(" ");
          };
          jpParagraphs[index] = pickLine("jp");
          gptParagraphs[index] = pickLine("gpt");
          sakuraParagraphs[index] = pickLine("sakura");
        }
      }
    } else {
      plainParagraphs = extractPlainParagraphs(root);
    }

    let title = tocMap.get(item.resolvedHref) ?? "";
    if (!title) {
      const heading = root.querySelector("h1, h2, h3, h4, h5, h6");
      if (heading) title = normalizeParagraphText(heading.textContent ?? "");
    }

    sections.push({
      sectionIndex: sections.length,
      href: item.resolvedHref,
      title,
      isPlanA,
      jpParagraphs,
      gptParagraphs,
      sakuraParagraphs,
      plainParagraphs,
    });
  }

  return sections;
}
