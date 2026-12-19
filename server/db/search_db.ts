// Lazy per-book in-book search cache (`<cacheDir>/search.db`).
// Each book is indexed on demand into paragraph-aligned columns separated by
// RECORD_SEPARATOR (\u001E), allowing exact pairIndex recovery on search.

import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { RECORD_SEPARATOR } from "@shared/models.ts";
import type { LangKey } from "@shared/models.ts";
import type {
  InBookSearchResponse,
  SearchHitItem,
  SearchSectionGroup,
} from "@shared/api.ts";
import { SEARCH_SCHEMA_SQL, SEARCH_SCHEMA_VERSION } from "./schema.ts";

export interface SearchUnitInput {
  volumeKey: string;
  sectionIndex: number;
  chapterId: string | null;
  title: string;
  hasPairs?: boolean;
  jpParagraphs: string[];
  gptParagraphs: string[];
  sakuraParagraphs: string[];
  plainParagraphs: string[];
}

export interface SearchBookOptions {
  bookKey: string;
  volumeKey?: string | null;
  query: string;
  lang?: "all" | LangKey | "plain";
  limit?: number;
}

type SqlValue = string | number | null;

const PRE_CONTEXT_CHARS = 30;
const POST_CONTEXT_CHARS = 40;

function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

/** ASCII-only lowercase keeps string indices aligned with the original text. */
function asciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += String.fromCharCode(code + 32);
    } else {
      out += value[i];
    }
  }
  return out;
}

function sanitizeParagraph(text: string): string {
  return (text ?? "").replaceAll(RECORD_SEPARATOR, " ");
}

function joinParagraphColumn(paragraphs: string[] | null | undefined): string | null {
  if (!Array.isArray(paragraphs) || paragraphs.length === 0) return null;
  let hasNonEmpty = false;
  for (const paragraph of paragraphs) {
    if (sanitizeParagraph(paragraph).trim().length > 0) {
      hasNonEmpty = true;
      break;
    }
  }
  if (!hasNonEmpty) return null;
  return paragraphs.map((p) => sanitizeParagraph(p)).join(RECORD_SEPARATOR);
}

export class SearchDb {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly indexing = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();

  constructor(cacheDir: string) {
    Deno.mkdirSync(cacheDir, { recursive: true });
    this.dbPath = join(cacheDir, "search.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
    `);
    try {
      this.db.prepare("SELECT 1 FROM search_meta LIMIT 1").get();
    } catch {
      this.db.exec(SEARCH_SCHEMA_SQL);
    }
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve original error.
      }
      throw err;
    }
  }

  resetSchema(storeId: string): void {
    this.indexing.clear();
    this.generations.clear();
    this.db.exec("DROP TABLE IF EXISTS book_search_units");
    this.db.exec("DROP TABLE IF EXISTS book_search_state");
    this.db.exec("DROP TABLE IF EXISTS search_meta");
    this.db.exec(SEARCH_SCHEMA_SQL);
    this.db
      .prepare("INSERT OR REPLACE INTO search_meta(key, value) VALUES(?, ?)")
      .run("schema_version", String(SEARCH_SCHEMA_VERSION));
    this.db
      .prepare("INSERT OR REPLACE INTO search_meta(key, value) VALUES(?, ?)")
      .run("store_id", storeId);
  }

  private getMeta(key: string): string | null {
    try {
      const row = this.db
        .prepare("SELECT value FROM search_meta WHERE key = ?")
        .get(key) as { value?: unknown } | undefined;
      return row && typeof row.value === "string" ? row.value : null;
    } catch {
      return null;
    }
  }

  isCompatible(storeId: string): boolean {
    try {
      return (
        this.getMeta("schema_version") === String(SEARCH_SCHEMA_VERSION) &&
        this.getMeta("store_id") === storeId
      );
    } catch {
      return false;
    }
  }

  isBookIndexed(bookKey: string, expectedRevision: string): boolean {
    try {
      const row = this.db
        .prepare(
          "SELECT indexed_revision FROM book_search_state WHERE book_key = ?",
        )
        .get(bookKey) as { indexed_revision?: unknown } | undefined;
      return !!row && row.indexed_revision === expectedRevision;
    } catch {
      return false;
    }
  }

  async ensureBookIndexed(
    bookKey: string,
    contentRevision: string,
    loadUnits: () => Promise<SearchUnitInput[]>,
  ): Promise<void> {
    while (true) {
      if (this.isBookIndexed(bookKey, contentRevision)) return;

      const existing = this.indexing.get(bookKey);
      if (existing) {
        await existing;
        if (this.isBookIndexed(bookKey, contentRevision)) return;
        continue;
      }

      const generation = this.generations.get(bookKey) ?? 0;
      let promise!: Promise<void>;
      promise = (async () => {
        try {
          const units = await loadUnits();
          if ((this.generations.get(bookKey) ?? 0) !== generation) {
            return;
          }
          this.writeBookIndex(bookKey, contentRevision, units);
        } finally {
          if (this.indexing.get(bookKey) === promise) {
            this.indexing.delete(bookKey);
          }
        }
      })();
      this.indexing.set(bookKey, promise);
      await promise;
      return;
    }
  }

  private writeBookIndex(
    bookKey: string,
    contentRevision: string,
    units: SearchUnitInput[],
  ): void {
    const indexedAt = new Date().toISOString();
    this.tx(() => {
      this.db
        .prepare("DELETE FROM book_search_units WHERE book_key = ?")
        .run(bookKey);
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO book_search_units(
           book_key, volume_key, section_index, chapter_id, title, has_pairs,
           text_jp, text_gpt, text_sakura, text_plain
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const unit of units) {
        insert.run(
          bookKey,
          unit.volumeKey ?? "",
          Math.trunc(unit.sectionIndex),
          unit.chapterId ?? null,
          unit.title ?? "",
          unit.hasPairs === false ? 0 : 1,
          joinParagraphColumn(unit.jpParagraphs),
          joinParagraphColumn(unit.gptParagraphs),
          joinParagraphColumn(unit.sakuraParagraphs),
          joinParagraphColumn(unit.plainParagraphs),
        );
      }
      this.db
        .prepare(
          `INSERT INTO book_search_state(book_key, indexed_revision, unit_count, indexed_at)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(book_key) DO UPDATE SET
             indexed_revision = excluded.indexed_revision,
             unit_count = excluded.unit_count,
             indexed_at = excluded.indexed_at`,
        )
        .run(bookKey, contentRevision, units.length, indexedAt);
    });
  }

  invalidateBook(bookKey: string): void {
    this.generations.set(bookKey, (this.generations.get(bookKey) ?? 0) + 1);
    try {
      this.tx(() => {
        this.db
          .prepare("DELETE FROM book_search_units WHERE book_key = ?")
          .run(bookKey);
        this.db
          .prepare("DELETE FROM book_search_state WHERE book_key = ?")
          .run(bookKey);
      });
    } catch {
      // Invalidating an uninitialized search DB is a no-op.
    }
  }

  private isStateIndexed(bookKey: string): boolean {
    try {
      const row = this.db
        .prepare("SELECT 1 AS ok FROM book_search_state WHERE book_key = ?")
        .get(bookKey) as { ok?: unknown } | undefined;
      return !!row;
    } catch {
      return false;
    }
  }

  searchBook(opts: SearchBookOptions): InBookSearchResponse {
    const lang = opts.lang ?? "all";
    const needle = (opts.query ?? "").trim();
    const indexed = this.isStateIndexed(opts.bookKey);

    if (!indexed || needle.length === 0) {
      return {
        query: opts.query,
        lang,
        indexed,
        totalHits: 0,
        truncated: false,
        groups: [],
      };
    }

    const columns: string[] = lang === "all"
      ? ["text_sakura", "text_gpt", "text_jp", "text_plain"]
      : lang === "plain"
      ? ["text_plain"]
      : [`text_${lang}`];

    const where: string[] = ["book_key = ?"];
    const params: SqlValue[] = [opts.bookKey];
    if (opts.volumeKey !== undefined && opts.volumeKey !== null) {
      where.push("volume_key = ?");
      params.push(opts.volumeKey);
    }
    const pattern = `%${escapeLike(needle)}%`;
    const colClauses = columns.map(
      (col) => `(${col} IS NOT NULL AND ${col} LIKE ? ESCAPE '\\')`,
    );
    where.push(`(${colClauses.join(" OR ")})`);
    for (let i = 0; i < columns.length; i++) params.push(pattern);

    let rows: Array<Record<string, unknown>>;
    try {
      rows = this.db
        .prepare(
          `SELECT volume_key, section_index, chapter_id, title, has_pairs,
                  text_jp, text_gpt, text_sakura, text_plain
           FROM book_search_units
           WHERE ${where.join(" AND ")}
           ORDER BY volume_key ASC, section_index ASC`,
        )
        .all(...params) as Array<Record<string, unknown>>;
    } catch {
      rows = [];
    }

    const limit = opts.limit === undefined
      ? 150
      : Math.max(0, Math.trunc(opts.limit));
    const lowerNeedle = asciiLower(needle);
    const groups: SearchSectionGroup[] = [];
    const groupMap = new Map<string, SearchSectionGroup>();
    let totalHits = 0;
    let truncated = false;

    outer:
    for (const row of rows) {
      const volumeKeyRaw = String(row.volume_key ?? "");
      const volumeKey = volumeKeyRaw.length > 0 ? volumeKeyRaw : null;
      const sectionIndex = Number(row.section_index ?? 0);
      const chapterId = typeof row.chapter_id === "string" && row.chapter_id.length > 0
        ? row.chapter_id
        : null;
      const sectionTitle = typeof row.title === "string" ? row.title : "";
      const hasPairs = Number(row.has_pairs ?? 1) !== 0;

      for (const col of columns) {
        const raw = row[col];
        if (typeof raw !== "string" || raw.length === 0) continue;
        const paragraphs = raw.split(RECORD_SEPARATOR);
        let sectionOccurrence = 0;
        for (let pairIndex = 0; pairIndex < paragraphs.length; pairIndex++) {
          const paragraph = paragraphs[pairIndex];
          if (paragraph.length === 0) continue;
          const lowerParagraph = asciiLower(paragraph);
          let from = 0;
          let pairOccurrence = 0;
          while (from <= lowerParagraph.length) {
            const hitIndex = lowerParagraph.indexOf(lowerNeedle, from);
            if (hitIndex === -1) break;
            if (totalHits >= limit) {
              truncated = true;
              break outer;
            }
            const occurrenceInScope = hasPairs
              ? pairOccurrence++
              : sectionOccurrence++;
            const hit: SearchHitItem = {
              pairIndex: hasPairs ? pairIndex : null,
              lang: lang === "all" ? (col.slice(5) as LangKey | "plain") : lang,
              occurrenceInScope,
              pre: paragraph.slice(
                Math.max(0, hitIndex - PRE_CONTEXT_CHARS),
                hitIndex,
              ),
              match: paragraph.slice(hitIndex, hitIndex + needle.length),
              post: paragraph.slice(
                hitIndex + needle.length,
                hitIndex + needle.length + POST_CONTEXT_CHARS,
              ),
            };
            totalHits++;

            const groupKey = `${volumeKeyRaw}\u0000${sectionIndex}`;
            let group = groupMap.get(groupKey);
            if (!group) {
              group = {
                volumeKey,
                sectionIndex,
                chapterId,
                sectionTitle,
                hits: [],
              };
              groupMap.set(groupKey, group);
              groups.push(group);
            }
            group.hits.push(hit);
            from = hitIndex + Math.max(1, needle.length);
          }
        }
      }
    }

    return {
      query: opts.query,
      lang,
      indexed,
      totalHits,
      truncated,
      groups,
    };
  }
}
