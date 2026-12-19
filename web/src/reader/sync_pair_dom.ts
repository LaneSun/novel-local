// Pure-block DOM hydration for `.nl-pair` translation blocks and chapter HTML
// emission. INVARIANT: pure block layout — every layout rule here/DOM
// structure is plain `display: block` compatible with foliate-js pagination.

import type { ChapterJsonlRecord } from "../../../shared/jsonl.ts";
import type { LangKey } from "../../../shared/models.ts";
import type { TranslationDisplayPrefs } from "../../../shared/prefs.ts";

export interface PairSyncStats {
  totalPairs: number;
  fallbackCount: number;
  fallbackLangs: LangKey[];
  forcedFallbackCount: number;
}

const MAPPED_LANGS: readonly LangKey[] = ["sakura", "gpt", "jp"] as const;

function isLangKey(value: string | null): value is LangKey {
  return value === "sakura" || value === "gpt" || value === "jp";
}

function hasClass(el: Element, name: string): boolean {
  const cls = el.getAttribute("class");
  if (!cls) return false;
  return cls.split(/\s+/u).includes(name);
}

function directChildren(pair: Element): Element[] {
  return Array.from(pair.children ?? []);
}

function directLineChildren(pair: Element): Element[] {
  return directChildren(pair).filter((child) => hasClass(child, "nl-line"));
}

function badgeForLang(lang: string | null): string | null {
  switch (lang) {
    case "sakura":
      return "Sakura";
    case "gpt":
      return "GPT";
    case "jp":
      return "原文";
    default:
      return null;
  }
}

function firstVisibleChildOfPair(pair: Element): Element | null {
  for (const child of directChildren(pair)) {
    if (hasClass(child, "nl-anchor")) continue;
    if (child.getAttribute("data-slot") === "hidden") continue;
    if (hasClass(child, "nl-line")) return child;
  }
  return null;
}

/**
 * Hydrate every `.nl-pair` in `doc` according to `prefs`.
 * - Leading `.nl-anchor` children are never moved below `.nl-line`.
 * - DOM order follows `prefs.layerOrder` / visibility rules.
 * - Pure block slots only (`primary` / `secondary` / `tertiary` / `hidden`).
 */
export function syncPairDOM(
  doc: Document,
  prefs: TranslationDisplayPrefs,
): PairSyncStats {
  const root = doc.documentElement;
  if (root) {
    root.setAttribute("data-nl-hydrated", "1");
    root.setAttribute("data-nl-furigana", prefs.showFurigana ? "show" : "hide");
  }

  const stats: PairSyncStats = {
    totalPairs: 0,
    fallbackCount: 0,
    fallbackLangs: [],
    forcedFallbackCount: 0,
  };

  const pairs = Array.from(doc.querySelectorAll(".nl-pair"));
  for (const pair of pairs) {
    stats.totalPairs++;

    const lines = directLineChildren(pair);
    const lineByLang = new Map<LangKey, Element>();
    const plainLines: Element[] = [];
    const otherLines: Element[] = [];

    for (const line of lines) {
      const lang = line.getAttribute("data-lang");
      if (isLangKey(lang)) {
        if (!lineByLang.has(lang)) lineByLang.set(lang, line);
        else otherLines.push(line);
      } else if (lang === "plain") {
        plainLines.push(line);
      } else {
        otherLines.push(line);
      }
    }

    // Clear stale per-sync attributes before computing the new state.
    for (const line of lines) {
      line.removeAttribute("data-fallback");
    }

    const visible: Element[] = [];
    const order = prefs.layerOrder;
    const enabled = prefs.enabled;

    if (lineByLang.size === 0 && plainLines.length > 0) {
      // Single-language Local TXT (`.nl-plain`) must never be hidden by
      // translation language toggles.
      visible.push(plainLines[0]);
    } else {
      let topRankedEnabledZh: LangKey | null = null;
      if (prefs.primaryZhOnly) {
        for (const lang of order) {
          if ((lang === "sakura" || lang === "gpt") && enabled[lang]) {
            topRankedEnabledZh = lang;
            break;
          }
        }
      }

      let acceptedZh = false;
      for (const lang of order) {
        if (!enabled[lang]) continue;
        const line = lineByLang.get(lang);
        if (!line) continue;

        if (lang === "sakura" || lang === "gpt") {
          if (prefs.primaryZhOnly) {
            if (acceptedZh) continue;
            acceptedZh = true;
            if (topRankedEnabledZh !== null && lang !== topRankedEnabledZh) {
              line.setAttribute("data-fallback", lang);
              stats.fallbackCount++;
              if (!stats.fallbackLangs.includes(lang)) {
                stats.fallbackLangs.push(lang);
              }
            }
          }
          visible.push(line);
        } else {
          visible.push(line);
        }
      }

      if (visible.length === 0) {
        // Anti-blank safety net: promote the first existing line following
        // layerOrder, regardless of enabled flags.
        let promoted: Element | null = null;
        for (const lang of order) {
          const line = lineByLang.get(lang);
          if (line) {
            promoted = line;
            break;
          }
        }
        if (!promoted && lines.length > 0) promoted = lines[0];
        if (promoted) {
          promoted.setAttribute("data-fallback", "forced");
          stats.forcedFallbackCount++;
          visible.push(promoted);
        }
      }
    }

    const visibleSet = new Set<Element>(visible);

    // Remove badges/slots first, then assign fresh values.
    for (const line of lines) {
      line.removeAttribute("data-badge");
      line.removeAttribute("data-slot");
    }

    const slotNames = ["primary", "secondary", "tertiary"] as const;
    for (let i = 0; i < visible.length; i++) {
      const line = visible[i];
      line.setAttribute("data-slot", slotNames[i] ?? "hidden");
      if (prefs.showSourceBadge) {
        const badge = badgeForLang(line.getAttribute("data-lang"));
        if (badge) line.setAttribute("data-badge", badge);
      }
    }
    for (const line of lines) {
      if (!visibleSet.has(line)) {
        line.setAttribute("data-slot", "hidden");
        line.removeAttribute("data-badge");
      }
    }

    // Desired DOM order: visible (in layer order), then hidden lines ordered by
    // layerOrder for determinism, then any unknown `.nl-line` leftovers.
    const orderedHidden: Element[] = [];
    const consumed = new Set<Element>(visible);
    for (const lang of order) {
      const line = lineByLang.get(lang);
      if (line && !consumed.has(line)) {
        orderedHidden.push(line);
        consumed.add(line);
      }
    }
    for (const line of [...otherLines, ...plainLines, ...lines]) {
      if (!consumed.has(line)) {
        orderedHidden.push(line);
        consumed.add(line);
      }
    }
    const desired = [...visible, ...orderedHidden];

    // Check current relative order of direct `.nl-line` children.
    const currentLines = lines; // already direct `.nl-line` children in DOM order
    let orderMatches = currentLines.length === desired.length;
    if (orderMatches) {
      for (let i = 0; i < desired.length; i++) {
        if (currentLines[i] !== desired[i]) {
          orderMatches = false;
          break;
        }
      }
    }

    if (!orderMatches && desired.length > 0) {
      // Only move `.nl-line` elements; `.nl-anchor` and all other children stay
      // untouched at the top of the pair.
      for (const line of desired) {
        pair.appendChild(line);
      }
    }
  }

  return stats;
}

export function escapeHtml(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripLeadingIndent(text: string): string {
  return String(text ?? "").replace(/^[\u3000\s\u00a0]+/u, "");
}

function isSceneBreak(text: string): boolean {
  const compact = text.replace(/[\s\u3000]+/gu, "");
  if (!compact) return false;
  return /^(?:\*{3,}|-{3,}|[◇◆]{2,}|＊{3,}|─{2,}|\.{3,}|…{2,})$/u.test(
    compact,
  );
}

function htmlLangFor(lang: ChapterJsonlRecord["lang"]): string {
  switch (lang) {
    case "ja":
      return "ja";
    case "en":
      return "en";
    case "zh":
      return "zh-CN";
    case "other":
      return "und";
    default:
      return "zh-CN";
  }
}

function lineLangFor(lang: ChapterJsonlRecord["lang"]): string {
  switch (lang) {
    case "ja":
      return "ja";
    case "en":
      return "en";
    case "zh":
      return "zh-CN";
    default:
      return "und";
  }
}

function renderLine(
  baseClass: string,
  lang: string,
  langTag: string,
  rawText: string,
): string {
  const text = stripLeadingIndent(rawText);
  const scene = isSceneBreak(text);
  const cls = scene ? `nl-line ${baseClass} nl-scene-break` : `nl-line ${baseClass}`;
  return `<p class="${cls}" data-lang="${lang}" lang="${langTag}">${
    escapeHtml(text)
  }</p>`;
}

function cleanTitle(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Emit a self-contained UTF-8 HTML5 chapter document from a JSONL record.
 */
export function buildChapterHtml(
  record: ChapterJsonlRecord,
  bookTitle: string,
): string {
  const zhTitle = cleanTitle(record.titleZh);
  const jpTitle = cleanTitle(record.titleJp);
  const fallbackTitle = cleanTitle(bookTitle) || record.chapterId || "";
  const mainTitle = zhTitle || jpTitle || fallbackTitle;
  const mainTitleIsJp = !zhTitle && !!jpTitle;
  const subtitleJp = zhTitle && jpTitle && jpTitle !== zhTitle ? jpTitle : "";
  const docTitle = [zhTitle || jpTitle, cleanTitle(bookTitle)]
    .filter((part, idx, arr) => part && arr.indexOf(part) === idx)
    .join(" · ") || fallbackTitle;

  const paragraphs = Array.isArray(record.paragraphs) ? record.paragraphs : [];
  const gpt = Array.isArray(record.gptParagraphs) ? record.gptParagraphs : null;
  const sakura = Array.isArray(record.sakuraParagraphs)
    ? record.sakuraParagraphs
    : null;
  const singlePlain = record.gptParagraphs == null &&
    record.sakuraParagraphs == null && record.lang !== "ja";
  const plainLang = lineLangFor(record.lang);
  const docLang = htmlLangFor(record.lang);

  const pairHtml: string[] = [];
  for (let k = 0; k < paragraphs.length; k++) {
    const jpText = paragraphs[k] ?? "";
    if (singlePlain) {
      const text = stripLeadingIndent(jpText);
      const scene = isSceneBreak(text);
      const cls = scene
        ? "nl-line nl-plain nl-scene-break"
        : "nl-line nl-plain";
      pairHtml.push(
        `<div class="nl-pair" id="nl-p-${k}" data-p="${k}" data-langs="plain">` +
          `<p class="${cls}" data-lang="plain" lang="${plainLang}">${
            escapeHtml(text)
          }</p></div>`,
      );
      continue;
    }

    const gptPresent = gpt !== null && k < gpt.length && gpt[k] != null;
    const sakuraPresent = sakura !== null && k < sakura.length &&
      sakura[k] != null;
    const langs = ["jp"];
    if (gptPresent) langs.push("gpt");
    if (sakuraPresent) langs.push("sakura");

    let inner = renderLine("nl-jp", "jp", "ja", jpText);
    if (gptPresent) {
      inner += renderLine("nl-gpt", "gpt", "zh-CN", String(gpt![k] ?? ""));
    }
    if (sakuraPresent) {
      inner += renderLine(
        "nl-sakura",
        "sakura",
        "zh-CN",
        String(sakura![k] ?? ""),
      );
    }
    pairHtml.push(
      `<div class="nl-pair" id="nl-p-${k}" data-p="${k}" data-langs="${
        langs.join(" ")
      }">${inner}</div>`,
    );
  }

  const header = `<header class="nl-ch-head"><h1${
    mainTitleIsJp ? ' lang="ja"' : ""
  }>${escapeHtml(mainTitle)}</h1>${
    subtitleJp
      ? `<p class="nl-ch-title-jp" lang="ja">${escapeHtml(subtitleJp)}</p>`
      : ""
  }</header>`;

  return `<!DOCTYPE html>
<html lang="${docLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(docTitle)}</title>
</head>
<body>
${header}
<main class="nl-ch-body">
${pairHtml.join("\n")}
</main>
</body>
</html>`;
}

/** Internal helper reused by the controller for anchor restoration. */
export function findFirstVisibleChild(pair: Element): Element | null {
  return firstVisibleChildOfPair(pair);
}

/** Exposed language set for defensive mapping in callers/tests. */
export const MAPPED_PAIR_LANGS: readonly LangKey[] = MAPPED_LANGS;
