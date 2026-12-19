// Wenku Plan-A Semantic EPUB Merger
//
// Merges Novelia Wenku GPT / Sakura EPUB streams (and previously merged Plan-A
// EPUBs) into a single semantic-tagged EPUB whose paragraphs are wrapped in
// lossless `.nl-pair` blocks. The merge is idempotent and supports lossless
// partial re-merges from an existing Plan-A EPUB.

import { unzipSync, zipSync } from "fflate";
import { DOMParser } from "linkedom";
import type {
  LangKey,
  NoveliaEpubMergeManifest,
  WenkuVolumeTocEntry,
} from "../../shared/models.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const OPF_NS = "http://www.idpf.org/2007/opf";

export const PLAN_A_CSS_PATH = "OEBPS/Styles/novelia-plan-a.css";
export const PLAN_A_MANIFEST_PATH = "META-INF/novelia-merge.json";

const PLAN_A_CSS_TEXT = `/* Wenku Plan-A semantic EPUB stylesheet (pure block layout) */
html, body {
  writing-mode: horizontal-tb !important;
  -epub-writing-mode: horizontal-tb !important;
  -webkit-writing-mode: horizontal-tb !important;
}
.nl-pair {
  display: block;
}
.nl-line {
  display: block;
}
.nl-anchor {
  height: 0;
  margin: 0;
  padding: 0;
  overflow: hidden;
  break-after: avoid;
}
img, svg {
  max-width: 100%;
  height: auto;
}
html:not([data-nl-hydrated]) .nl-jp {
  opacity: 0.68;
  font-size: 0.92em;
}
html[data-nl-hydrated="1"] .nl-line[data-slot="hidden"] {
  display: none !important;
}
html[data-nl-furigana="hide"] rt, html[data-nl-furigana="hide"] rp {
  display: none !important;
}
`;

export interface MergeWenkuEpubInput {
  novelId: string;
  volumeId: string;
  counts: { total: number; gpt: number; sakura: number };
  gptEpubBytes?: Uint8Array | null;
  sakuraEpubBytes?: Uint8Array | null;
  existingPlanAEpubBytes?: Uint8Array | null;
  gptTranslatedChapters?: Map<string, string | null> | null;
  sakuraTranslatedChapters?: Map<string, string | null> | null;
  prevMergeRev?: number;
}

export interface MergeWenkuEpubResult {
  epubBytes: Uint8Array;
  manifest: NoveliaEpubMergeManifest;
  includedLangs: LangKey[];
  toc: WenkuVolumeTocEntry[];
}

export class EpubMergeAlignmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpubMergeAlignmentError";
  }
}

/** Matches Novelia/Kotlin JVM blank text (`isBlank` + fullwidth space). */
export function isJvmBlank(text: string): boolean {
  return /^[\s\u001c-\u001f\u00A0\u3000]*$/u.test(text ?? "");
}

/**
 * Mirrors Novelia's `name.escapePath()` for matching `/translate-v2` chapter
 * map keys: `/` becomes `.`. Callers matching chapter maps should accept both
 * leading-slash and no-leading-slash forms.
 */
export function escapeNoveliaChapterId(zipPath: string): string {
  return zipPath.replace(/\\/g, "/").replace(/\//g, ".");
}

// ---------------------------------------------------------------------------
// Path / ZIP helpers
// ---------------------------------------------------------------------------

function normalizeZipPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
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

function resolveZipPath(baseDir: string, href: string): string {
  let raw = href.trim();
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
  if (raw.startsWith("/")) return normalizeZipPath(raw);
  return normalizeZipPath((baseDir ? baseDir + "/" : "") + raw);
}

type ZipArchive = Record<string, Uint8Array>;

function getZipEntry(
  zip: ZipArchive | null | undefined,
  path: string,
): { key: string; bytes: Uint8Array } | null {
  if (!zip) return null;
  const normalized = normalizeZipKey(path);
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

// ---------------------------------------------------------------------------
// Minimal DOM helpers (linkedom XML documents)
// ---------------------------------------------------------------------------

type XmlDoc = any;
type XmlEl = any;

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

function collectDescendantElements(root: any): any[] {
  const out: any[] = [];
  const visit = (el: any) => {
    for (const child of childrenOf(el)) {
      out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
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

function hasClass(el: any, cls: string): boolean {
  const raw = el?.getAttribute?.("class") ?? "";
  return String(raw).split(/\s+/).includes(cls);
}

function hasAncestorLocalName(el: any, name: string): boolean {
  const target = name.toLowerCase();
  let cur = el?.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && localName(cur) === target) return true;
    cur = cur.parentNode;
  }
  return false;
}

/**
 * linkedom serializes XML element attributes in reverse insertion order.
 * Setting attributes in reverse of the desired order yields canonical output.
 */
function setAttributesInOrder(el: any, attrs: Array<[string, string]>): void {
  for (let i = attrs.length - 1; i >= 0; i--) {
    el.setAttribute(attrs[i][0], attrs[i][1]);
  }
}

function parseXmlText(text: string): XmlDoc {
  return new DOMParser().parseFromString(text, "text/xml");
}

// ---------------------------------------------------------------------------
// Strict well-formedness sanity check for serialized XHTML/XML
// ---------------------------------------------------------------------------

function assertWellFormedXml(xml: string, label: string): void {
  const fail = (msg: string): never => {
    throw new Error(`Refusing to write malformed XML for ${label}: ${msg}`);
  };

  let i = 0;
  const n = xml.length;
  if (n > 0 && xml.charCodeAt(0) === 0xfeff) i = 1;

  const stack: string[] = [];
  let rootCount = 0;

  const isNameDelimiter = (ch: string) => /[\s\/>=]/.test(ch);
  const readName = (): string => {
    const start = i;
    while (i < n && !isNameDelimiter(xml[i])) i++;
    return xml.slice(start, i);
  };
  const skipWs = () => {
    while (i < n && /\s/.test(xml[i])) i++;
  };
  const validateEntities = (text: string) => {
    let j = 0;
    while ((j = text.indexOf("&", j)) !== -1) {
      const semi = text.indexOf(";", j + 1);
      if (semi === -1) fail(`unescaped '&'`);
      const entity = text.slice(j + 1, semi);
      if (!/^(?:#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z_][A-Za-z0-9._:-]*)$/.test(entity)) {
        fail(`invalid entity reference '&${entity};'`);
      }
      j = semi + 1;
    }
  };
  const validateText = (text: string) => {
    if (text.includes("]]>")) fail(`']]>' is not allowed in text`);
    validateEntities(text);
  };

  while (i < n) {
    if (xml[i] !== "<") {
      const lt = xml.indexOf("<", i);
      const end = lt === -1 ? n : lt;
      const text = xml.slice(i, end);
      validateText(text);
      if (stack.length === 0 && text.trim() !== "") {
        fail("text outside root element");
      }
      i = end;
      if (i >= n) break;
      continue;
    }

    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      if (end === -1) fail("unterminated comment");
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", i)) {
      if (stack.length === 0) fail("CDATA outside root element");
      const end = xml.indexOf("]]>", i + 9);
      if (end === -1) fail("unterminated CDATA section");
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", i)) {
      const end = xml.indexOf("?>", i + 2);
      if (end === -1) fail("unterminated processing instruction");
      i = end + 2;
      continue;
    }
    if (xml.slice(i, i + 9).toUpperCase() === "<!DOCTYPE") {
      if (stack.length !== 0 || rootCount > 0) fail("DOCTYPE in invalid position");
      let j = i + 9;
      let bracketDepth = 0;
      let quote: string | null = null;
      while (j < n) {
        const ch = xml[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth++;
        } else if (ch === "]") {
          if (bracketDepth > 0) bracketDepth--;
        } else if (ch === ">" && bracketDepth === 0) {
          break;
        }
        j++;
      }
      if (j >= n) fail("unterminated DOCTYPE");
      i = j + 1;
      continue;
    }
    if (xml.startsWith("</", i)) {
      i += 2;
      const name = readName();
      if (!name) fail("invalid closing tag");
      skipWs();
      if (xml[i] !== ">") fail(`expected '>' closing </${name}>`);
      i++;
      const top = stack.pop();
      if (top !== name) fail(`mismatched closing tag </${name}> for <${top ?? "none"}>`);
      continue;
    }
    if (xml.startsWith("<!", i)) {
      fail("unexpected declaration outside DOCTYPE");
    }

    // Opening tag
    if (stack.length === 0 && rootCount >= 1) fail("multiple root elements");
    i++; // skip '<'
    const name = readName();
    if (!name) fail("invalid element name");
    const seenAttrs = new Set<string>();
    let selfClosing = false;
    while (true) {
      skipWs();
      if (i >= n) fail(`unterminated start tag <${name}>`);
      if (xml[i] === ">") {
        i++;
        break;
      }
      if (xml[i] === "/" && xml[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        break;
      }
      const attrName = readName();
      if (!attrName) fail(`invalid attribute in <${name}>`);
      if (seenAttrs.has(attrName)) fail(`duplicate attribute '${attrName}'`);
      seenAttrs.add(attrName);
      skipWs();
      if (xml[i] !== "=") fail(`expected '=' after attribute '${attrName}'`);
      i++;
      skipWs();
      const quote = xml[i];
      if (quote !== '"' && quote !== "'") {
        fail(`expected quoted value for attribute '${attrName}'`);
      }
      i++;
      const start = i;
      while (i < n && xml[i] !== quote) {
        if (xml[i] === "<") fail(`unescaped '<' in attribute '${attrName}'`);
        i++;
      }
      if (i >= n) fail(`unterminated attribute '${attrName}'`);
      validateEntities(xml.slice(start, i));
      i++; // skip closing quote
    }
    if (stack.length === 0) rootCount++;
    if (!selfClosing) stack.push(name);
  }

  if (stack.length > 0) fail(`unclosed element <${stack[stack.length - 1]}>`);
  if (rootCount !== 1) fail(`expected exactly 1 root element, found ${rootCount}`);
}

function serializeXmlChecked(doc: XmlDoc, label: string): Uint8Array {
  const serialized = String(doc.toString());
  let reparsed: XmlDoc = null;
  try {
    reparsed = new DOMParser().parseFromString(serialized, "text/xml");
  } catch (err) {
    throw new Error(
      `Refusing to write malformed XML for ${label}: re-parse failed (${String(err)})`,
    );
  }
  if (!reparsed || !reparsed.documentElement) {
    throw new Error(`Refusing to write malformed XML for ${label}: missing documentElement`);
  }
  if (typeof reparsed.querySelector === "function" && reparsed.querySelector("parsererror")) {
    throw new Error(`Refusing to write malformed XML for ${label}: parsererror present`);
  }
  assertWellFormedXml(serialized, label);
  return encoder.encode(serialized);
}

// ---------------------------------------------------------------------------
// Chapter map lookup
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
    if (
      nk === normalized ||
      nk === escaped ||
      escapeNoveliaChapterId(nk) === escaped
    ) {
      return { found: true, value: value ?? null };
    }
  }
  return { found: false, value: null };
}

function resolveMapDecision(
  map: Map<string, string | null> | null | undefined,
  zipPath: string,
  opfDir: string,
): "translated" | "untranslated" | "unknown" {
  const hit = lookupChapterMap(map, zipPath, opfDir);
  if (!hit.found) return "unknown";
  return hit.value !== null ? "translated" : "untranslated";
}

// ---------------------------------------------------------------------------
// XHTML extraction from Novelia streams and existing Plan-A EPUBs
// ---------------------------------------------------------------------------

interface JpParagraph {
  innerXml: string;
  attrs: Array<[string, string]>;
  origId: string | null;
}

interface ExtractedEntry {
  jp: JpParagraph;
  gpt: string | null;
  sakura: string | null;
}

interface TemplateEntry {
  replaceElement: XmlEl;
  removeElements: XmlEl[];
}

interface SourceExtraction {
  doc: XmlDoc;
  entries: ExtractedEntry[];
  template: TemplateEntry[];
  translated: boolean;
  hasGpt: boolean;
  hasSakura: boolean;
}

function stripOpacityFromStyle(style: string): string {
  const kept: string[] = [];
  for (const part of style.split(";")) {
    const t = part.trim();
    if (!t) continue;
    if (/^opacity\s*:\s*0?\.4\s*$/i.test(t)) continue;
    kept.push(t);
  }
  return kept.join("; ");
}

function jpFromElement(el: any, stripOpacity: boolean): JpParagraph {
  const idAttr = el.getAttribute("id");
  const origId = typeof idAttr === "string" && idAttr.length > 0 ? idAttr : null;
  const attrs: Array<[string, string]> = [];
  for (const attr of Array.from(el.attributes ?? []) as any[]) {
    const name = String(attr.name ?? "");
    if (name.toLowerCase() === "id") continue;
    let value = String(attr.value ?? "");
    if (stripOpacity && name.toLowerCase() === "style") {
      value = stripOpacityFromStyle(value);
      if (!value) continue;
    }
    attrs.push([name, value]);
  }
  return {
    innerXml: String(el.innerHTML ?? ""),
    attrs,
    origId,
  };
}

function validateStructuralPairs(allPs: any[]): boolean {
  let i = 0;
  let pairCount = 0;
  while (i < allPs.length) {
    const el = allPs[i];
    if (isJvmBlank(String(el.textContent ?? ""))) {
      i += 1;
      continue;
    }
    const next = allPs[i + 1];
    const style = el.getAttribute("style");
    const nextAttrCount = next?.attributes ? next.attributes.length : -1;
    if (
      style === "opacity:0.4;" &&
      next &&
      el.nextElementSibling === next &&
      nextAttrCount === 0
    ) {
      pairCount += 1;
      i += 2;
    } else {
      return false;
    }
  }
  return pairCount >= 1;
}

function extractNoveliaChapter(
  doc: XmlDoc,
  lang: "gpt" | "sakura",
  mapDecision: "translated" | "untranslated" | "unknown",
): SourceExtraction {
  const allPs = Array.from(doc.querySelectorAll("p") ?? []) as any[];
  const structural = validateStructuralPairs(allPs);
  let translated: boolean;
  if (mapDecision === "untranslated") {
    translated = false;
  } else if (mapDecision === "translated") {
    const hasNonBlank = allPs.some((el) => !isJvmBlank(String(el.textContent ?? "")));
    translated = hasNonBlank ? structural : true;
  } else {
    translated = structural;
  }

  const entries: ExtractedEntry[] = [];
  const template: TemplateEntry[] = [];

  if (translated) {
    let i = 0;
    while (i < allPs.length) {
      const el = allPs[i];
      if (isJvmBlank(String(el.textContent ?? ""))) {
        i += 1;
        continue;
      }
      const zhEl = allPs[i + 1];
      if (!zhEl) {
        throw new EpubMergeAlignmentError(
          "Translated chapter is missing the interleaved translation paragraph",
        );
      }
      const zhText = String(zhEl.textContent ?? "");
      entries.push({
        jp: jpFromElement(el, true),
        gpt: lang === "gpt" ? zhText : null,
        sakura: lang === "sakura" ? zhText : null,
      });
      template.push({ replaceElement: el, removeElements: [zhEl] });
      i += 2;
    }
  } else {
    for (const el of allPs) {
      if (isJvmBlank(String(el.textContent ?? ""))) continue;
      entries.push({
        jp: jpFromElement(el, false),
        gpt: null,
        sakura: null,
      });
      template.push({ replaceElement: el, removeElements: [] });
    }
  }

  return {
    doc,
    entries,
    template,
    translated,
    hasGpt: translated && lang === "gpt",
    hasSakura: translated && lang === "sakura",
  };
}

function findLineInPair(pair: any, lang: string): any | null {
  for (const child of childrenOf(pair)) {
    if (hasClass(child, "nl-line") && child.getAttribute("data-lang") === lang) {
      return child;
    }
  }
  for (const child of collectDescendantElements(pair)) {
    if (hasClass(child, "nl-line") && child.getAttribute("data-lang") === lang) {
      return child;
    }
  }
  return null;
}

function extractPlanAChapter(doc: XmlDoc): SourceExtraction {
  const entries: ExtractedEntry[] = [];
  const template: TemplateEntry[] = [];
  let hasGpt = false;
  let hasSakura = false;

  const visit = (parent: any) => {
    for (const child of childrenOf(parent)) {
      const tag = localName(child);

      if (tag === "div" && hasClass(child, "nl-pair")) {
        const jpLine = findLineInPair(child, "jp");
        if (!jpLine) continue;
        const gptLine = findLineInPair(child, "gpt");
        const sakuraLine = findLineInPair(child, "sakura");

        const pairOrig = child.getAttribute("data-orig-id");
        const pairId = child.getAttribute("id");
        let origId: string | null =
          typeof pairOrig === "string" && pairOrig.length > 0 ? pairOrig : null;
        if (!origId && pairId && !/^nl-p-\d+$/.test(pairId)) origId = pairId;

        // Clone the JP line and restore hoisted descendant ids so that the
        // next emission can re-hoist them exactly as before.
        const clone = jpLine.cloneNode(true);
        const rootOrig = clone.getAttribute("data-orig-id");
        if (!origId && typeof rootOrig === "string" && rootOrig.length > 0) {
          origId = rootOrig;
        }
        const rootId = clone.getAttribute("id");
        if (!origId && typeof rootId === "string" && rootId.length > 0) {
          origId = rootId;
        }
        if (clone.getAttribute("data-orig-id") !== null) {
          clone.removeAttribute("data-orig-id");
        }
        if (clone.getAttribute("id") !== null) {
          clone.removeAttribute("id");
        }
        for (const desc of collectDescendantElements(clone)) {
          const descOrig = desc.getAttribute("data-orig-id");
          if (descOrig !== null) {
            if (descOrig !== "") desc.setAttribute("id", descOrig);
            desc.removeAttribute("data-orig-id");
          }
        }

        const extraClasses: string[] = [];
        const extraAttrs: Array<[string, string]> = [];
        for (const attr of Array.from(jpLine.attributes ?? []) as any[]) {
          const name = String(attr.name ?? "");
          const lower = name.toLowerCase();
          if (
            lower === "id" ||
            lower === "data-lang" ||
            lower === "xml:lang" ||
            lower === "lang" ||
            lower === "data-orig-id"
          ) {
            continue;
          }
          if (lower === "class") {
            for (const tok of String(attr.value ?? "").split(/\s+/)) {
              if (tok && tok !== "nl-line" && tok !== "nl-jp" && !extraClasses.includes(tok)) {
                extraClasses.push(tok);
              }
            }
            continue;
          }
          extraAttrs.push([name, String(attr.value ?? "")]);
        }
        if (extraClasses.length > 0) {
          extraAttrs.unshift(["class", extraClasses.join(" ")]);
        }

        const gptText = gptLine ? String(gptLine.textContent ?? "") : null;
        const sakuraText = sakuraLine ? String(sakuraLine.textContent ?? "") : null;
        if (gptText !== null) hasGpt = true;
        if (sakuraText !== null) hasSakura = true;

        entries.push({
          jp: {
            innerXml: String(clone.innerHTML ?? ""),
            attrs: extraAttrs,
            origId,
          },
          gpt: gptText,
          sakura: sakuraText,
        });
        template.push({ replaceElement: child, removeElements: [] });
        continue;
      }

      if (tag === "p") {
        if (!isJvmBlank(String(child.textContent ?? ""))) {
          entries.push({
            jp: jpFromElement(child, false),
            gpt: null,
            sakura: null,
          });
          template.push({ replaceElement: child, removeElements: [] });
        }
        continue;
      }

      visit(child);
    }
  };

  const body = findFirstElement(doc.documentElement, (el) => localName(el) === "body");
  if (body) visit(body);
  else if (doc.documentElement) visit(doc.documentElement);

  return {
    doc,
    entries,
    template,
    translated: hasGpt || hasSakura,
    hasGpt,
    hasSakura,
  };
}

// ---------------------------------------------------------------------------
// Canonical semantic block emission
// ---------------------------------------------------------------------------

function collectIdsExcluding(root: any, skipEls: Set<any>): Set<string> {
  const ids = new Set<string>();
  const visit = (el: any) => {
    if (skipEls.has(el)) return;
    const id = el.getAttribute?.("id");
    if (typeof id === "string" && id.length > 0) ids.add(id);
    for (const child of childrenOf(el)) visit(child);
  };
  if (root) visit(root);
  return ids;
}

function createLineElement(
  doc: XmlDoc,
  xhtmlNs: string,
  classes: string,
  lang: string,
  xmlLang: string,
  text: string,
): XmlEl {
  const p = doc.createElementNS(xhtmlNs, "p");
  setAttributesInOrder(p, [
    ["class", classes],
    ["data-lang", lang],
    ["xml:lang", xmlLang],
    ["lang", xmlLang],
  ]);
  p.appendChild(doc.createTextNode(text));
  return p;
}

function buildPairElement(
  doc: XmlDoc,
  k: number,
  jp: JpParagraph,
  gptLine: string | null,
  gptPresent: boolean,
  sakuraLine: string | null,
  sakuraPresent: boolean,
  usedIds: Set<string>,
): XmlEl {
  const root = doc.documentElement;
  const xhtmlNs = (root && root.namespaceURI) || XHTML_NS;

  const jpLine = doc.createElementNS(xhtmlNs, "p");
  const extraClasses: string[] = [];
  const otherAttrs: Array<[string, string]> = [];
  for (const [name, value] of jp.attrs) {
    const lower = name.toLowerCase();
    if (lower === "class") {
      for (const tok of value.split(/\s+/)) {
        if (
          tok &&
          tok !== "nl-line" &&
          tok !== "nl-jp" &&
          !extraClasses.includes(tok)
        ) {
          extraClasses.push(tok);
        }
      }
      continue;
    }
    if (
      lower === "id" ||
      lower === "data-lang" ||
      lower === "xml:lang" ||
      lower === "lang" ||
      lower === "data-orig-id"
    ) {
      continue;
    }
    otherAttrs.push([name, value]);
  }
  const jpClasses = ["nl-line", "nl-jp", ...extraClasses].join(" ");
  const jpAttrs: Array<[string, string]> = [
    ["class", jpClasses],
    ["data-lang", "jp"],
    ["xml:lang", "ja"],
    ["lang", "ja"],
    ...otherAttrs,
  ];
  setAttributesInOrder(jpLine, jpAttrs);
  jpLine.innerHTML = jp.innerXml;

  // Hoist descendant ids into leading .nl-anchor elements.
  const hoistedIds: string[] = [];
  for (const desc of collectDescendantElements(jpLine)) {
    if (desc.hasAttribute && desc.hasAttribute("id")) {
      const hoisted = String(desc.getAttribute("id") ?? "");
      desc.removeAttribute("id");
      desc.setAttribute("data-orig-id", hoisted);
      if (hoisted) hoistedIds.push(hoisted);
    }
  }

  const origId = jp.origId && jp.origId.length > 0 ? jp.origId : null;
  let finalId: string | null = origId;
  if (!finalId) {
    const candidate = `nl-p-${k}`;
    if (!usedIds.has(candidate) && !hoistedIds.includes(candidate)) {
      finalId = candidate;
    }
  }

  const pair = doc.createElementNS(xhtmlNs, "div");
  const langs = ["jp", gptPresent ? "gpt" : null, sakuraPresent ? "sakura" : null]
    .filter((v): v is string => v !== null)
    .join(" ");
  const pairAttrs: Array<[string, string]> = [["class", "nl-pair"]];
  if (finalId) pairAttrs.push(["id", finalId]);
  pairAttrs.push(["data-p", String(k)]);
  pairAttrs.push(["data-langs", langs]);
  if (origId) pairAttrs.push(["data-orig-id", origId]);
  setAttributesInOrder(pair, pairAttrs);

  for (const hoistedId of hoistedIds) {
    const anchor = doc.createElementNS(xhtmlNs, "div");
    setAttributesInOrder(anchor, [
      ["class", "nl-anchor"],
      ["id", hoistedId],
    ]);
    // Empty text node makes XML serialization emit an explicit closing tag,
    // matching the canonical `<div class="nl-anchor" ...></div>` block.
    anchor.appendChild(doc.createTextNode(""));
    pair.appendChild(anchor);
    usedIds.add(hoistedId);
  }

  pair.appendChild(jpLine);

  if (gptPresent) {
    pair.appendChild(
      createLineElement(
        doc,
        xhtmlNs,
        "nl-line nl-gpt",
        "gpt",
        "zh-CN",
        gptLine ?? "",
      ),
    );
  }
  if (sakuraPresent) {
    pair.appendChild(
      createLineElement(
        doc,
        xhtmlNs,
        "nl-line nl-sakura",
        "sakura",
        "zh-CN",
        sakuraLine ?? "",
      ),
    );
  }

  if (finalId) usedIds.add(finalId);
  if (origId) usedIds.add(origId);
  return pair;
}

// ---------------------------------------------------------------------------
// Horizontal normalization + stylesheet link injection
// ---------------------------------------------------------------------------

function stripWritingModeDeclarations(text: string): string {
  return text.replace(
    /(?:-webkit-|-epub-)?writing-mode\s*:\s*[^;{}]*;?/gi,
    "",
  );
}

function cleanStyleAttribute(value: string): string {
  const stripped = stripWritingModeDeclarations(value);
  const parts = stripped
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("; ") + ";" : "";
}

function ensureStylesheetLink(doc: XmlDoc, zipPath: string, cssZipPath: string): void {
  const root = doc.documentElement;
  if (!root) return;
  const htmlEl =
    localName(root) === "html"
      ? root
      : findFirstElement(root, (el) => localName(el) === "html");
  if (!htmlEl) return;
  const ns = htmlEl.namespaceURI || XHTML_NS;
  let head = directChildrenByLocalName(htmlEl, "head")[0] ?? null;
  if (!head) {
    head = doc.createElementNS(ns, "head");
    if (htmlEl.firstChild) htmlEl.insertBefore(head, htmlEl.firstChild);
    else htmlEl.appendChild(head);
  }
  const href = relativePath(dirname(zipPath), cssZipPath);
  for (const el of iterateElements(head)) {
    if (localName(el) !== "link") continue;
    const rel = String(el.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    const existingHref = String(el.getAttribute("href") ?? "");
    if (
      rel.includes("stylesheet") &&
      (existingHref === href || existingHref.endsWith("novelia-plan-a.css"))
    ) {
      return;
    }
  }
  const link = doc.createElementNS(ns, "link");
  setAttributesInOrder(link, [
    ["rel", "stylesheet"],
    ["type", "text/css"],
    ["href", href],
  ]);
  head.appendChild(link);
}

function normalizeXhtmlDocument(doc: XmlDoc, zipPath: string, cssZipPath: string): void {
  const root = doc.documentElement;
  if (!root) return;
  for (const el of Array.from(iterateElements(root))) {
    const tag = localName(el);
    if (tag === "style" && !hasAncestorLocalName(el, "svg")) {
      const css = String(el.textContent ?? "");
      const stripped = stripWritingModeDeclarations(css);
      if (stripped !== css) {
        for (const child of Array.from(el.childNodes ?? []) as any[]) {
          el.removeChild(child);
        }
        el.appendChild(doc.createTextNode(stripped));
      }
    } else if ((tag === "html" || tag === "body") && !hasAncestorLocalName(el, "svg")) {
      const style = el.getAttribute("style");
      if (style !== null) {
        const cleaned = cleanStyleAttribute(String(style));
        if (cleaned) el.setAttribute("style", cleaned);
        else el.removeAttribute("style");
      }
    }
  }
  ensureStylesheetLink(doc, zipPath, cssZipPath);
}

// ---------------------------------------------------------------------------
// OPF / TOC parsing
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

function findOpfPath(baseZip: ZipArchive): string | null {
  const containerBytes = getZipBytes(baseZip, "META-INF/container.xml");
  if (containerBytes) {
    try {
      const containerDoc = parseXmlText(decodeBytes(containerBytes));
      const rootfile = findFirstElement(
        containerDoc.documentElement,
        (el) => localName(el) === "rootfile",
      );
      const fullPath = String(rootfile?.getAttribute("full-path") ?? "");
      if (fullPath) {
        const entry = getZipEntry(baseZip, fullPath);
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
    const href = String(itemEl.getAttribute("href") ?? "");
    const mediaType = String(itemEl.getAttribute("media-type") ?? "").toLowerCase();
    const properties = String(itemEl.getAttribute("properties") ?? "");
    const zipPath = href ? resolveZipPath(opfDir, href) : "";
    const item: ManifestItem = { id, href, mediaType, properties, zipPath };
    manifestItems.push(item);
    if (id) manifestById.set(id, item);
  }

  const spineEl = findFirstElement(
    doc.documentElement,
    (el) => localName(el) === "spine",
  );
  const spineTocId = spineEl ? (spineEl.getAttribute("toc") ?? null) : null;
  const spinePaths: string[] = [];
  const seenSpinePaths = new Set<string>();
  if (spineEl) {
    for (const itemref of directChildrenByLocalName(spineEl, "itemref")) {
      const idref = String(itemref.getAttribute("idref") ?? "");
      const item = manifestById.get(idref);
      if (!item || !item.zipPath || !isXhtmlItem(item)) continue;
      const path = normalizeZipKey(item.zipPath);
      if (!seenSpinePaths.has(path)) {
        seenSpinePaths.add(path);
        spinePaths.push(path);
      }
    }
  }

  return {
    opfPath,
    opfDir,
    doc,
    manifestItems,
    manifestById,
    spinePaths,
    spineTocId,
  };
}

function parseNavPoints(parent: any, baseDir: string): WenkuVolumeTocEntry[] {
  const out: WenkuVolumeTocEntry[] = [];
  for (const navPoint of directChildrenByLocalName(parent, "navpoint")) {
    const navLabel = directChildrenByLocalName(navPoint, "navlabel")[0] ?? null;
    const textEl = navLabel
      ? (directChildrenByLocalName(navLabel, "text")[0] ??
        findFirstElement(navLabel, (el) => localName(el) === "text"))
      : null;
    const title = String(textEl?.textContent ?? "").trim();
    const content = directChildrenByLocalName(navPoint, "content")[0] ?? null;
    const src = String(content?.getAttribute("src") ?? "");
    const href = src ? resolveZipPath(baseDir, src) : "";
    const subitems = parseNavPoints(navPoint, baseDir);
    if (!title && !href && subitems.length === 0) continue;
    const entry: WenkuVolumeTocEntry = { href, title };
    if (subitems.length > 0) entry.subitems = subitems;
    out.push(entry);
  }
  return out;
}

function parseNavList(navEl: any, baseDir: string): WenkuVolumeTocEntry[] {
  const firstOl =
    directChildrenByLocalName(navEl, "ol")[0] ??
    findFirstElement(navEl, (el) => localName(el) === "ol");
  if (!firstOl) return [];

  const parseOl = (olEl: any): WenkuVolumeTocEntry[] => {
    const out: WenkuVolumeTocEntry[] = [];
    for (const li of directChildrenByLocalName(olEl, "li")) {
      const direct = childrenOf(li);
      const link =
        direct.find((c) => localName(c) === "a") ??
        direct.find((c) => localName(c) === "span") ??
        null;
      const title = String(link?.textContent ?? "").trim();
      const rawHref = String(link?.getAttribute?.("href") ?? "");
      const href = rawHref ? resolveZipPath(baseDir, rawHref) : "";
      const nestedOl = direct.find((c) => localName(c) === "ol") ?? null;
      const subitems = nestedOl ? parseOl(nestedOl) : [];
      if (!title && !href && subitems.length === 0) continue;
      const entry: WenkuVolumeTocEntry = { href, title };
      if (subitems.length > 0) entry.subitems = subitems;
      out.push(entry);
    }
    return out;
  };

  return parseOl(firstOl);
}

function extractToc(parsed: ParsedOpf, baseZip: ZipArchive): WenkuVolumeTocEntry[] {
  // 1. NCX (EPUB2 / Novelia)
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
  if (ncxPath) {
    const bytes = getZipBytes(baseZip, ncxPath);
    if (bytes) {
      try {
        const ncxDoc = parseXmlText(decodeBytes(bytes));
        const navMap = findFirstElement(
          ncxDoc.documentElement,
          (el) => localName(el) === "navmap",
        );
        if (navMap) {
          const entries = parseNavPoints(navMap, dirname(ncxPath));
          if (entries.length > 0) return entries;
        }
      } catch {
        // Try EPUB3 nav next.
      }
    }
  }

  // 2. EPUB3 navigation document
  let navPath: string | null = null;
  const navItem = parsed.manifestItems.find(
    (it) =>
      it.properties.split(/\s+/).includes("nav") ||
      /(?:^|\/)(?:nav|toc)\.xhtml?$/i.test(it.href),
  );
  if (navItem?.zipPath) navPath = normalizeZipKey(navItem.zipPath);
  if (!navPath) {
    const key = Object.keys(baseZip).find((k) =>
      /(?:^|\/)(?:nav|toc)\.x?html?$/i.test(k)
    );
    if (key) navPath = normalizeZipKey(key);
  }
  if (navPath) {
    const bytes = getZipBytes(baseZip, navPath);
    if (bytes) {
      try {
        const navDoc = parseXmlText(decodeBytes(bytes));
        const navs = findAllElements(
          navDoc.documentElement,
          (el) => localName(el) === "nav",
        );
        if (navs.length > 0) {
          const chosen = navs.find((nv) => {
            const typeVal = String(
              nv.getAttribute("epub:type") ?? nv.getAttribute("type") ?? "",
            ).toLowerCase();
            const role = String(nv.getAttribute("role") ?? "").toLowerCase();
            return typeVal.split(/\s+/).includes("toc") || role.includes("doc-toc");
          }) ?? navs[0];
          const entries = parseNavList(chosen, dirname(navPath));
          if (entries.length > 0) return entries;
        }
      } catch {
        // Fall through to spine fallback.
      }
    }
  }

  // 3. Fallback: spine titles / headings
  const fallback: WenkuVolumeTocEntry[] = [];
  for (const spinePath of parsed.spinePaths) {
    let title = "";
    const bytes = getZipBytes(baseZip, spinePath);
    if (bytes) {
      try {
        const xdoc = parseXmlText(decodeBytes(bytes));
        const titleEl = findFirstElement(
          xdoc.documentElement,
          (el) => localName(el) === "title",
        );
        title = String(titleEl?.textContent ?? "").trim();
        if (!title) {
          const heading = findFirstElement(xdoc.documentElement, (el) =>
            /^h[1-6]$/.test(localName(el))
          );
          title = String(heading?.textContent ?? "").trim();
        }
      } catch {
        // Ignore and use filename fallback.
      }
    }
    if (!title) title = spinePath.split("/").pop() ?? spinePath;
    fallback.push({ href: spinePath, title });
  }
  return fallback;
}

function ensureCssManifestItem(opfDoc: XmlDoc, cssHref: string): void {
  const manifestEl = findFirstElement(
    opfDoc.documentElement,
    (el) => localName(el) === "manifest",
  );
  if (!manifestEl) throw new Error("OPF manifest not found while registering Plan-A CSS");
  const items = directChildrenByLocalName(manifestEl, "item");
  for (const item of items) {
    const href = String(item.getAttribute("href") ?? "").split("#")[0];
    const id = String(item.getAttribute("id") ?? "");
    if (
      href === cssHref ||
      id === "novelia-plan-a-css" ||
      href.endsWith("novelia-plan-a.css")
    ) {
      return;
    }
  }
  const usedIds = new Set(items.map((it) => String(it.getAttribute("id") ?? "")));
  let id = "novelia-plan-a-css";
  let suffix = 2;
  while (usedIds.has(id)) id = `novelia-plan-a-css-${suffix++}`;
  const item = opfDoc.createElementNS(manifestEl.namespaceURI || OPF_NS, "item");
  setAttributesInOrder(item, [
    ["id", id],
    ["href", cssHref],
    ["media-type", "text/css"],
  ]);
  manifestEl.appendChild(item);
}

function findExistingManifestChapter(
  existingManifest: any,
  zipPath: string,
  opfDir: string,
): any | null {
  if (!existingManifest || typeof existingManifest !== "object") return null;
  const chapters = existingManifest.chapters;
  if (!chapters || typeof chapters !== "object") return null;
  const candidates: string[] = [
    escapeNoveliaChapterId(zipPath),
    zipPath,
    normalizeZipKey(zipPath),
    ...chapterMapCandidates(zipPath, opfDir),
  ];
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(chapters, key)) return chapters[key];
  }
  for (const value of Object.values(chapters) as any[]) {
    if (
      value &&
      typeof value.chapterId === "string" &&
      (value.chapterId === zipPath ||
        value.chapterId === escapeNoveliaChapterId(zipPath))
    ) {
      return value;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main merge entrypoint
// ---------------------------------------------------------------------------

export function mergeWenkuPlanAEpub(input: MergeWenkuEpubInput): MergeWenkuEpubResult {
  const existingBytes = input.existingPlanAEpubBytes ?? null;
  const gptBytesInput = input.gptEpubBytes ?? null;
  const sakuraBytesInput = input.sakuraEpubBytes ?? null;

  if (!existingBytes && !gptBytesInput && !sakuraBytesInput) {
    throw new Error(
      "mergeWenkuPlanAEpub requires at least one source EPUB (existingPlanAEpubBytes, sakuraEpubBytes, or gptEpubBytes)",
    );
  }

  const existingZip = existingBytes ? unzipSync(existingBytes) : null;
  const sakuraZip = sakuraBytesInput ? unzipSync(sakuraBytesInput) : null;
  const gptZip = gptBytesInput ? unzipSync(gptBytesInput) : null;

  // Base archive for non-XHTML resources: existing -> sakura -> gpt.
  const baseZip = existingZip ?? sakuraZip ?? gptZip!;

  let existingMergeManifest: any = null;
  if (existingZip) {
    const manifestBytes = getZipBytes(existingZip, PLAN_A_MANIFEST_PATH);
    if (manifestBytes) {
      try {
        const parsed = JSON.parse(decodeBytes(manifestBytes));
        if (parsed && typeof parsed === "object") existingMergeManifest = parsed;
      } catch {
        // Ignore a corrupt previous manifest and rely on prevMergeRev.
      }
    }
  }

  const existingRev =
    typeof existingMergeManifest?.mergeRev === "number" &&
    Number.isFinite(existingMergeManifest.mergeRev)
      ? existingMergeManifest.mergeRev
      : 0;
  const baseRev = input.prevMergeRev ?? existingRev;
  const mergeRev = baseRev + 1;

  const parsedOpf = parseOpf(baseZip);
  const cssZipPath = normalizeZipPath(
    (parsedOpf.opfDir ? parsedOpf.opfDir + "/" : "") + "Styles/novelia-plan-a.css",
  );
  const cssHref = relativePath(parsedOpf.opfDir, cssZipPath);
  const toc = extractToc(parsedOpf, baseZip);

  const outXhtml = new Map<string, Uint8Array>();
  const chapters: NoveliaEpubMergeManifest["chapters"] = {};
  let anyGpt = false;
  let anySakura = false;

  const seenSpine = new Set<string>();
  for (const rawSpinePath of parsedOpf.spinePaths) {
    const zipPath = normalizeZipKey(rawSpinePath);
    if (seenSpine.has(zipPath)) continue;
    seenSpine.add(zipPath);

    let existingExtraction: SourceExtraction | null = null;
    let gptExtraction: SourceExtraction | null = null;
    let sakuraExtraction: SourceExtraction | null = null;

    if (existingZip) {
      const bytes = getZipBytes(existingZip, zipPath);
      if (bytes) {
        const doc = parseXmlText(decodeBytes(bytes));
        existingExtraction = extractPlanAChapter(doc);
      }
    }
    if (gptZip) {
      const bytes = getZipBytes(gptZip, zipPath);
      if (bytes) {
        const doc = parseXmlText(decodeBytes(bytes));
        const decision = resolveMapDecision(
          input.gptTranslatedChapters ?? null,
          zipPath,
          parsedOpf.opfDir,
        );
        gptExtraction = extractNoveliaChapter(doc, "gpt", decision);
      }
    }
    if (sakuraZip) {
      const bytes = getZipBytes(sakuraZip, zipPath);
      if (bytes) {
        const doc = parseXmlText(decodeBytes(bytes));
        const decision = resolveMapDecision(
          input.sakuraTranslatedChapters ?? null,
          zipPath,
          parsedOpf.opfDir,
        );
        sakuraExtraction = extractNoveliaChapter(doc, "sakura", decision);
      }
    }

    // Template follows the base archive priority existing -> sakura -> gpt.
    const templateSource =
      existingExtraction ?? sakuraExtraction ?? gptExtraction;
    if (!templateSource) {
      throw new Error(`Spine XHTML not found in any source EPUB: ${zipPath}`);
    }

    const availableSources = [existingExtraction, gptExtraction, sakuraExtraction].filter(
      (s): s is SourceExtraction => s !== null,
    );

    // Cross-stream alignment check (especially GPT vs Sakura translated streams).
    if (
      gptExtraction &&
      sakuraExtraction &&
      gptExtraction.translated &&
      sakuraExtraction.translated &&
      gptExtraction.entries.length !== sakuraExtraction.entries.length
    ) {
      throw new EpubMergeAlignmentError(
        `GPT/Sakura paragraph count mismatch for ${zipPath}: gpt=${gptExtraction.entries.length}, sakura=${sakuraExtraction.entries.length}`,
      );
    }
    const referenceCount = availableSources[0]?.entries.length ?? 0;
    for (const source of availableSources) {
      if (source.entries.length !== referenceCount) {
        throw new EpubMergeAlignmentError(
          `Paragraph count mismatch for ${zipPath}: expected ${referenceCount}, got ${source.entries.length}`,
        );
      }
    }
    const paragraphCount = referenceCount;

    const gptLines: string[] | null =
      gptExtraction && gptExtraction.translated
        ? gptExtraction.entries.map((e) => e.gpt ?? "")
        : existingExtraction && existingExtraction.hasGpt
        ? existingExtraction.entries.map((e) => e.gpt ?? "")
        : null;
    const sakuraLines: string[] | null =
      sakuraExtraction && sakuraExtraction.translated
        ? sakuraExtraction.entries.map((e) => e.sakura ?? "")
        : existingExtraction && existingExtraction.hasSakura
        ? existingExtraction.entries.map((e) => e.sakura ?? "")
        : null;

    // Prefer untouched JP (bytesIn) from an untranslated stream when available.
    let jpSource: SourceExtraction | null = null;
    if (gptExtraction && !gptExtraction.translated) {
      jpSource = gptExtraction;
    } else if (sakuraExtraction && !sakuraExtraction.translated) {
      jpSource = sakuraExtraction;
    } else if (existingExtraction) {
      jpSource = existingExtraction;
    } else if (sakuraExtraction) {
      jpSource = sakuraExtraction;
    } else if (gptExtraction) {
      jpSource = gptExtraction;
    }
    if (!jpSource) {
      throw new EpubMergeAlignmentError(
        `No aligned JP paragraphs found for ${zipPath}`,
      );
    }
    const jpEntries = jpSource.entries.map((e) => e.jp);
    if (jpEntries.length !== paragraphCount) {
      throw new EpubMergeAlignmentError(
        `JP paragraph count mismatch for ${zipPath}: expected ${paragraphCount}, got ${jpEntries.length}`,
      );
    }

    const zipDir = parsedOpf.opfDir;
    const existingChapterInfo = findExistingManifestChapter(
      existingMergeManifest,
      zipPath,
      zipDir,
    );
    const gptHit = lookupChapterMap(
      input.gptTranslatedChapters ?? null,
      zipPath,
      zipDir,
    );
    const sakuraHit = lookupChapterMap(
      input.sakuraTranslatedChapters ?? null,
      zipPath,
      zipDir,
    );

    let gptGlossaryId: string | null = null;
    if (gptLines !== null) {
      if (gptHit.found && gptHit.value !== null) {
        gptGlossaryId = gptHit.value;
      } else if (
        existingChapterInfo?.hasGpt &&
        typeof existingChapterInfo.gptGlossaryId === "string"
      ) {
        gptGlossaryId = existingChapterInfo.gptGlossaryId;
      }
    }
    let sakuraGlossaryId: string | null = null;
    if (sakuraLines !== null) {
      if (sakuraHit.found && sakuraHit.value !== null) {
        sakuraGlossaryId = sakuraHit.value;
      } else if (
        existingChapterInfo?.hasSakura &&
        typeof existingChapterInfo.sakuraGlossaryId === "string"
      ) {
        sakuraGlossaryId = existingChapterInfo.sakuraGlossaryId;
      }
    }

    // Apply semantic pair replacement on the template document.
    const doc = templateSource.doc;
    const skipEls = new Set<any>();
    for (const te of templateSource.template) {
      skipEls.add(te.replaceElement);
      for (const rem of te.removeElements) skipEls.add(rem);
    }
    const usedIds = collectIdsExcluding(doc.documentElement, skipEls);

    for (let k = 0; k < paragraphCount; k++) {
      const jp = jpEntries[k];
      if (!jp) {
        throw new EpubMergeAlignmentError(
          `Missing JP paragraph ${k} for ${zipPath}`,
        );
      }
      const pair = buildPairElement(
        doc,
        k,
        jp,
        gptLines !== null ? gptLines[k] ?? "" : null,
        gptLines !== null,
        sakuraLines !== null ? sakuraLines[k] ?? "" : null,
        sakuraLines !== null,
        usedIds,
      );
      const te = templateSource.template[k];
      if (!te) {
        throw new EpubMergeAlignmentError(
          `Missing template paragraph ${k} for ${zipPath}`,
        );
      }
      te.replaceElement.replaceWith(pair);
      for (const rem of te.removeElements) {
        if (rem?.parentNode) rem.parentNode.removeChild(rem);
      }
    }

    normalizeXhtmlDocument(doc, zipPath, cssZipPath);
    outXhtml.set(zipPath, serializeXmlChecked(doc, zipPath));

    const chapterId = escapeNoveliaChapterId(zipPath);
    const hasGpt = gptLines !== null;
    const hasSakura = sakuraLines !== null;
    if (hasGpt) anyGpt = true;
    if (hasSakura) anySakura = true;
    chapters[chapterId] = {
      chapterId,
      pairCount: paragraphCount,
      hasGpt,
      gptGlossaryId,
      hasSakura,
      sakuraGlossaryId,
    };
  }

  // Horizontal normalization + stylesheet injection for ALL other XHTML docs
  // (frontmatter, cover, nav, manifest-only XHTML items, etc.).
  const allXhtmlPaths = new Set<string>();
  for (const p of parsedOpf.spinePaths) allXhtmlPaths.add(normalizeZipKey(p));
  for (const item of parsedOpf.manifestItems) {
    if (isXhtmlItem(item) && item.zipPath) {
      allXhtmlPaths.add(normalizeZipKey(item.zipPath));
    }
  }
  for (const key of Object.keys(baseZip)) {
    if (/\.(?:xhtml|html|htm)$/i.test(key)) {
      allXhtmlPaths.add(normalizeZipKey(key));
    }
  }
  for (const rawPath of allXhtmlPaths) {
    const zipPath = normalizeZipKey(rawPath);
    if (outXhtml.has(zipPath)) continue;
    const bytes =
      getZipBytes(existingZip, zipPath) ??
      getZipBytes(sakuraZip, zipPath) ??
      getZipBytes(gptZip, zipPath) ??
      getZipBytes(baseZip, zipPath);
    if (!bytes) continue;
    const doc = parseXmlText(decodeBytes(bytes));
    normalizeXhtmlDocument(doc, zipPath, cssZipPath);
    outXhtml.set(zipPath, serializeXmlChecked(doc, zipPath));
  }

  ensureCssManifestItem(parsedOpf.doc, cssHref);
  const opfBytes = serializeXmlChecked(parsedOpf.doc, parsedOpf.opfPath);

  const manifest: NoveliaEpubMergeManifest = {
    schemaVersion: 1,
    novelId: input.novelId,
    volumeId: input.volumeId,
    mergedAt: new Date().toISOString(),
    mergeRev,
    counts: {
      total: input.counts.total,
      gpt: input.counts.gpt,
      sakura: input.counts.sakura,
    },
    chapters,
  };

  const includedLangs: LangKey[] = ["jp"];
  if (anyGpt) includedLangs.push("gpt");
  if (anySakura) includedLangs.push("sakura");

  const cssBytes = encoder.encode(PLAN_A_CSS_TEXT);
  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2) + "\n");

  const overridden = new Set<string>();
  for (const path of outXhtml.keys()) overridden.add(normalizeZipKey(path));
  overridden.add(normalizeZipKey(parsedOpf.opfPath));
  overridden.add(normalizeZipKey(cssZipPath));
  overridden.add(normalizeZipKey(PLAN_A_MANIFEST_PATH));

  const zipInput: Record<string, any> = {};
  // EPUB spec: `mimetype` MUST be the first entry and stored uncompressed.
  zipInput["mimetype"] = [encoder.encode("application/epub+zip"), { level: 0 }];
  for (const key of Object.keys(baseZip)) {
    const normalized = normalizeZipKey(key);
    if (normalized === "mimetype") continue;
    if (overridden.has(normalized)) continue;
    zipInput[key] = baseZip[key];
  }
  for (const [path, bytes] of outXhtml.entries()) zipInput[path] = bytes;
  zipInput[normalizeZipKey(parsedOpf.opfPath)] = opfBytes;
  zipInput[cssZipPath] = cssBytes;
  zipInput[PLAN_A_MANIFEST_PATH] = manifestBytes;

  const epubBytes = zipSync(zipInput, { level: 6 }) as Uint8Array;
  // Note: fflate applies per-file options from the tuple for mimetype (level 0).
  return { epubBytes, manifest, includedLangs, toc };
}
