import Database from 'better-sqlite3';
import { statSync, unlinkSync } from 'node:fs';
import * as sqliteVec from 'sqlite-vec';
import { config } from './config.js';
import { isIgnored } from './ignore.js';

type DB = InstanceType<typeof Database>;

let _db: DB | null = null;

function runMigrations(db: DB): void {
  // Base schema — no FTS tables here; they are managed by the versioned migration below
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id      INTEGER PRIMARY KEY,
      path    TEXT UNIQUE NOT NULL,
      title   TEXT,
      tags    TEXT,
      content TEXT,
      mtime   REAL,
      hash    TEXT
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id               INTEGER PRIMARY KEY,
      note_id          INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      chunk_index      INTEGER NOT NULL,
      text             TEXT NOT NULL,
      heading_path     TEXT,
      embedding_status TEXT NOT NULL DEFAULT 'pending'
    );

    CREATE TABLE IF NOT EXISTS links (
      from_path TEXT NOT NULL,
      to_path   TEXT NOT NULL,
      PRIMARY KEY (from_path, to_path)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS event_log (
      id        INTEGER PRIMARY KEY,
      action    TEXT NOT NULL,
      path      TEXT NOT NULL,
      timestamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS path_contexts (
      path        TEXT PRIMARY KEY,
      description TEXT NOT NULL
    );

  `);

  // Ensure db_version counter exists (cross-process cache invalidation)
  db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES('db_version', '0')").run();

  // Incremental column migrations
  const cols = db.prepare('PRAGMA table_info(notes)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'aliases')) {
    db.exec('ALTER TABLE notes ADD COLUMN aliases TEXT');
  }
  if (!cols.some((c) => c.name === 'frontmatter')) {
    db.exec("ALTER TABLE notes ADD COLUMN frontmatter TEXT NOT NULL DEFAULT ''");
  }

  const chunkCols = db.prepare('PRAGMA table_info(chunks)').all() as { name: string }[];
  if (!chunkCols.some((c) => c.name === 'embedding_status')) {
    db.exec("ALTER TABLE chunks ADD COLUMN embedding_status TEXT NOT NULL DEFAULT 'pending'");
  }
  if (!chunkCols.some((c) => c.name === 'fail_count')) {
    db.exec('ALTER TABLE chunks ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0');
  }

  try {
    db.exec("ALTER TABLE notes ADD COLUMN sub TEXT");
  } catch { /* already exists */ }
  try {
    db.exec("ALTER TABLE notes ADD COLUMN note_type TEXT");
  } catch { /* already exists */ }
  try {
    db.exec("ALTER TABLE notes ADD COLUMN created_date TEXT");
  } catch { /* already exists */ }
  try {
    db.exec("ALTER TABLE notes ADD COLUMN note_metadata TEXT");
  } catch { /* already exists */ }

  // FTS schema v3: unicode61 tokenchars '+#' so C++/C# are full tokens.
  // Drop and recreate whenever the stored version doesn't match — the FTS
  // index is rebuilt from the notes table so no vault reindex is needed.
  const ftsVersion = (
    db.prepare("SELECT value FROM settings WHERE key = 'fts_schema_version'").get() as
      | { value: string }
      | undefined
  )?.value;

  if (ftsVersion !== '3') {
    db.exec(`
      DROP TABLE IF EXISTS notes_fts_bm25;
      DROP TABLE IF EXISTS notes_fts_fuzzy;
      DROP TRIGGER IF EXISTS notes_ai;
      DROP TRIGGER IF EXISTS notes_au;
      DROP TRIGGER IF EXISTS notes_ad;

      CREATE VIRTUAL TABLE notes_fts_bm25 USING fts5(
        title, aliases, content,
        content='notes', content_rowid='id',
        tokenize = "unicode61 tokenchars '+#'"
      );

      CREATE VIRTUAL TABLE notes_fts_fuzzy USING fts5(
        title, aliases,
        content='notes', content_rowid='id',
        tokenize = 'trigram'
      );

      CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts_bm25(rowid, title, aliases, content)
          VALUES (new.id, new.title, new.aliases, new.content);
        INSERT INTO notes_fts_fuzzy(rowid, title, aliases)
          VALUES (new.id, new.title, new.aliases);
      END;

      CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
        INSERT INTO notes_fts_bm25(notes_fts_bm25, rowid, title, aliases, content)
          VALUES('delete', old.id, old.title, old.aliases, old.content);
        INSERT INTO notes_fts_bm25(rowid, title, aliases, content)
          VALUES (new.id, new.title, new.aliases, new.content);
        INSERT INTO notes_fts_fuzzy(notes_fts_fuzzy, rowid, title, aliases)
          VALUES('delete', old.id, old.title, old.aliases);
        INSERT INTO notes_fts_fuzzy(rowid, title, aliases)
          VALUES (new.id, new.title, new.aliases);
      END;

      CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts_bm25(notes_fts_bm25, rowid, title, aliases, content)
          VALUES('delete', old.id, old.title, old.aliases, old.content);
        INSERT INTO notes_fts_fuzzy(notes_fts_fuzzy, rowid, title, aliases)
          VALUES('delete', old.id, old.title, old.aliases);
      END;

      INSERT INTO notes_fts_bm25(notes_fts_bm25) VALUES('rebuild');
      INSERT INTO notes_fts_fuzzy(notes_fts_fuzzy) VALUES('rebuild');

      INSERT OR REPLACE INTO settings(key, value) VALUES('fts_schema_version', '3');
    `);
  }
}

function logEvent(action: 'added' | 'updated' | 'deleted', notePath: string): void {
  const db = getDb();
  db.prepare('INSERT INTO event_log (action, path, timestamp) VALUES (?, ?, ?)').run(
    action,
    notePath,
    new Date().toISOString(),
  );
  // Keep only the 15 most recent events
  db.prepare(
    'DELETE FROM event_log WHERE id NOT IN (SELECT id FROM event_log ORDER BY id DESC LIMIT 15)',
  ).run();
}

function cleanupNfcPaths(db: DB): void {
  const nfcNotes = db.prepare('SELECT id, path FROM notes').all() as { id: number; path: string }[];
  for (const note of nfcNotes) {
    if (note.path !== note.path.normalize('NFD')) {
      if (hasVecTable()) {
        const chunkIds = db.prepare('SELECT id FROM chunks WHERE note_id = ?').all(note.id) as {
          id: number;
        }[];
        for (const { id } of chunkIds) {
          db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(id);
        }
      }
      db.prepare('DELETE FROM links WHERE from_path = ?').run(note.path);
      db.prepare('DELETE FROM notes WHERE id = ?').run(note.id);
    }
  }
}

function restoreIgnorePatterns(db: DB): void {
  if (!process.env.OBSIDIAN_IGNORE_PATTERNS) {
    const stored = db.prepare("SELECT value FROM settings WHERE key = 'ignore_patterns'").get() as
      | { value: string }
      | undefined;
    if (stored?.value) {
      try {
        const patterns = JSON.parse(stored.value) as string[];
        process.env.OBSIDIAN_IGNORE_PATTERNS = patterns.join(',');
      } catch {
        // Invalid JSON, ignore
      }
    }
  }
}

export function openDb(): DB {
  const db = new Database(config.dbPath);
  sqliteVec.load(db);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  cleanupNfcPaths(db);
  restoreIgnorePatterns(db);
  _db = db;
  return db;
}

export function getDb(): DB {
  if (!_db) throw new Error('Database not initialized. Call openDb() first.');
  return _db;
}

/**
 * Close the current DB connection (if open). Safe to call when no connection is open.
 * After this call _db is null — caller must openDb() before using the DB again.
 */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/**
 * Close the current DB connection (if open) and delete all DB files
 * (.db, .db-shm, .db-wal). Safe to call when no connection is open.
 * After this call _db is null — caller must openDb() before using the DB again.
 */
export function wipeDatabaseFiles(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
  const dbPath = config.dbPath;
  for (const ext of ['', '-shm', '-wal']) {
    try {
      unlinkSync(dbPath + ext);
    } catch {
      // File doesn't exist — ok
    }
  }
}

export function initVecTable(dim: number): void {
  const db = getDb();

  const stored = db.prepare("SELECT value FROM settings WHERE key = 'embedding_dim'").get() as
    | { value: string }
    | undefined;
  const storedDim = stored ? parseInt(stored.value) : null;

  const vecExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vec_chunks'")
    .get();

  if (vecExists && storedDim === dim) return;

  if (vecExists) {
    db.exec('DROP TABLE IF EXISTS vec_chunks');
    // Clear chunks too since vectors are gone
    db.exec('DELETE FROM chunks');
  }

  db.exec(`CREATE VIRTUAL TABLE vec_chunks USING vec0(
    chunk_id INTEGER PRIMARY KEY,
    embedding float[${dim}]
  )`);

  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_dim', ?)").run(
    String(dim),
  );
}

/**
 * Read the embedding vector dimension stored in the settings table.
 * Returns null if the DB has never been indexed (first run) or the value is invalid.
 * Use this to avoid an API round-trip on startup when the dimension is already known.
 */
export function getStoredEmbeddingDim(): number | null {
  const db = getDb();
  const stored = db.prepare("SELECT value FROM settings WHERE key = 'embedding_dim'").get() as
    | { value: string }
    | undefined;
  if (!stored) return null;
  const dim = parseInt(stored.value, 10);
  return dim > 0 ? dim : null;
}

export function hasVecTable(): boolean {
  const db = getDb();
  return !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vec_chunks'")
    .get();
}


interface NoteMeta {
  mtime: number;
  hash: string;
}

interface NoteRow {
  id: number;
  path: string;
  title: string;
  tags: string;
  aliases: string | null;
  content: string;
  frontmatter: string;
  mtime: number;
  hash: string;
}

export function getNoteMeta(path: string): NoteMeta | undefined {
  const db = getDb();
  return db.prepare('SELECT mtime, hash FROM notes WHERE path = ?').get(path) as
    | NoteMeta
    | undefined;
}

export function getNoteByPath(path: string): NoteRow | undefined {
  const db = getDb();
  return db.prepare('SELECT * FROM notes WHERE path = ?').get(path) as NoteRow | undefined;
}

export function upsertNote(note: {
  path: string;
  title: string;
  tags: string[];
  aliases?: string[];
  content: string;
  frontmatter?: string;
  mtime: number;
  hash: string;
  sub?: string | null;
  noteType?: string | null;
  createdDate?: string | null;
  metadata?: Record<string, string> | null;
  chunks: { text: string; headingPath?: string | null; embedding: Float32Array | null }[];
}): void {
  const db = getDb();
  const aliasesJson = note.aliases && note.aliases.length > 0 ? JSON.stringify(note.aliases) : null;

  const existing = db.prepare('SELECT id FROM notes WHERE path = ?').get(note.path) as
    | { id: number }
    | undefined;

  if (existing) {
    // Delete existing chunk vectors before cascade-deleting chunks
    const chunkIds = db.prepare('SELECT id FROM chunks WHERE note_id = ?').all(existing.id) as {
      id: number;
    }[];
    if (hasVecTable()) {
      for (const { id } of chunkIds) {
        db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(id);
      }
    }

    db.prepare(
      `
      UPDATE notes SET title = ?, tags = ?, aliases = ?, content = ?, frontmatter = ?, mtime = ?, hash = ?,
        sub = ?, note_type = ?, created_date = ?, note_metadata = ?
      WHERE path = ?
    `,
    ).run(
      note.title,
      JSON.stringify(note.tags),
      aliasesJson,
      note.content,
      note.frontmatter ?? '',
      note.mtime,
      note.hash,
      note.sub ?? null,
      note.noteType ?? null,
      note.createdDate ?? null,
      note.metadata ? JSON.stringify(note.metadata) : null,
      note.path,
    );

    db.prepare('DELETE FROM chunks WHERE note_id = ?').run(existing.id);

    const noteId = existing.id;
    insertChunks(db, noteId, note.chunks);
    logEvent('updated', note.path);
    bumpDbVersion();
  } else {
    const result = db
      .prepare(
        `
      INSERT INTO notes (path, title, tags, aliases, content, frontmatter, mtime, hash, sub, note_type, created_date, note_metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        note.path,
        note.title,
        JSON.stringify(note.tags),
        aliasesJson,
        note.content,
        note.frontmatter ?? '',
        note.mtime,
        note.hash,
        note.sub ?? null,
        note.noteType ?? null,
        note.createdDate ?? null,
        note.metadata ? JSON.stringify(note.metadata) : null,
      );

    const noteId = result.lastInsertRowid as number;
    insertChunks(db, noteId, note.chunks);
    logEvent('added', note.path);
    bumpDbVersion();
  }
}

function insertChunks(
  db: DB,
  noteId: number,
  chunks: { text: string; headingPath?: string | null; embedding: Float32Array | null }[],
): void {
  const insertChunk = db.prepare(
    'INSERT INTO chunks (note_id, chunk_index, text, heading_path, embedding_status) VALUES (?, ?, ?, ?, ?)',
  );
  const hasVec = hasVecTable();
  const insertVec = hasVec
    ? db.prepare('INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)')
    : null;

  for (let i = 0; i < chunks.length; i++) {
    const { text, headingPath, embedding } = chunks[i]!;
    const status = embedding !== null ? 'ok' : 'pending';
    const result = insertChunk.run(noteId, i, text, headingPath ?? null, status);
    if (embedding !== null && insertVec) {
      const chunkId = BigInt(result.lastInsertRowid);
      insertVec.run(chunkId, embedding);
    }
  }
}

/**
 * Remove a note from the index.
 * keepLinks=true: preserve link entries (file still exists on disk, just no longer indexed)
 * keepLinks=false (default): also remove all links — use when file is deleted from disk
 */
export function deleteNote(notePath: string, keepLinks = false): void {
  const db = getDb();
  const note = db.prepare('SELECT id FROM notes WHERE path = ?').get(notePath) as
    | { id: number }
    | undefined;
  if (!note) return;

  const chunkIds = db.prepare('SELECT id FROM chunks WHERE note_id = ?').all(note.id) as {
    id: number;
  }[];
  if (hasVecTable()) {
    for (const { id } of chunkIds) {
      db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?').run(id);
    }
  }
  db.prepare('DELETE FROM chunks WHERE note_id = ?').run(note.id);

  if (!keepLinks) {
    db.prepare('DELETE FROM links WHERE from_path = ? OR to_path = ?').run(notePath, notePath);
  }
  db.prepare('DELETE FROM notes WHERE id = ?').run(note.id);
  logEvent('deleted', notePath);
  bumpDbVersion();
}

/**
 * Returns the current DB mutation version — incremented on every note upsert or delete.
 * Used as part of the search cache key so that any process (MCP server, plugin server,
 * CLI) that modifies the DB automatically invalidates the caches of all other processes.
 */
export function getDbVersion(): number {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'db_version'").get() as
    | { value: string }
    | undefined;
  return row ? parseInt(row.value) : 0;
}

function bumpDbVersion(): void {
  const db = getDb();
  db.prepare(
    "INSERT OR REPLACE INTO settings(key, value) VALUES('db_version', CAST(COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'db_version'), 0) + 1 AS TEXT))",
  ).run();
}

export function upsertLinks(fromPath: string, toPaths: string[]): void {
  const db = getDb();
  db.prepare('DELETE FROM links WHERE from_path = ?').run(fromPath);
  const insert = db.prepare('INSERT OR IGNORE INTO links (from_path, to_path) VALUES (?, ?)');
  for (const toPath of toPaths) {
    insert.run(fromPath, toPath);
  }
}

export function getLinksForPaths(paths: string[]): {
  links: Map<string, string[]>;
  backlinks: Map<string, string[]>;
} {
  if (paths.length === 0) return { links: new Map(), backlinks: new Map() };

  const db = getDb();
  const placeholders = paths.map(() => '?').join(', ');

  const outgoing = db
    .prepare(`SELECT from_path, to_path FROM links WHERE from_path IN (${placeholders})`)
    .all(...paths) as { from_path: string; to_path: string }[];

  const incoming = db
    .prepare(`SELECT from_path, to_path FROM links WHERE to_path IN (${placeholders})`)
    .all(...paths) as { from_path: string; to_path: string }[];

  const links = new Map<string, string[]>();
  const backlinks = new Map<string, string[]>();

  for (const path of paths) {
    links.set(path, []);
    backlinks.set(path, []);
  }
  for (const { from_path, to_path } of outgoing) {
    links.get(from_path)!.push(to_path);
  }
  for (const { from_path, to_path } of incoming) {
    backlinks.get(to_path)!.push(from_path);
  }

  return { links, backlinks };
}

interface EventLogEntry {
  action: 'added' | 'updated' | 'deleted';
  path: string;
  timestamp: string;
}

export function getStats(): {
  total: number;
  indexed: number;
  pending: number;
  chunks: number;
  embedded: number;
  pendingChunks: number;
  failedChunks: number;
  links: number;
  lastIndexed: string | null;
  embeddingModel: string | null;
  embeddingDim: number | null;
  dbSizeBytes: number | null;
  recentActivity: EventLogEntry[];
} {
  const db = getDb();
  const total = (db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c;
  const indexed = (
    db.prepare('SELECT COUNT(DISTINCT note_id) as c FROM chunks').get() as { c: number }
  ).c;
  const chunks = (db.prepare('SELECT COUNT(*) as c FROM chunks').get() as { c: number }).c;
  const embedded = (db.prepare("SELECT COUNT(*) as n FROM chunks WHERE embedding_status = 'ok'").get() as { n: number }).n;
  const pendingChunks = (db.prepare("SELECT COUNT(*) as n FROM chunks WHERE embedding_status = 'pending'").get() as { n: number }).n;
  const failedChunks = (
    db.prepare("SELECT COUNT(*) as c FROM chunks WHERE embedding_status = 'failed'").get() as {
      c: number;
    }
  ).c;
  const links = (db.prepare('SELECT COUNT(*) as c FROM links').get() as { c: number }).c;
  const lastIndexed =
    (
      db.prepare("SELECT value FROM settings WHERE key = 'last_indexed'").get() as
        | { value: string }
        | undefined
    )?.value ?? null;
  const embeddingModel =
    (
      db.prepare("SELECT value FROM settings WHERE key = 'embedding_model'").get() as
        | { value: string }
        | undefined
    )?.value ?? null;
  const storedDim = (
    db.prepare("SELECT value FROM settings WHERE key = 'embedding_dim'").get() as
      | { value: string }
      | undefined
  )?.value;
  const embeddingDim = storedDim !== undefined ? parseInt(storedDim, 10) : null;
  const recentActivity = db
    .prepare('SELECT action, path, timestamp FROM event_log ORDER BY id DESC LIMIT 15')
    .all() as EventLogEntry[];

  let dbSizeBytes: number | null = null;
  try {
    dbSizeBytes = statSync(config.dbPath).size;
  } catch {
    // DB file not accessible
  }

  return {
    total,
    indexed,
    pending: total - indexed,
    chunks,
    embedded,
    pendingChunks,
    failedChunks,
    links,
    lastIndexed,
    embeddingModel,
    embeddingDim,
    dbSizeBytes,
    recentActivity,
  };
}

/**
 * Returns paths of notes that should be removed because they now match ignore patterns.
 * Stores new patterns in settings. Returns empty array if patterns unchanged.
 */
export function getPathsToRemoveForIgnoreChange(patterns: string[]): string[] {
  const db = getDb();
  const key = 'ignore_patterns';
  const stored = db.prepare(`SELECT value FROM settings WHERE key = '${key}'`).get() as
    | { value: string }
    | undefined;
  const newJson = JSON.stringify([...patterns].sort((a, b) => a.localeCompare(b)));

  if (stored && stored.value === newJson) return [];

  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('${key}', ?)`).run(newJson);

  if (!stored) {
    // No stored patterns — check if DB has notes
    // If yes, this is a "reset" scenario, need to filter by new patterns
    // If no, this is truly a first run
    const noteCount = (db.prepare('SELECT COUNT(*) as c FROM notes').get() as { c: number }).c;
    if (noteCount === 0) return [];
  }

  // Return all DB paths that match the new ignore patterns
  const allPaths = (db.prepare('SELECT path FROM notes').all() as { path: string }[])
    .map((r) => r.path)
    .filter((p) => isIgnored(p));
  return allPaths;
}

export function saveConfigMeta(meta: {
  vaultPath: string;
  apiBaseUrl: string;
  apiModel: string;
}): void {
  const db = getDb();
  const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  set.run('vault_path', meta.vaultPath);
  set.run('api_base_url', meta.apiBaseUrl);
  set.run('api_model', meta.apiModel);
}

const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1';

/**
 * Bootstrap process.env from DB settings saved during the last reindex.
 * Called at server startup so the plugin subprocess inherits the correct
 * embedding endpoint (e.g. Ollama) without requiring the user to duplicate
 * env vars in Obsidian's GUI launch environment.
 * Env vars already set by the caller always take precedence.
 */
export function applyDbConfigDefaults(): void {
  const db = getDb();
  const get = (key: string): string | undefined =>
    (
      db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
        | { value: string }
        | undefined
    )?.value;

  if (!process.env.OPENAI_BASE_URL) {
    const storedUrl = get('api_base_url');
    // Only apply non-default URLs (Ollama, OpenRouter, etc.).
    // Setting OPENAI_BASE_URL to the OpenAI default without an API key
    // would switch embedder into API mode and fail immediately.
    if (storedUrl && storedUrl !== OPENAI_DEFAULT_BASE_URL) {
      process.env.OPENAI_BASE_URL = storedUrl;
    }
  }

  if (!process.env.OPENAI_EMBEDDING_MODEL) {
    const storedModel = get('api_model');
    if (storedModel) {
      process.env.OPENAI_EMBEDDING_MODEL = storedModel;
    }
  }
}

export function updateLastIndexed(): void {
  const db = getDb();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_indexed', ?)").run(
    new Date().toISOString(),
  );
}

/**
 * Check if the embedding model has changed since last run.
 * If it has, delete all DB files and start fresh so the schema is rebuilt
 * with the correct vector dimensions.
 * Returns true if the model changed (caller should force-reindex).
 */
export function getStoredModel(): string | null {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = 'embedding_model'").get() as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function checkModelChanged(model: string): boolean {
  const db = getDb();
  const stored = db.prepare("SELECT value FROM settings WHERE key = 'embedding_model'").get() as
    | { value: string }
    | undefined;

  if (stored?.value === model) return false;

  if (!stored) {
    // First run — just store the model name, no wipe needed
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_model', ?)").run(
      model,
    );
    return false;
  }

  // Model changed — drop all DB files and recreate from scratch
  process.stderr.write(`Embedding model changed: ${stored.value} → ${model}\n`);
  wipeDatabaseFiles();
  openDb();
  getDb()
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_model', ?)")
    .run(model);
  return true;
}

export function getCandidateNotePaths(db: DB, filters: {
  filter?: Record<string, string>;
  sub?: string;
  noteType?: string;
  tag?: string | string[];
  after?: string;
  before?: string;
  scope?: string | string[];
}): Set<string> | null {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (!filters.filter && !filters.sub && !filters.noteType && !filters.tag && !filters.after && !filters.before && !filters.scope) {
    return null; // no filters → search all
  }

  if (filters.sub) {
    conditions.push('sub = ?');
    params.push(filters.sub);
  }
  if (filters.noteType) {
    conditions.push('note_type = ?');
    params.push(filters.noteType);
  }
  if (filters.after) {
    // Include notes with null created_date (spec: null-inclusive)
    conditions.push('(created_date >= ? OR created_date IS NULL)');
    params.push(filters.after);
  }
  if (filters.before) {
    conditions.push('(created_date <= ? OR created_date IS NULL)');
    params.push(filters.before);
  }
  if (filters.scope) {
    const scopes = Array.isArray(filters.scope) ? filters.scope : [filters.scope];
    const includes = scopes.filter(s => !s.startsWith('-'));
    const excludes = scopes.filter(s => s.startsWith('-')).map(s => s.slice(1));
    if (includes.length > 0) {
      conditions.push(`(${includes.map(() => 'path LIKE ?').join(' OR ')})`);
      params.push(...includes.map(s => s + '%'));
    }
    for (const ex of excludes) {
      conditions.push('path NOT LIKE ?');
      params.push(ex + '%');
    }
  }
  if (filters.tag) {
    // Tags stored as JSON array in notes.tags column
    const tags = Array.isArray(filters.tag) ? filters.tag : [filters.tag];
    const includes = tags.filter(t => !t.startsWith('-'));
    const excludes = tags.filter(t => t.startsWith('-')).map(t => t.slice(1));
    for (const inc of includes) {
      conditions.push("tags LIKE ?");
      params.push(`%${inc}%`);
    }
    for (const ex of excludes) {
      conditions.push("tags NOT LIKE ?");
      params.push(`%${ex}%`);
    }
  }

  // Generic filter via json_extract on note_metadata
  if (filters.filter) {
    for (const [key, value] of Object.entries(filters.filter)) {
      conditions.push(`LOWER(COALESCE(json_extract(note_metadata, '$.${key.replace(/'/g, "''")}'), '')) = LOWER(?)`);
      params.push(value);
    }
  }

  if (conditions.length === 0) return null;

  const sql = `SELECT path FROM notes WHERE ${conditions.join(' AND ')}`;
  const rows = db.prepare(sql).all(...params) as { path: string }[];
  return new Set(rows.map(r => r.path));
}

// ---------------------------------------------------------------------------
// Path context (collection context) CRUD
// ---------------------------------------------------------------------------

export function addPathContext(contextPath: string, description: string): void {
  const db = getDb();
  db.prepare(
    'INSERT OR REPLACE INTO path_contexts (path, description) VALUES (?, ?)',
  ).run(contextPath, description);
}

export function removePathContext(contextPath: string): boolean {
  const db = getDb();
  const result = db.prepare('DELETE FROM path_contexts WHERE path = ?').run(contextPath);
  return result.changes > 0;
}

export function listPathContexts(): { path: string; description: string }[] {
  const db = getDb();
  return db.prepare('SELECT path, description FROM path_contexts ORDER BY path').all() as {
    path: string;
    description: string;
  }[];
}

/**
 * Find the most specific matching path context for a given note path.
 * Uses longest prefix match: e.g. for note "Sources/Reddit/foo.md",
 * context "Sources/Reddit/" wins over "Sources/".
 */
export function getPathContext(notePath: string): string | null {
  const db = getDb();
  const contexts = db.prepare('SELECT path, description FROM path_contexts').all() as {
    path: string;
    description: string;
  }[];

  let bestMatch: string | null = null;
  let bestLength = 0;

  for (const ctx of contexts) {
    if (notePath.startsWith(ctx.path) && ctx.path.length > bestLength) {
      bestMatch = ctx.description;
      bestLength = ctx.path.length;
    }
  }

  return bestMatch;
}
