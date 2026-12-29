// Durable backing store for the decrypted entries/notes, on expo-sqlite (native +
// web). Replaces the old "one giant AsyncStorage key" persistence, which blew past
// Android's 2MB CursorWindow read limit (SQLiteBlobTooBigException) once an account
// had thousands of cells, so the store silently loaded empty -> history "cleared".
//
// entries.ts keeps the decrypted maps in memory for fast reads; this module is just
// the row-per-cell persistence: load everything on start, flush changed rows on write.
import * as SQLite from "expo-sqlite";

export interface DbEntry {
  cellId: string;
  date: string;
  hour: number;
  activity: number | null;
  feeling: number | null;
  source: string;
  updatedAt: number;
  deleted: boolean;
  dirty: boolean; // not yet accepted by the server
}
export interface DbNote {
  date: string;
  text: string;
  updatedAt: number;
  dirty: boolean;
}

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync("rightnow.db");
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS entries (
          cell_id TEXT PRIMARY KEY NOT NULL,
          date TEXT NOT NULL,
          hour INTEGER NOT NULL,
          activity INTEGER,
          feeling INTEGER,
          source TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted INTEGER NOT NULL DEFAULT 0,
          dirty INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS notes (
          date TEXT PRIMARY KEY NOT NULL,
          text TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          dirty INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS grants (
          id TEXT PRIMARY KEY NOT NULL,
          row TEXT NOT NULL,
          backfill INTEGER NOT NULL DEFAULT 0,
          sending INTEGER NOT NULL DEFAULT 0,
          checked_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS grant_dirty (
          grant_id TEXT NOT NULL,
          key TEXT NOT NULL,
          PRIMARY KEY (grant_id, key)
        );
        CREATE TABLE IF NOT EXISTS grant_refused (
          grant_id TEXT NOT NULL,
          key TEXT NOT NULL,
          reason TEXT NOT NULL,
          PRIMARY KEY (grant_id, key)
        );
      `);
      // Databases created before the dirty column: every existing row is flagged,
      // so it is pushed once (the server is last-write-wins, a re-push is harmless).
      for (const table of ["entries", "notes"]) {
        const cols = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
        if (!cols.some((c) => c.name === "dirty")) {
          await db.execAsync(`ALTER TABLE ${table} ADD COLUMN dirty INTEGER NOT NULL DEFAULT 1`);
        }
      }
      return db;
    })();
  }
  return dbPromise;
}

interface EntryRow { cell_id: string; date: string; hour: number; activity: number | null; feeling: number | null; source: string; updated_at: number; deleted: number; dirty: number }
interface NoteRow { date: string; text: string; updated_at: number; dirty: number }

/** Read the entire store into memory (called once on start). */
export async function dbLoadAll(): Promise<{ entries: DbEntry[]; notes: DbNote[]; cursor: number; cursorId: string }> {
  const db = await getDb();
  const erows = await db.getAllAsync<EntryRow>(
    "SELECT cell_id, date, hour, activity, feeling, source, updated_at, deleted, dirty FROM entries",
  );
  const nrows = await db.getAllAsync<NoteRow>("SELECT date, text, updated_at, dirty FROM notes");
  const cur = await db.getFirstAsync<{ value: string }>("SELECT value FROM meta WHERE key = 'cursor'");
  const curId = await db.getFirstAsync<{ value: string }>("SELECT value FROM meta WHERE key = 'cursorId'");
  return {
    entries: erows.map((r) => ({
      cellId: r.cell_id, date: r.date, hour: r.hour, activity: r.activity,
      feeling: r.feeling, source: r.source, updatedAt: r.updated_at, deleted: !!r.deleted, dirty: !!r.dirty,
    })),
    notes: nrows.map((r) => ({ date: r.date, text: r.text, updatedAt: r.updated_at, dirty: !!r.dirty })),
    cursor: cur ? Number(cur.value) : 0,
    cursorId: curId?.value ?? "",
  };
}

// Multi-row upsert chunk size. Each entry binds 9 params, so 100 rows = 900 params,
// comfortably under SQLite's variable limit. Batching turns ~1500 awaited single-row
// INSERTs (a native round-trip each) into ~15 statements - the bulk-download speedup.
const FLUSH_CHUNK = 100;

// Writes share one connection, and a statement run while another writer's
// transaction is open would join it, so writers take turns.
let writes: Promise<unknown> = Promise.resolve();
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const run = writes.then(work);
  writes = run.catch(() => {/* the caller gets the error */});
  return run;
}

/** Flush a batch of changes in one transaction. */
export async function dbFlush(opts: {
  entries?: DbEntry[];
  notes?: DbNote[];
  deleteNotes?: string[];
  cursor?: number | null;
  cursorId?: string | null;
}): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.withTransactionAsync(async () => {
    const entries = opts.entries ?? [];
    for (let i = 0; i < entries.length; i += FLUSH_CHUNK) {
      const slice = entries.slice(i, i + FLUSH_CHUNK);
      const placeholders = slice.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
      const params: (string | number | null)[] = [];
      for (const e of slice) {
        params.push(e.cellId, e.date, e.hour, e.activity, e.feeling, e.source, e.updatedAt, e.deleted ? 1 : 0, e.dirty ? 1 : 0);
      }
      await db.runAsync(
        `INSERT INTO entries (cell_id, date, hour, activity, feeling, source, updated_at, deleted, dirty)
         VALUES ${placeholders}
         ON CONFLICT(cell_id) DO UPDATE SET
           date=excluded.date, hour=excluded.hour, activity=excluded.activity,
           feeling=excluded.feeling, source=excluded.source,
           updated_at=excluded.updated_at, deleted=excluded.deleted, dirty=excluded.dirty`,
        params,
      );
    }
    for (const n of opts.notes ?? []) {
      await db.runAsync(
        `INSERT INTO notes (date, text, updated_at, dirty) VALUES (?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at, dirty=excluded.dirty`,
        [n.date, n.text, n.updatedAt, n.dirty ? 1 : 0],
      );
    }
    for (const date of opts.deleteNotes ?? []) {
      await db.runAsync("DELETE FROM notes WHERE date = ?", [date]);
    }
    if (opts.cursor != null) {
      await db.runAsync(
        "INSERT INTO meta (key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [String(opts.cursor)],
      );
    }
    if (opts.cursorId != null) {
      await db.runAsync(
        "INSERT INTO meta (key, value) VALUES ('cursorId', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [opts.cursorId],
      );
    }
  }));
}

/** Wipe everything (logout / account switch). */
export async function dbClearAll(): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.execAsync("DELETE FROM entries; DELETE FROM notes; DELETE FROM meta; DELETE FROM grants; DELETE FROM grant_dirty; DELETE FROM grant_refused;"));
}

// #region first pull
/** "pending" while this device downloads the account for the first time, "done"
 *  once a pull has completed. Cleared with the rest of the store. */
export type FirstPull = "pending" | "done";

export async function dbFirstPull(): Promise<FirstPull | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM meta WHERE key = 'firstPull'");
  return (row?.value as FirstPull | undefined) ?? null;
}

export async function dbSetFirstPull(value: FirstPull): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.runAsync(
    "INSERT INTO meta (key, value) VALUES ('firstPull', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [value],
  ));
}
// #endregion

// #region connected apps (see lib/grantStore)
export interface GrantState {
  backfill: boolean; // created here, history not gathered yet
  sending: boolean; // history gathered here, not yet all accepted
  checkedAt: number; // when this device last gathered the history (0 = never)
}
export type DbGrant = GrantState & { id: string; row: string };

export async function dbGrantsLoad(): Promise<{
  grants: DbGrant[];
  dirty: { grantId: string; key: string }[];
  refused: { grantId: string; key: string; reason: string }[]; // oldest first
}> {
  const db = await getDb();
  const grants = await db.getAllAsync<{ id: string; row: string; backfill: number; sending: number; checked_at: number }>(
    "SELECT id, row, backfill, sending, checked_at FROM grants",
  );
  const dirty = await db.getAllAsync<{ grant_id: string; key: string }>("SELECT grant_id, key FROM grant_dirty");
  const refused = await db.getAllAsync<{ grant_id: string; key: string; reason: string }>(
    "SELECT grant_id, key, reason FROM grant_refused ORDER BY rowid",
  );
  return {
    grants: grants.map((g) => ({ id: g.id, row: g.row, backfill: !!g.backfill, sending: !!g.sending, checkedAt: g.checked_at })),
    dirty: dirty.map((d) => ({ grantId: d.grant_id, key: d.key })),
    refused: refused.map((r) => ({ grantId: r.grant_id, key: r.key, reason: r.reason })),
  };
}

const PUT_GRANT = `INSERT INTO grants (id, row, backfill, sending, checked_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET row=excluded.row, backfill=excluded.backfill, sending=excluded.sending, checked_at=excluded.checked_at`;

const grantParams = (g: DbGrant) => [g.id, g.row, g.backfill ? 1 : 0, g.sending ? 1 : 0, g.checkedAt];

export async function dbGrantPut(grant: DbGrant): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.runAsync(PUT_GRANT, grantParams(grant)));
}

export async function dbGrantDrop(id: string): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM grant_dirty WHERE grant_id = ?", [id]);
    await db.runAsync("DELETE FROM grant_refused WHERE grant_id = ?", [id]);
    await db.runAsync("DELETE FROM grants WHERE id = ?", [id]);
  }));
}

async function insertKeys(db: SQLite.SQLiteDatabase, id: string, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += FLUSH_CHUNK) {
    const slice = keys.slice(i, i + FLUSH_CHUNK);
    await db.runAsync(
      `INSERT OR IGNORE INTO grant_dirty (grant_id, key) VALUES ${slice.map(() => "(?, ?)").join(", ")}`,
      slice.flatMap((k) => [id, k]),
    );
  }
}

export async function dbGrantDirtyAdd(id: string, keys: string[]): Promise<void> {
  if (!keys.length) return;
  const db = await getDb();
  await exclusive(() => db.withTransactionAsync(() => insertKeys(db, id, keys)));
}

/** Flag the history and move the grant to "sending" in one step, so a process
 *  that ends in between still knows what is left. */
export async function dbGrantBackfilled(grant: DbGrant, keys: string[]): Promise<void> {
  const db = await getDb();
  await exclusive(() => db.withTransactionAsync(async () => {
    await insertKeys(db, grant.id, keys);
    await db.runAsync(PUT_GRANT, grantParams(grant));
  }));
}

/** After a send: take the finished and the refused keys off the queue, and keep
 *  the refused ones with their reason, all in one step. */
export async function dbGrantSettle(id: string, done: string[], refused: { key: string; reason: string }[]): Promise<void> {
  const keys = [...done, ...refused.map((r) => r.key)];
  if (!keys.length) return;
  const db = await getDb();
  await exclusive(() => db.withTransactionAsync(async () => {
    for (let i = 0; i < keys.length; i += FLUSH_CHUNK) {
      const slice = keys.slice(i, i + FLUSH_CHUNK);
      const marks = slice.map(() => "?").join(", ");
      await db.runAsync(`DELETE FROM grant_dirty WHERE grant_id = ? AND key IN (${marks})`, [id, ...slice]);
      await db.runAsync(`DELETE FROM grant_refused WHERE grant_id = ? AND key IN (${marks})`, [id, ...slice]);
    }
    for (const r of refused) {
      await db.runAsync("INSERT INTO grant_refused (grant_id, key, reason) VALUES (?, ?, ?)", [id, r.key, r.reason]);
    }
  }));
}
// #endregion
