// Wenku EPUB -> canonical ChapterJsonlRecord converter.
//
// Converts one or both Novelia Wenku translated EPUB streams (GPT / Sakura)
// into the unified JSONL record format shared with Web novels and Wenku TXT
// volumes. Preserves JP furigana via `jpHtmlParagraphs`, illustrations as
// deduplicated assets, volume covers, TOC entries, and supports lossless
// single-side partial re-merges from existing records.

import { unzipSync } from "fflate";
import { DOMParser } from "linkedom";
import {
  computePrimaryUtf8Bytes,
  type ChapterImageBlock,
  type ChapterJsonlRecord,
} from "../../shared/jsonl.ts";
import {
  safePathSegment,
  type LangKey,
  type WenkuVolumeTocEntry,
} from "../../shared/models.ts";
import {
  EpubMergeAlignmentError,
  escapeNoveliaChapterId,
  isJvmBlank,
} from "./epub_merger.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

type XmlDoc = any;
type XmlEl = any;
type ZipArchive = Record<string, Uint8Array>;

export interface ConvertWenkuEpubToJsonlInput {
  novelId: string;
  volumeId: string;
  volumeKey: string;
  volumeTitle?: string | null;
  volumeTitleZh?: string | null;
  gptEpubBytes?: Uint8Array | null;
  sakuraEpubBytes?: Uint8Array | null;
  existingRecords?: ChapterJsonlRecord[] | null;
  existingAssets?: Map<string, Uint8Array> | null;
  gptTranslatedChapters?: Map<string, string | null> | null;
  sakuraTranslatedChapters?: Map<string, string | null> | null;
  nowIso?: string;
}

export interface ConvertWenkuEpubToJsonlResult {
  records: ChapterJsonlRecord[];
  assets: Map<string, Uint8Array>;
  cover: { ext: string; bytes: Uint8Array } | null;
  includedLangs: LangKey[];
  toc: WenkuVolumeTocEntry[];
  counts: { total: number; gpt: number; sakura: number };
}

// ---------------------------------------------------------------------------
// Generic DOM / path / ZIP helpers
// ---------------------------------------------------------------------------

function localName(el: any): string {
  const raw = el?.localName ?? el?.tagName ?? el?.nodeName ?? "";
  const text = String(raw);
  const idx = text.indexOf(":");
  return (idx >= 0 ? text.slice(idx + 1) : text).toLowerCase();
}

function childrenOf(el: any): any[] {
  return Array.from(el?.children ?? []) as any[];
}

function directChildrenByLocalName(el: any, name: string): any[] {
  const target = name.toLowerCase();
  return childrenOf(el).filter((child) => localName(child) === target);
}

function* iterateElements(root: any): Generator<any> {
  if (!root) return;
  yield root;
  for (const child of childrenOf(root)) {
    yield* iterateElements(child);
  }
}

function findFirstElement(root: any, pred: (el: any) => boolean): any | null {
  if (!root) return null;
  for (const el of iterateElements(root)) {
    if (pred(el)) return el;
  }
  return null;
}

function findAllElements(root: any, pred: (el: any) => boolean): any[] {
  const out: any[] = [];
  if (!root) return out;
  for (const el of iterateElements(root)) {
    if (pred(el)) out.push(el);
  }
  return out;
}

function getAttr(el: any, name: string): string | null {
  if (!el?.getAttribute) return null;
  const direct = el.getAttribute(name);
  if (typeof direct === "string") return direct;
  const target = name.toLowerCase();
  for (const attr of Array.from(el.attributes ?? []) as any[]) {
    const attrName = String(attr.name ?? "");
    const idx = attrName.indexOf(":");
    const local = (idx >= 0 ? attrName.slice(idx + 1) : attrName).toLowerCase();
    if (attrName.toLowerCase() === target || local === target) {
      return String(attr.value ?? "");
    }
  }
  return null;
}

function normalizeZipPath(path: string): string {
  const parts = String(path ?? "").replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function normalizeZipKey(path: string): string {
  return normalizeZipPath(path);
}

function dirname(path: string): string {
  const normalized = normalizeZipPath(path);
  const idx = normalized.lastIndexOf("/");
  return idx < 0 ? "" : normalized.slice(0, idx);
}

function relativePath(fromDir: string, toPath: string): string {
  const fromParts = fromDir ? normalizeZipPath(fromDir).split("/").filter(Boolean) : [];
  const toParts = normalizeZipPath(toPath).split("/").filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length - 1 &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const ups = fromParts.length - common;
  const rest = toParts.slice(common);
  const parts: string[] = [];
  for (let i = 0; i < ups; i++) parts.push("..");
  parts.push(...rest);
  return parts.join("/");
}

/**
 * Resolves an href/src against a ZIP directory path and rejects traversal
 * outside the archive root.
 */
function resolveZipPath(baseDir: string, href: string): string | null {
  let raw = String(href ?? "").trim();
  const hashIdx = raw.indexOf("#");
  if (hashIdx >= 0) raw = raw.slice(0, hashIdx);
  const queryIdx = raw.indexOf("?");
  if (queryIdx >= 0) raw = raw.slice(0, queryIdx);
  if (!raw) return "";
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // Keep raw href when percent-decoding fails.
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//")) return null;
  raw = raw.replace(/\\/g, "/");
  const baseParts = raw.startsWith("/")
    ? []
    : normalizeZipPath(baseDir).split("/").filter(Boolean);
  const rawParts = raw.startsWith("/") ? raw.slice(1).split("/") : raw.split("/");
  const out: string[] = [];
  for (const part of [...baseParts, ...rawParts]) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function getZipEntry(
  zip: ZipArchive | null | undefined,
  path: string,
): { key: string; bytes: Uint8Array } | null {
  if (!zip) return null;
  const normalized = normalizeZipKey(path);
  if (!normalized) return null;
  if (Object.prototype.hasOwnProperty.call(zip, path)) {
    return { key: path, bytes: zip[path] };
  }
  if (Object.prototype.hasOwnProperty.call(zip, normalized)) {
    return { key: normalized, bytes: zip[normalized] };
  }
  for (const key of Object.keys(zip)) {
    const nk = normalizeZipKey(key);
    if (nk === normalized) return { key, bytes: zip[key] };
    try {
      if (normalizeZipKey(decodeURIComponent(key)) === normalized) {
        return { key, bytes: zip[key] };
      }
    } catch {
      // Ignore malformed percent-encoding in zip keys.
    }
  }
  return null;
}

function getZipBytes(zip: ZipArchive | null | undefined, path: string): Uint8Array | null {
  return getZipEntry(zip, path)?.bytes ?? null;
}

function decodeBytes(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

function parseXmlText(text: string): XmlDoc {
  return new DOMParser().parseFromString(text, "text/xml");
}

// ---------------------------------------------------------------------------
// Inline JP HTML sanitization + plain-text extraction
// ---------------------------------------------------------------------------

const JP_PLAIN_SKIP_TAGS = new Set(["rt", "rp", "script", "style"]);
const ZH_PLAIN_SKIP_TAGS = new Set(["script", "style"]);
const INLINE_ALLOWED_TAGS = new Set([
  "ruby",
  "rb",
  "rt",
  "rp",
  "em",
  "strong",
  "br",
  "sup",
  "sub",
]);
const INLINE_DROP_SUBTREE_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "svg",
  "math",
  "link",
  "meta",
  "img",
  "input",
  "video",
  "audio",
  "source",
  "canvas",
  "picture",
]);

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function collectPlainText(node: any, skipTags: Set<string>, out: string[]): void {
  if (!node) return;
  const type = node.nodeType;
  if (type === 3 || type === 4) {
    out.push(String(node.nodeValue ?? node.textContent ?? ""));
    return;
  }
  if (type === 1) {
    if (skipTags.has(localName(node))) return;
    for (const child of Array.from(node.childNodes ?? []) as any[]) {
      collectPlainText(child, skipTags, out);
    }
    return;
  }
  for (const child of Array.from(node.childNodes ?? []) as any[]) {
    collectPlainText(child, skipTags, out);
  }
}

function extractPlainText(el: any, skipTags: Set<string>): string {
  if (!el) return "";
  const parts: string[] = [];
  if (el.nodeType === 1) {
    if (skipTags.has(localName(el))) return "";
    for (const child of Array.from(el.childNodes ?? []) as any[]) {
      collectPlainText(child, skipTags, parts);
    }
  } else {
    collectPlainText(el, skipTags, parts);
  }
  return normalizeLineEndings(parts.join(""));
}

function escapeInlineText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function containsAllowedInlineTag(node: any): boolean {
  if (!node || node.nodeType !== 1) return false;
  const tag = localName(node);
  if (INLINE_DROP_SUBTREE_TAGS.has(tag)) return false;
  if (INLINE_ALLOWED_TAGS.has(tag)) return true;
  for (const child of childrenOf(node)) {
    if (containsAllowedInlineTag(child)) return true;
  }
  return false;
}

function serializeInlineNode(node: any, out: string[]): void {
  if (!node) return;
  const type = node.nodeType;
  if (type === 3 || type === 4) {
    out.push(
      escapeInlineText(
        normalizeLineEndings(String(node.nodeValue ?? node.textContent ?? "")),
      ),
    );
    return;
  }
  if (type !== 1) return;
  const tag = localName(node);
  if (INLINE_DROP_SUBTREE_TAGS.has(tag)) return;
  const allowed = INLINE_ALLOWED_TAGS.has(tag);
  if (tag === "br") {
    out.push("<br>");
    return;
  }
  if (allowed) out.push(`<${tag}>`);
  for (const child of Array.from(node.childNodes ?? []) as any[]) {
    serializeInlineNode(child, out);
  }
  if (allowed) out.push(`</${tag}>`);
}

function serializeInlineRoot(el: any): string {
  const out: string[] = [];
  const rootTag = localName(el);
  if (INLINE_DROP_SUBTREE_TAGS.has(rootTag)) return "";
  if (INLINE_ALLOWED_TAGS.has(rootTag)) {
    serializeInlineNode(el, out);
  } else {
    for (const child of Array.from(el.childNodes ?? []) as any[]) {
      serializeInlineNode(child, out);
    }
  }
  return out.join("");
}

export function sanitizeJpInlineHtml(
  el: Element,
): { plain: string; html: string | null } {
  const node = el as any;
  const plain = extractPlainText(node, JP_PLAIN_SKIP_TAGS);
  const hasAllowed = containsAllowedInlineTag(node);
  return {
    plain,
    html: hasAllowed ? serializeInlineRoot(node) : null,
  };
}

// ---------------------------------------------------------------------------
// SVG sanitization
// ---------------------------------------------------------------------------

const SVG_DROP_TAGS = new Set(["script", "iframe", "foreignobject", "object", "embed"]);

function containsJavascriptUrl(value: string): boolean {
  const compact = value.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
  return compact.includes("javascript:") || compact.includes("vbscript:");
}

function sanitizeSvgTextFallback(text: string): string {
  return text
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, "")
    .replace(/\s+on[a-zA-Z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g, "")
    .replace(
      /\s+[a-zA-Z0-9_:-]+\s*=\s*(?:"[^"]*(?:javascript|vbscript)\s*:[^"]*"|'[^']*(?:javascript|vbscript)\s*:[^']*'|[^\s>]*(?:javascript|vbscript)\s*:[^\s>]*)/gi,
      "",
    );
}

function sanitizeSvgBytes(bytes: Uint8Array): Uint8Array {
  const text = decoder.decode(bytes);
  try {
    const doc = parseXmlText(text);
    if (!doc || !doc.documentElement) {
      return encoder.encode(sanitizeSvgTextFallback(text));
    }
    const elements = Array.from(iterateElements(doc.documentElement)) as any[];

    for (const el of elements) {
      const attrNames: string[] = [];
      for (const attr of Array.from(el.attributes ?? []) as any[]) {
        attrNames.push(String(attr.name ?? ""));
      }
      for (const attrName of attrNames) {
        const lowerFull = attrName.toLowerCase();
        const local = lowerFull.includes(":")
          ? lowerFull.slice(lowerFull.indexOf(":") + 1)
          : lowerFull;
        const value = String(el.getAttribute(attrName) ?? "");
        if (
          lowerFull.startsWith("on") ||
          local.startsWith("on") ||
          containsJavascriptUrl(value)
        ) {
          try {
            el.removeAttribute(attrName);
          } catch {
            // Ignore namespaced attribute removal failures.
          }
        }
      }
    }

    for (const el of elements) {
      if (SVG_DROP_TAGS.has(localName(el))) {
        if (el.parentNode) el.parentNode.removeChild(el);
      }
    }

    return encoder.encode(String(doc.toString()));
  } catch {
    return encoder.encode(sanitizeSvgTextFallback(text));
  }
}

// ---------------------------------------------------------------------------
// OPF / spine / cover / TOC parsing
// ---------------------------------------------------------------------------

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
  zipPath: string;
}

interface ParsedOpf {
  opfPath: string;
  opfDir: string;
  doc: XmlDoc;
  manifestItems: ManifestItem[];
  manifestById: Map<string, ManifestItem>;
  spinePaths: string[];
  spineTocId: string | null;
  coverMetaIds: string[];
}

function isXhtmlItem(item: ManifestItem): boolean {
  const mt = item.mediaType.toLowerCase();
  const href = item.href.toLowerCase();
  return (
    mt.includes("xhtml") ||
    mt === "text/html" ||
    /\.(?:xhtml|html|htm)(?:[?#].*)?$/.test(href)
  );
}

function isImageManifestItem(item: ManifestItem): boolean {
  const mt = item.mediaType.split(";")[0].trim().toLowerCase();
  if (mt.startsWith("image/")) return true;
  if (mt && mt !== "application/octet-stream") return false;
  const href = item.href.split("#")[0].split("?")[0];
  return /\.(?:jpe?g|png|gif|webp|avif|svg)$/i.test(href);
}

function findOpfPath(baseZip: ZipArchive): string | null {
  const containerBytes = getZipBytes(baseZip, "META-INF/container.xml");
  if (containerBytes) {
    try {
      const containerDoc = parseXmlText(decodeBytes(containerBytes));
      const rootfiles = findAllElements(
        containerDoc.documentElement,
        (el) => localName(el) === "rootfile",
      );
      for (const rootfile of rootfiles) {
        const fullPath = String(
          rootfile?.getAttribute("full-path") ??
            rootfile?.getAttribute("fullPath") ??
            "",
        ).trim();
        if (!fullPath) continue;
        let decoded = fullPath;
        try {
          decoded = decodeURIComponent(fullPath);
        } catch {
          // Keep raw path.
        }
        const entry =
          getZipEntry(baseZip, fullPath) ??
          getZipEntry(baseZip, decoded);
        if (entry) return entry.key;
      }
    } catch {
      // Fall through to scanning for an .opf entry.
    }
  }
  const opfKey = Object.keys(baseZip).find((key) => key.toLowerCase().endsWith(".opf"));
  return opfKey ?? null;
}

function parseOpf(baseZip: ZipArchive): ParsedOpf {
  const opfEntryPath = findOpfPath(baseZip);
  if (!opfEntryPath) throw new Error("Source EPUB does not contain an OPF package document");
  const opfEntry = getZipEntry(baseZip, opfEntryPath);
  if (!opfEntry) throw new Error(`OPF package document not found: ${opfEntryPath}`);
  const opfPath = normalizeZipKey(opfEntry.key);
  const opfDir = dirname(opfPath);
  const doc = parseXmlText(decodeBytes(opfEntry.bytes));
  if (!doc || !doc.documentElement) {
    throw new Error(`Failed to parse OPF package document: ${opfPath}`);
  }
  const manifestEl = findFirstElement(
    doc.documentElement,
    (el) => localName(el) === "manifest",
  );
  if (!manifestEl) throw new Error(`OPF manifest not found in ${opfPath}`);

  const manifestItems: ManifestItem[] = [];
  const manifestById = new Map<string, ManifestItem>();
  for (const itemEl of directChildrenByLocalName(manifestEl, "item")) {
    const id = String(itemEl.getAttribute("id") ?? "");
    const href = String(itemEl.getAttribute("href") ?? "").trim();
    const mediaType = String(itemEl.getAttribute("media-type") ?? "")
      .trim()
      .toLowerCase();
    const properties = String(itemEl.getAttribute("properties") ?? "").trim();
    const zipPath = href ? resolveZipPath(opfDir, href) ?? "" : "";
    const item: ManifestItem = { id, href, mediaType, properties, zipPath };
    manifestItems.push(item);
    if (id) manifestById.set(id, item);
  }

  const spineEl = findFirstElement(
    doc.documentElement,
    (el) => localName(el) === "spine",
  );
  const spineTocId = spineEl
    ? (String(spineEl.getAttribute("toc") ?? "").trim() || null)
    : null;
  const spinePaths: string[] = [];
  const seenSpinePaths = new Set<string>();
  if (spineEl) {
    for (const itemref of directChildrenByLocalName(spineEl, "itemref")) {
      const idref = String(itemref.getAttribute("idref") ?? "").trim();
      const item = manifestById.get(idref);
      if (!item || !item.zipPath || !isXhtmlItem(item)) continue;
      const path = normalizeZipKey(item.zipPath);
      if (!seenSpinePaths.has(path)) {
        seenSpinePaths.add(path);
        spinePaths.push(path);
      }
    }
  }

  const metadataEl =
    findFirstElement(doc.documentElement, (el) => localName(el) === "metadata") ??
    doc.documentElement;
  const coverMetaIds: string[] = [];
  for (const meta of findAllElements(metadataEl, (el) => localName(el) === "meta")) {
    const name = String(meta.getAttribute("name") ?? "").trim().toLowerCase();
    if (name !== "cover") continue;
    const content = String(meta.getAttribute("content") ?? "").trim();
    if (content) coverMetaIds.push(content);
  }

  return {
    opfPath,
    opfDir,
    doc,
    manifestItems,
    manifestById,
    spinePaths,
    spineTocId,
    coverMetaIds,
  };
}

interface RawTocEntry {
  path: string;
  title: string;
  subitems?: RawTocEntry[];
}

function parseNavPointsRaw(parent: any, baseDir: string): RawTocEntry[] {
  const out: RawTocEntry[] = [];
  for (const navPoint of directChildrenByLocalName(parent, "navpoint")) {
    const navLabel =
      directChildrenByLocalName(navPoint, "navlabel")[0] ??
      findFirstElement(navPoint, (el) => localName(el) === "navlabel");
    const textEl = navLabel
      ? (directChildrenByLocalName(navLabel, "text")[0] ??
        findFirstElement(navLabel, (el) => localName(el) === "text"))
      : null;
    const title = String(textEl?.textContent ?? "").trim();
    const content =
      directChildrenByLocalName(navPoint, "content")[0] ?? null;
    const src = String(content?.getAttribute("src") ?? "");
    const path = src ? resolveZipPath(baseDir, src) ?? "" : "";
    const subitems = parseNavPointsRaw(navPoint, baseDir);
    if (!title && !path && subitems.length === 0) continue;
    const entry: RawTocEntry = { path, title };
    if (subitems.length > 0) entry.subitems = subitems;
    out.push(entry);
  }
  return out;
}

function parseNavListRaw(navEl: any, baseDir: string): RawTocEntry[] {
  const firstOl =
    directChildrenByLocalName(navEl, "ol")[0] ??
    findFirstElement(navEl, (el) => localName(el) === "ol");
  if (!firstOl) return [];

  const parseOl = (olEl: any): RawTocEntry[] => {
    const out: RawTocEntry[] = [];
    for (const li of directChildrenByLocalName(olEl, "li")) {
      const direct = childrenOf(li);
      const link =
        direct.find((c) => localName(c) === "a") ??
        direct.find((c) => localName(c) === "span") ??
        null;
      const title = String(link?.textContent ?? "").trim();
      const rawHref = String(link?.getAttribute?.("href") ?? "");
      const path = rawHref ? resolveZipPath(baseDir, rawHref) ?? "" : "";
      const nestedOl = direct.find((c) => localName(c) === "ol") ?? null;
      const subitems = nestedOl ? parseOl(nestedOl) : [];
      if (!title && !path && subitems.length === 0) continue;
      const entry: RawTocEntry = { path, title };
      if (subitems.length > 0) entry.subitems = subitems;
      out.push(entry);
    }
    return out;
  };

  return parseOl(firstOl);
}

function extractNavEntries(parsed: ParsedOpf, baseZip: ZipArchive): RawTocEntry[] {
  let navPath: string | null = null;
  const navItem = parsed.manifestItems.find((it) =>
    it.properties.toLowerCase().split(/\s+/).includes("nav") ||
    /(?:^|\/)(?:nav|toc)\.x?html?$/i.test(it.href.split("#")[0].split("?")[0])
  );
  if (navItem?.zipPath) navPath = normalizeZipKey(navItem.zipPath);
  if (!navPath) {
    const key = Object.keys(baseZip).find((k) =>
      /(?:^|\/)(?:nav|toc)\.x?html?$/i.test(k)
    );
    if (key) navPath = normalizeZipKey(key);
  }
  if (!navPath) return [];
  const bytes = getZipBytes(baseZip, navPath);
  if (!bytes) return [];
  try {
    const navDoc = parseXmlText(decodeBytes(bytes));
    const navs = findAllElements(
      navDoc.documentElement,
      (el) => localName(el) === "nav",
    );
    if (navs.length === 0) return [];
    const chosen = navs.find((nv) => {
      const typeVal = String(
        getAttr(nv, "epub:type") ?? getAttr(nv, "type") ?? "",
      ).toLowerCase();
      const role = String(nv.getAttribute("role") ?? "").toLowerCase();
      return typeVal.split(/\s+/).includes("toc") || role.includes("doc-toc");
    }) ?? navs[0];
    const entries = parseNavListRaw(chosen, dirname(navPath));
    if (entries.length > 0) return entries;
  } catch {
    // Fall through to NCX/extraction fallback.
  }
  return [];
}

function extractNcxEntries(parsed: ParsedOpf, baseZip: ZipArchive): RawTocEntry[] {
  let ncxPath: string | null = null;
  if (parsed.spineTocId) {
    const item = parsed.manifestById.get(parsed.spineTocId);
    if (item?.zipPath) ncxPath = normalizeZipKey(item.zipPath);
  }
  if (!ncxPath) {
    const item = parsed.manifestItems.find(
      (it) =>
        it.mediaType === "application/x-dtbncx+xml" ||
        /\.ncx(?:[?#].*)?$/i.test(it.href),
    );
    if (item?.zipPath) ncxPath = normalizeZipKey(item.zipPath);
  }
  if (!ncxPath) {
    const key = Object.keys(baseZip).find((k) => k.toLowerCase().endsWith(".ncx"));
    if (key) ncxPath = normalizeZipKey(key);
  }
  if (!ncxPath) return [];
  const bytes = getZipBytes(baseZip, ncxPath);
  if (!bytes) return [];
  try {
    const ncxDoc = parseXmlText(decodeBytes(bytes));
    const navMap = findFirstElement(
      ncxDoc.documentElement,
      (el) => localName(el) === "navmap",
    );
    if (!navMap) return [];
    return parseNavPointsRaw(navMap, dirname(ncxPath));
  } catch {
    return [];
  }
}

function indexTocTitles(entries: RawTocEntry[], map: Map<string, string>): void {
  for (const entry of entries) {
    if (entry.path && entry.title) {
      const key = normalizeZipKey(entry.path);
      if (!map.has(key)) map.set(key, entry.title);
    }
    if (entry.subitems?.length) indexTocTitles(entry.subitems, map);
  }
}

function extractTocAndTitles(
  parsed: ParsedOpf,
  baseZip: ZipArchive,
): { rawEntries: RawTocEntry[]; titleByPath: Map<string, string> } {
  const navEntries = extractNavEntries(parsed, baseZip);
  const ncxEntries = extractNcxEntries(parsed, baseZip);
  const titleByPath = new Map<string, string>();
  indexTocTitles(navEntries, titleByPath);
  indexTocTitles(ncxEntries, titleByPath);

  const chosen = navEntries.length > 0
    ? navEntries
    : ncxEntries.length > 0
    ? ncxEntries
    : null;
  if (chosen) {
    return { rawEntries: chosen, titleByPath };
  }

  const fallback: RawTocEntry[] = [];
  for (const spinePath of parsed.spinePaths) {
    let title = titleByPath.get(normalizeZipKey(spinePath)) ?? "";
    if (!title) {
      const bytes = getZipBytes(baseZip, spinePath);
      if (bytes) {
        try {
          const xdoc = parseXmlText(decodeBytes(bytes));
          title = extractFallbackTitle(xdoc) ?? "";
        } catch {
          // Ignore and use filename fallback.
        }
      }
    }
    if (!title) title = spinePath.split("/").pop() ?? spinePath;
    if (!titleByPath.has(normalizeZipKey(spinePath))) {
      titleByPath.set(normalizeZipKey(spinePath), title);
    }
    fallback.push({ path: spinePath, title });
  }
  return { rawEntries: fallback, titleByPath };
}

function toPublicToc(entries: RawTocEntry[]): WenkuVolumeTocEntry[] {
  const out: WenkuVolumeTocEntry[] = [];
  for (const entry of entries) {
    const normalizedPath = entry.path ? normalizeZipKey(entry.path) : "";
    const publicEntry: WenkuVolumeTocEntry = {
      href: normalizedPath
        ? `ch:${escapeNoveliaChapterId(normalizedPath)}`
        : "",
      title: entry.title,
    };
    if (entry.subitems?.length) {
      const subitems = toPublicToc(entry.subitems);
      if (subitems.length > 0) publicEntry.subitems = subitems;
    }
    out.push(publicEntry);
  }
  return out;
}

const ALLOWED_IMAGE_EXTS = new Set(["jpg", "png", "webp", "gif", "avif", "svg"]);

function extFromHref(href: string): string {
  const clean = String(href ?? "").split("#")[0].split("?")[0];
  const base = clean.replace(/\\/g, "/").split("/").pop() ?? clean;
  const dot = base.lastIndexOf(".");
  let ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (ext === "jpeg") ext = "jpg";
  return ext;
}

function normalizeImageExt(href: string, mediaType: string): string {
  const mediaMap: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/pjpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
  };
  const mt = String(mediaType ?? "").split(";")[0].trim().toLowerCase();
  const fromMedia = mediaMap[mt] ?? "";
  const fromHref = extFromHref(href);
  if (ALLOWED_IMAGE_EXTS.has(fromHref)) return fromHref;
  if (ALLOWED_IMAGE_EXTS.has(fromMedia)) return fromMedia;
  return fromMedia || "jpg";
}

function normalizeAssetExt(path: string): string {
  const fromHref = extFromHref(path);
  if (ALLOWED_IMAGE_EXTS.has(fromHref)) return fromHref;
  if (/^[a-z0-9]{1,8}$/.test(fromHref)) return fromHref;
  return "jpg";
}

function coverCandidates(opf: ParsedOpf): ManifestItem[] {
  const candidates: ManifestItem[] = [];
  const seen = new Set<string>();
  const push = (item: ManifestItem | null | undefined): void => {
    if (!item || !item.zipPath) return;
    const key = item.zipPath || item.id || item.href;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(item);
  };

  // Priority 1: EPUB3 cover-image property.
  for (const item of opf.manifestItems) {
    const props = item.properties.toLowerCase().split(/\s+/);
    if (props.includes("cover-image")) push(item);
  }

  // Priority 2: EPUB2 <meta name="cover" content="item-id"/>.
  for (const contentId of opf.coverMetaIds) {
    const exact = opf.manifestById.get(contentId);
    if (exact) {
      push(exact);
      continue;
    }
    const lower = contentId.toLowerCase();
    const matched = opf.manifestItems.find((item) =>
      item.id.toLowerCase() === lower
    );
    if (matched) {
      push(matched);
      continue;
    }
    const byHref = opf.manifestItems.find((item) =>
      item.href === contentId || item.zipPath === contentId
    );
    if (byHref) push(byHref);
  }

  // Priority 3: manifest image whose id/href mentions "cover".
  const fuzzy = opf.manifestItems.find((item) =>
    isImageManifestItem(item) &&
    (/cover/i.test(item.id) || /cover/i.test(item.href))
  );
  if (fuzzy) push(fuzzy);

  return candidates;
}

function extractCover(
  primaryOpf: ParsedOpf,
  primaryZip: ZipArchive,
  secondaryOpf: ParsedOpf | null,
  secondaryZip: ZipArchive | null,
): { ext: string; bytes: Uint8Array } | null {
  const groups: Array<{ opf: ParsedOpf; zip: ZipArchive }> = [
    { opf: primaryOpf, zip: primaryZip },
  ];
  if (secondaryOpf && secondaryZip) {
    groups.push({ opf: secondaryOpf, zip: secondaryZip });
  }
  for (const group of groups) {
    for (const item of coverCandidates(group.opf)) {
      const bytes =
        getZipBytes(group.zip, item.zipPath) ??
        getZipBytes(primaryZip, item.zipPath) ??
        getZipBytes(secondaryZip, item.zipPath);
      if (!bytes) continue;
      const ext = normalizeImageExt(item.href, item.mediaType);
      return {
        ext,
        bytes: ext === "svg" ? sanitizeSvgBytes(bytes) : bytes,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chapter document extraction (Novelia mode=jp-zh interleaved paragraphs)
// ---------------------------------------------------------------------------

interface ExtractedParagraphEntry {
  jpPlain: string;
  jpHtml: string | null;
  zhPlain: string | null;
}

interface ExtractedImageRef {
  src: string;
  alt: string | null;
  afterParagraph: number;
}

interface ExtractedChapterDoc {
  entries: ExtractedParagraphEntry[];
  images: ExtractedImageRef[];
  translated: boolean;
  fallbackTitle: string | null;
}

function styleHasOpacity04(el: any): boolean {
  const style = getAttr(el, "style");
  if (!style) return false;
  return style.split(";").some((part) =>
    /^opacity\s*:\s*0?\.40*(?:\s*!important)?\s*$/i.test(part.trim())
  );
}

function collectElementsByLocalName(root: any, name: string, out: any[]): void {
  if (!root || root.nodeType !== 1) return;
  if (localName(root) === name) out.push(root);
  for (const child of childrenOf(root)) {
    collectElementsByLocalName(child, name, out);
  }
}

function getImageSrc(el: any): string {
  const tag = localName(el);
  const target = tag === "img" ? "src" : "href";
  const direct = getAttr(el, target);
  if (typeof direct === "string" && direct.trim().length > 0) return direct;
  for (const attr of Array.from(el?.attributes ?? []) as any[]) {
    const attrName = String(attr.name ?? "");
    const idx = attrName.indexOf(":");
    const attrLocal = (idx >= 0 ? attrName.slice(idx + 1) : attrName).toLowerCase();
    if (attrLocal === target) {
      const value = String(attr.value ?? "");
      if (value.trim().length > 0) return value;
    }
  }
  return direct ?? "";
}

function containsImageElement(el: any): boolean {
  for (const child of childrenOf(el)) {
    const tag = localName(child);
    if (tag === "img" || tag === "image") return true;
    if (containsImageElement(child)) return true;
  }
  return false;
}

function extractFallbackTitle(doc: XmlDoc): string | null {
  const titleEl = findFirstElement(
    doc?.documentElement,
    (el) => localName(el) === "title",
  );
  const title = String(titleEl?.textContent ?? "").trim();
  if (title) return title;
  const heading = findFirstElement(doc?.documentElement, (el) =>
    /^h[1-6]$/.test(localName(el))
  );
  const headingText = String(heading?.textContent ?? "").trim();
  return headingText || null;
}

function extractChapterDocument(doc: XmlDoc): ExtractedChapterDoc {
  const body =
    findFirstElement(doc?.documentElement, (el) => localName(el) === "body") ??
    doc?.documentElement ??
    null;
  const allPs: any[] = [];
  if (body) collectElementsByLocalName(body, "p", allPs);

  type PRole =
    | { kind: "pair"; jpEl: any; zhEl: any | null }
    | { kind: "consumed" }
    | { kind: "blank" };
  const roles = new Map<any, PRole>();
  let i = 0;
  while (i < allPs.length) {
    const el = allPs[i];
    if (isJvmBlank(String(el.textContent ?? ""))) {
      roles.set(el, { kind: "blank" });
      i += 1;
      continue;
    }
    if (styleHasOpacity04(el)) {
      const next = allPs[i + 1];
      const nextIsImageOnly = !!next &&
        isJvmBlank(String(next.textContent ?? "")) &&
        containsImageElement(next);
      if (next && !styleHasOpacity04(next) && !nextIsImageOnly) {
        roles.set(el, { kind: "pair", jpEl: el, zhEl: next });
        roles.set(next, { kind: "consumed" });
        i += 2;
        continue;
      }
    }
    roles.set(el, { kind: "pair", jpEl: el, zhEl: null });
    i += 1;
  }

  const entries: ExtractedParagraphEntry[] = [];
  const images: ExtractedImageRef[] = [];

  const pushImageRef = (el: any, afterParagraph: number): void => {
    const src = getImageSrc(el).trim();
    if (!src) return;
    const altRaw = getAttr(el, "alt");
    const alt = typeof altRaw === "string" && altRaw.length > 0 ? altRaw : null;
    images.push({ src, alt, afterParagraph });
  };

  const collectImagesInside = (container: any, afterParagraph: number): void => {
    for (const child of childrenOf(container)) {
      const tag = localName(child);
      if (tag === "img" || tag === "image") {
        pushImageRef(child, afterParagraph);
        continue;
      }
      if (tag === "script" || tag === "style") continue;
      collectImagesInside(child, afterParagraph);
    }
  };

  const walk = (el: any): void => {
    if (!el || el.nodeType !== 1) return;
    const tag = localName(el);
    if (tag === "p") {
      const role = roles.get(el);
      if (role?.kind === "pair") {
        const jp = sanitizeJpInlineHtml(role.jpEl as Element);
        let zhPlain: string | null = null;
        if (role.zhEl) {
          zhPlain = extractPlainText(role.zhEl, ZH_PLAIN_SKIP_TAGS);
        }
        entries.push({
          jpPlain: jp.plain,
          jpHtml: jp.html,
          zhPlain,
        });
        collectImagesInside(role.jpEl, entries.length - 1);
        return;
      }
      if (role?.kind === "consumed") return;
      collectImagesInside(el, entries.length - 1);
      return;
    }
    if (tag === "img" || tag === "image") {
      pushImageRef(el, entries.length - 1);
      return;
    }
    if (tag === "script" || tag === "style") return;
    for (const child of childrenOf(el)) walk(child);
  };

  if (body) walk(body);

  return {
    entries,
    images,
    translated: entries.some((entry) => entry.zhPlain !== null),
    fallbackTitle: extractFallbackTitle(doc),
  };
}

// ---------------------------------------------------------------------------
// Chapter-map lookup (glossary UUIDs)
// ---------------------------------------------------------------------------

function chapterMapCandidates(zipPath: string, opfDir: string): string[] {
  const abs = normalizeZipKey(zipPath);
  const rel = relativePath(opfDir, abs);
  const paths = new Set<string>([abs, "/" + abs, rel, "/" + rel]);
  const out: string[] = [];
  const push = (value: string) => {
    if (value && !out.includes(value)) out.push(value);
  };
  for (const p of paths) {
    if (!p) continue;
    push(p);
    const escaped = p.replace(/\//g, ".");
    push(escaped);
    push(escaped.replace(/^\.+/, ""));
  }
  const escapedAbs = escapeNoveliaChapterId(abs);
  push(escapedAbs);
  push("." + escapedAbs);
  return out;
}

function lookupChapterMap(
  map: Map<string, string | null> | null | undefined,
  zipPath: string,
  opfDir: string,
): { found: boolean; value: string | null } {
  if (!map) return { found: false, value: null };
  for (const candidate of chapterMapCandidates(zipPath, opfDir)) {
    if (map.has(candidate)) {
      return { found: true, value: map.get(candidate) ?? null };
    }
  }
  const escaped = escapeNoveliaChapterId(zipPath);
  const normalized = normalizeZipKey(zipPath);
  for (const [key, value] of map.entries()) {
    const nk = normalizeZipKey(key);
    if (nk === normalized || nk === escaped || escapeNoveliaChapterId(nk) === escaped) {
      return { found: true, value: value ?? null };
    }
  }
  return { found: false, value: null };
}

// ---------------------------------------------------------------------------
// Main converter
// ---------------------------------------------------------------------------

function findExistingRecord(
  existingRecords: ChapterJsonlRecord[],
  existingById: Map<string, ChapterJsonlRecord>,
  spinePath: string,
): ChapterJsonlRecord | null {
  const id = escapeNoveliaChapterId(spinePath);
  const direct = existingById.get(id);
  if (direct) return direct;
  const alt = escapeNoveliaChapterId("/" + spinePath);
  const directAlt = existingById.get(alt);
  if (directAlt) return directAlt;
  const wanted = id.replace(/^\.+/, "");
  for (const rec of existingRecords) {
    if (rec && typeof rec.chapterId === "string") {
      if (rec.chapterId.replace(/^\.+/, "") === wanted) return rec;
    }
  }
  return null;
}

function resolveGlossaryUuid(
  paragraphs: string[] | null,
  newUsed: boolean,
  existingHas: boolean,
  existingUuid: string | null | undefined,
  map: Map<string, string | null> | null | undefined,
  spinePath: string,
  opfDir: string,
): string | null {
  if (paragraphs === null) return null;
  if (newUsed) {
    const hit = lookupChapterMap(map, spinePath, opfDir);
    if (hit.found) {
      return hit.value !== null ? hit.value : null;
    }
    if (existingHas && typeof existingUuid === "string" && existingUuid.length > 0) {
      return existingUuid;
    }
    return null;
  }
  if (existingHas) {
    return typeof existingUuid === "string" && existingUuid.length > 0
      ? existingUuid
      : null;
  }
  return null;
}

export function convertWenkuEpubToJsonl(
  input: ConvertWenkuEpubToJsonlInput,
): ConvertWenkuEpubToJsonlResult {
  const gptZip = input.gptEpubBytes ? unzipSync(input.gptEpubBytes) : null;
  const sakuraZip = input.sakuraEpubBytes ? unzipSync(input.sakuraEpubBytes) : null;
  if (!gptZip && !sakuraZip) {
    throw new Error(
      "convertWenkuEpubToJsonl requires at least one source EPUB (gptEpubBytes or sakuraEpubBytes)",
    );
  }

  const primaryZip = gptZip ?? sakuraZip!;
  const secondaryZip: ZipArchive | null = gptZip ? sakuraZip : null;
  const primaryOpf = parseOpf(primaryZip);
  const secondaryOpf = secondaryZip ? parseOpf(secondaryZip) : null;

  const { rawEntries, titleByPath } = extractTocAndTitles(primaryOpf, primaryZip);
  const toc = toPublicToc(rawEntries);
  const cover = extractCover(primaryOpf, primaryZip, secondaryOpf, secondaryZip);

  const volumeSeg = safePathSegment(input.volumeKey);
  const assetsPrefix = `volumes/${volumeSeg}.assets/`;
  const updatedAt = input.nowIso ?? new Date().toISOString();

  const existingRecords = Array.isArray(input.existingRecords)
    ? input.existingRecords.filter((rec): rec is ChapterJsonlRecord =>
      !!rec && typeof rec === "object"
    )
    : [];
  const existingById = new Map<string, ChapterJsonlRecord>();
  for (const rec of existingRecords) {
    if (typeof rec.chapterId === "string") existingById.set(rec.chapterId, rec);
  }
  let existingCover: string | null = null;
  for (const rec of existingRecords) {
    if (typeof rec.volumeCover === "string" && rec.volumeCover.length > 0) {
      existingCover = rec.volumeCover;
      break;
    }
  }
  const volumeCoverPath = cover
    ? `volumes/${volumeSeg}.cover.${cover.ext}`
    : existingCover;

  const assets = new Map<string, Uint8Array>();
  if (input.existingAssets) {
    for (const [key, bytes] of input.existingAssets.entries()) {
      assets.set(key, bytes);
    }
  }

  const ensureExistingAsset = (assetPath: string): void => {
    if (assets.has(assetPath)) return;
    const base = assetPath.split("/").pop() ?? assetPath;
    for (const [key, bytes] of input.existingAssets ?? []) {
      if (key === assetPath || key === base || key.endsWith(`/${base}`)) {
        assets.set(assetPath, bytes);
        return;
      }
    }
  };

  const imageAllocByZipPath = new Map<
    string,
    { assetPath: string; bytes: Uint8Array; filename: string }
  >();
  let imageCounter = 0;

  const allocateImage = (
    zipPath: string,
  ): { assetPath: string; bytes: Uint8Array; filename: string } | null => {
    const normalized = normalizeZipKey(zipPath);
    if (!normalized) return null;
    const existingAlloc = imageAllocByZipPath.get(normalized);
    if (existingAlloc) return existingAlloc;
    const rawBytes =
      getZipBytes(primaryZip, normalized) ??
      getZipBytes(secondaryZip, normalized);
    if (!rawBytes) return null;
    const ext = normalizeAssetExt(normalized);
    const bytes = ext === "svg" ? sanitizeSvgBytes(rawBytes) : rawBytes;
    const filename = `img-${String(++imageCounter).padStart(3, "0")}.${ext}`;
    const assetPath = `${assetsPrefix}${filename}`;
    assets.set(assetPath, bytes);
    const allocated = { assetPath, bytes, filename };
    imageAllocByZipPath.set(normalized, allocated);
    return allocated;
  };

  const parseSourceChapter = (
    zip: ZipArchive | null,
    spinePath: string,
  ): ExtractedChapterDoc | null => {
    if (!zip) return null;
    const bytes = getZipBytes(zip, spinePath);
    if (!bytes) return null;
    try {
      const doc = parseXmlText(decodeBytes(bytes));
      if (!doc || !doc.documentElement) return null;
      return extractChapterDocument(doc);
    } catch {
      return null;
    }
  };

  const records: ChapterJsonlRecord[] = [];
  const spinePaths = primaryOpf.spinePaths;

  for (let seq = 0; seq < spinePaths.length; seq++) {
    const spinePath = normalizeZipKey(spinePaths[seq]);
    const chapterId = escapeNoveliaChapterId(spinePath);
    const existing = findExistingRecord(existingRecords, existingById, spinePath);

    const gptChapter = parseSourceChapter(gptZip, spinePath);
    const sakuraChapter = parseSourceChapter(sakuraZip, spinePath);

    // Canonical JP source selection mirrors epub_merger: prefer an untranslated
    // stream's untouched JP, then Sakura, then GPT, then existing records.
    let chosenNewChapter: ExtractedChapterDoc | null = null;
    if (gptChapter && !gptChapter.translated) {
      chosenNewChapter = gptChapter;
    } else if (sakuraChapter && !sakuraChapter.translated) {
      chosenNewChapter = sakuraChapter;
    } else if (sakuraChapter) {
      chosenNewChapter = sakuraChapter;
    } else if (gptChapter) {
      chosenNewChapter = gptChapter;
    }

    let paragraphs: string[];
    let jpHtmls: Array<string | null>;
    let sourceImages: ExtractedImageRef[] = [];

    if (chosenNewChapter) {
      paragraphs = chosenNewChapter.entries.map((e) => e.jpPlain);
      jpHtmls = chosenNewChapter.entries.map((e) => e.jpHtml);
      sourceImages = chosenNewChapter.images;
    } else if (existing && Array.isArray(existing.paragraphs)) {
      paragraphs = [...existing.paragraphs];
      jpHtmls = Array.isArray(existing.jpHtmlParagraphs) &&
          existing.jpHtmlParagraphs.length === paragraphs.length
        ? existing.jpHtmlParagraphs.map((v) =>
          typeof v === "string" ? v : null
        )
        : paragraphs.map(() => null);
    } else {
      throw new Error(`Spine XHTML not found in any source EPUB: ${spinePath}`);
    }

    if (
      chosenNewChapter && !jpHtmls.some((v) => v !== null) &&
      existing && Array.isArray(existing.jpHtmlParagraphs) &&
      existing.jpHtmlParagraphs.length === paragraphs.length
    ) {
      const existingHtml = existing.jpHtmlParagraphs.map((v) =>
        typeof v === "string" ? v : null
      );
      if (existingHtml.some((v) => v !== null)) jpHtmls = existingHtml;
    }

    const existingHasGpt = !!existing && Array.isArray(existing.gptParagraphs);
    const existingHasSakura = !!existing &&
      Array.isArray(existing.sakuraParagraphs);

    let gptParagraphs: string[] | null = null;
    let newGptUsed = false;
    if (gptChapter && gptChapter.translated) {
      if (gptChapter.entries.length !== paragraphs.length) {
        throw new EpubMergeAlignmentError(
          `GPT paragraph count mismatch for ${spinePath}: expected ${paragraphs.length}, got ${gptChapter.entries.length}`,
        );
      }
      gptParagraphs = gptChapter.entries.map((e) => e.zhPlain ?? "");
      newGptUsed = true;
    } else if (existingHasGpt) {
      if (existing!.gptParagraphs!.length === paragraphs.length) {
        gptParagraphs = [...existing!.gptParagraphs!];
      }
    }

    let sakuraParagraphs: string[] | null = null;
    let newSakuraUsed = false;
    if (sakuraChapter && sakuraChapter.translated) {
      if (sakuraChapter.entries.length !== paragraphs.length) {
        throw new EpubMergeAlignmentError(
          `Sakura paragraph count mismatch for ${spinePath}: expected ${paragraphs.length}, got ${sakuraChapter.entries.length}`,
        );
      }
      sakuraParagraphs = sakuraChapter.entries.map((e) => e.zhPlain ?? "");
      newSakuraUsed = true;
    } else if (existingHasSakura) {
      if (existing!.sakuraParagraphs!.length === paragraphs.length) {
        sakuraParagraphs = [...existing!.sakuraParagraphs!];
      }
    }

    // Cross-stream translation alignment check.
    if (
      gptParagraphs !== null && sakuraParagraphs !== null &&
      gptParagraphs.length !== sakuraParagraphs.length
    ) {
      throw new EpubMergeAlignmentError(
        `GPT/Sakura paragraph count mismatch for ${spinePath}: gpt=${gptParagraphs.length}, sakura=${sakuraParagraphs.length}`,
      );
    }

    const opfDir = primaryOpf.opfDir;
    const gptGlossaryUuid = resolveGlossaryUuid(
      gptParagraphs,
      newGptUsed,
      existingHasGpt,
      existing?.gptGlossaryUuid ?? null,
      input.gptTranslatedChapters ?? null,
      spinePath,
      opfDir,
    );
    const sakuraGlossaryUuid = resolveGlossaryUuid(
      sakuraParagraphs,
      newSakuraUsed,
      existingHasSakura,
      existing?.sakuraGlossaryUuid ?? null,
      input.sakuraTranslatedChapters ?? null,
      spinePath,
      secondaryOpf?.opfDir ?? opfDir,
    );

    let images: ChapterImageBlock[] = [];
    if (chosenNewChapter) {
      for (const ref of sourceImages) {
        const resolved = resolveZipPath(dirname(spinePath), ref.src);
        if (!resolved) continue;
        const allocated = allocateImage(resolved);
        if (!allocated) continue;
        images.push({
          afterParagraph: ref.afterParagraph,
          assetPath: allocated.assetPath,
          alt: ref.alt,
        });
      }
    }
    if (
      images.length === 0 && existing && Array.isArray(existing.images) &&
      existing.images.length > 0
    ) {
      images = existing.images.map((img) => ({ ...img }));
      for (const img of images) ensureExistingAsset(img.assetPath);
    }

    const tocTitleRaw = titleByPath.get(normalizeZipKey(spinePath));
    const tocTitle = typeof tocTitleRaw === "string" && tocTitleRaw.length > 0
      ? tocTitleRaw
      : null;
    const existingTitleJp =
      typeof existing?.titleJp === "string" && existing.titleJp.length > 0
        ? existing.titleJp
        : null;
    const docTitle =
      gptChapter?.fallbackTitle ?? sakuraChapter?.fallbackTitle ?? null;
    const titleJp = tocTitle ?? existingTitleJp ?? docTitle ??
      (spinePath.split("/").pop() ?? spinePath);
    const titleZh = typeof existing?.titleZh === "string"
      ? existing.titleZh
      : null;

    const hasAnyJpHtml = jpHtmls.some((v) => v !== null);
    const jpHtmlParagraphs = hasAnyJpHtml ? jpHtmls : null;

    const record: ChapterJsonlRecord = {
      v: 1,
      seq,
      chapterId,
      volumeKey: volumeSeg,
      volumeTitle: input.volumeTitle ?? null,
      volumeTitleZh: input.volumeTitleZh ?? null,
      volumeCover: volumeCoverPath,
      titleJp,
      titleZh,
      paragraphs,
      gptParagraphs,
      sakuraParagraphs,
      jpHtmlParagraphs,
      images: images.length > 0 ? images : null,
      gptGlossaryUuid,
      sakuraGlossaryUuid,
      lang: "ja",
      primaryUtf8Bytes: computePrimaryUtf8Bytes({
        paragraphs,
        gptParagraphs,
        sakuraParagraphs,
      }),
      updatedAt,
      contentHash: null,
    };
    records.push(record);
  }

  const counts = { total: records.length, gpt: 0, sakura: 0 };
  for (const rec of records) {
    if (rec.gptParagraphs !== null) counts.gpt += 1;
    if (rec.sakuraParagraphs !== null) counts.sakura += 1;
  }
  const includedLangs: LangKey[] = ["jp"];
  if (counts.gpt > 0) includedLangs.push("gpt");
  if (counts.sakura > 0) includedLangs.push("sakura");

  return {
    records,
    assets,
    cover,
    includedLangs,
    toc,
    counts,
  };
}
