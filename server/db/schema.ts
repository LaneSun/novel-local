// SQLite schema definitions for the rebuildable library metadata cache
// (`library.db`) and the lazy per-book in-book search cache (`search.db`).

export const LIBRARY_SCHEMA_VERSION = 1;
export const SEARCH_SCHEMA_VERSION = 1;

export const LIBRARY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cache_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracked_files (
  rel_path TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  book_key TEXT,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tracked_book ON tracked_files(book_key);

CREATE TABLE IF NOT EXISTS books (
  book_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  provider_id TEXT,
  remote_id TEXT,
  local_format TEXT,
  title TEXT NOT NULL,
  title_jp TEXT,
  title_zh TEXT,
  title_sort TEXT NOT NULL,
  authors_json TEXT NOT NULL,
  authors_text TEXT NOT NULL,
  status_type TEXT,
  level TEXT,
  introduction TEXT,
  keywords_text TEXT,
  cover_rel_path TEXT,
  has_cover INTEGER NOT NULL DEFAULT 0,
  cover_etag TEXT,
  remote_total_count INTEGER NOT NULL DEFAULT 0,
  remote_gpt_count INTEGER NOT NULL DEFAULT 0,
  remote_sakura_count INTEGER NOT NULL DEFAULT 0,
  local_unit_count INTEGER NOT NULL DEFAULT 0,
  local_gpt_count INTEGER NOT NULL DEFAULT 0,
  local_sakura_count INTEGER NOT NULL DEFAULT 0,
  gpt_ratio REAL NOT NULL DEFAULT 0,
  sakura_ratio REAL NOT NULL DEFAULT 0,
  downloaded_ratio REAL NOT NULL DEFAULT 0,
  auto_sync_enabled INTEGER NOT NULL DEFAULT 1,
  progress_fraction REAL NOT NULL DEFAULT 0,
  progress_label TEXT,
  remote_updated_at TEXT,
  synced_at TEXT,
  added_at TEXT NOT NULL,
  last_read_at TEXT,
  content_revision TEXT NOT NULL,
  original_sha256 TEXT
);
CREATE INDEX IF NOT EXISTS idx_books_kind_last_read ON books(kind, last_read_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_last_read ON books(last_read_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_remote_updated ON books(remote_updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_added ON books(added_at DESC);
CREATE INDEX IF NOT EXISTS idx_books_provider_remote ON books(provider_id, remote_id);
CREATE INDEX IF NOT EXISTS idx_books_original_sha256 ON books(original_sha256);

CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(
  book_key UNINDEXED,
  title,
  title_jp,
  authors_text,
  keywords_text,
  introduction,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS folders (
  folder_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_folders (
  folder_id TEXT NOT NULL REFERENCES folders(folder_id) ON DELETE CASCADE,
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  PRIMARY KEY (folder_id, book_key)
);
CREATE INDEX IF NOT EXISTS idx_book_folders_book ON book_folders(book_key);

CREATE TABLE IF NOT EXISTS book_tags (
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  tag_kind TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (book_key, tag_kind, tag)
);
CREATE INDEX IF NOT EXISTS idx_book_tags_tag ON book_tags(tag_kind, tag);

CREATE TABLE IF NOT EXISTS web_toc_items (
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  toc_index INTEGER NOT NULL,
  chapter_id TEXT,
  is_heading INTEGER NOT NULL DEFAULT 0,
  title_jp TEXT,
  title_zh TEXT,
  create_at INTEGER,
  PRIMARY KEY (book_key, toc_index)
);
CREATE INDEX IF NOT EXISTS idx_web_toc_chapter ON web_toc_items(book_key, chapter_id);

CREATE TABLE IF NOT EXISTS web_chapter_blobs (
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  pack_file TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  primary_utf8_bytes INTEGER NOT NULL DEFAULT 256,
  paragraph_count INTEGER NOT NULL DEFAULT 0,
  has_jp INTEGER NOT NULL DEFAULT 0,
  has_gpt INTEGER NOT NULL DEFAULT 0,
  has_sakura INTEGER NOT NULL DEFAULT 0,
  gpt_glossary_uuid TEXT,
  sakura_glossary_uuid TEXT,
  updated_at TEXT,
  content_hash TEXT,
  PRIMARY KEY (book_key, chapter_id)
);
CREATE INDEX IF NOT EXISTS idx_web_blobs_pack ON web_chapter_blobs(book_key, pack_file);

CREATE TABLE IF NOT EXISTS wenku_volumes (
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  volume_key TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  title TEXT NOT NULL,
  title_zh TEXT,
  format TEXT NOT NULL,
  status TEXT NOT NULL,
  rel_path TEXT,
  cover_rel_path TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  total_count INTEGER NOT NULL DEFAULT 0,
  gpt_count INTEGER NOT NULL DEFAULT 0,
  sakura_count INTEGER NOT NULL DEFAULT 0,
  included_langs_json TEXT NOT NULL DEFAULT '[]',
  file_size INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  merge_rev INTEGER NOT NULL DEFAULT 1,
  built_at TEXT,
  toc_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (book_key, volume_key)
);

CREATE TABLE IF NOT EXISTS jsonl_sections (
  book_key TEXT NOT NULL REFERENCES books(book_key) ON DELETE CASCADE,
  volume_key TEXT NOT NULL DEFAULT '',
  section_index INTEGER NOT NULL,
  chapter_id TEXT NOT NULL,
  volume_title TEXT,
  title_jp TEXT,
  title_zh TEXT,
  byte_offset INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  primary_utf8_bytes INTEGER NOT NULL DEFAULT 256,
  paragraph_count INTEGER NOT NULL DEFAULT 0,
  has_jp INTEGER NOT NULL DEFAULT 0,
  has_gpt INTEGER NOT NULL DEFAULT 0,
  has_sakura INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (book_key, volume_key, section_index)
);

CREATE TABLE IF NOT EXISTS reading_progress (
  book_key TEXT PRIMARY KEY REFERENCES books(book_key) ON DELETE CASCADE,
  source TEXT NOT NULL,
  position_json TEXT NOT NULL,
  fraction REAL NOT NULL DEFAULT 0,
  display_label TEXT NOT NULL DEFAULT '',
  last_read_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const SEARCH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS search_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_search_state (
  book_key TEXT PRIMARY KEY,
  indexed_revision TEXT NOT NULL,
  unit_count INTEGER NOT NULL,
  indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_search_units (
  book_key TEXT NOT NULL,
  volume_key TEXT NOT NULL DEFAULT '',
  section_index INTEGER NOT NULL,
  chapter_id TEXT,
  title TEXT,
  has_pairs INTEGER NOT NULL DEFAULT 1,
  text_jp TEXT,
  text_gpt TEXT,
  text_sakura TEXT,
  text_plain TEXT,
  PRIMARY KEY (book_key, volume_key, section_index)
) WITHOUT ROWID;
`;
