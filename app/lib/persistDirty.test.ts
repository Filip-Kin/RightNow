// The un-pushed flag must survive the JS process: an entry written but never pushed
// (background sleep fill, offline, push error) is sent after a restart. Runs the real
// entryDb.ts and activities.tsx over bun:sqlite and an in-memory AsyncStorage; a
// "restart" is a fresh import of the modules over the same storage.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

let sqlite = new Database(":memory:");
const kv = new Map<string, string>();
const DEK = new Uint8Array(32).fill(7);
(globalThis as { __DEV__?: boolean }).__DEV__ = false; // React Native build flag

type Params = SQLQueryBindings[];
mock.module("expo-sqlite", () => ({
  // `sqlite` is read per call, so a cached handle follows the current test's database.
  openDatabaseAsync: async () => ({
    execAsync: async (sql: string) => { sqlite.exec(sql); },
    getAllAsync: async (sql: string) => sqlite.query(sql).all(),
    getFirstAsync: async (sql: string) => sqlite.query(sql).get(),
    runAsync: async (sql: string, params: Params) => { sqlite.query(sql).run(...params); },
    withTransactionAsync: async (task: () => Promise<void>) => {
      sqlite.exec("BEGIN");
      try { await task(); sqlite.exec("COMMIT"); } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
    },
  }),
}));
mock.module("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (k: string) => kv.get(k) ?? null,
    setItem: async (k: string, v: string) => { kv.set(k, v); },
    removeItem: async (k: string) => { kv.delete(k); },
    multiRemove: async () => {},
  },
}));

interface Sent { cellId: string; ciphertext: string; nonce: string; updatedAt: number; deleted: boolean }
let sent: Sent[] = [];
// Stands in for the server's table: a record replaces one only when strictly newer.
const server = new Map<string, Sent>();
let online = true;
let onSend: (() => Promise<void>) | null = null;
const secrets = new Map<string, string>();
mock.module("expo-secure-store", () => ({
  getItemAsync: async (k: string) => secrets.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => { secrets.set(k, v); },
  deleteItemAsync: async (k: string) => { secrets.delete(k); },
}));
let pulls = 0;
let remote: Sent[] = []; // records the next pull returns
let refuse = new Set<string>(); // cell ids the server refuses, one by one
let oldServer = false; // answers without per-record results
let account = { userId: "user-a", wrappedDekRc: "", wrappedDekRcNonce: "" };
mock.module("./trpc", () => ({
  setAuthToken: () => {},
  trpc: {
    auth: { signInWithCode: { mutate: async () => ({ token: "t", ...account }) } },
    grants: { list: { query: async () => [] } },
    entries: {
      push: {
        mutate: async ({ records }: { records: Sent[] }) => {
          if (!online) throw new Error("network request failed");
          await onSend?.();
          // Like the real input schema, one oversized record refuses the batch.
          if (records.some((r) => r.ciphertext.length > 4096)) throw new Error("ciphertext too long");
          sent.push(...records);
          for (const r of records) if (!refuse.has(r.cellId) && (server.get(r.cellId)?.updatedAt ?? -1) < r.updatedAt) server.set(r.cellId, r);
          if (oldServer) return { ok: true, count: records.length };
          const results = records.map((r) => refuse.has(r.cellId)
            ? { cellId: r.cellId, accepted: false, reason: "bad_format" }
            : { cellId: r.cellId, accepted: true });
          return { ok: true, count: records.length, results };
        },
      },
      pull: { query: async () => { pulls++; return { records: remote.splice(0), total: 0, hasMore: false, cursor: 0, cursorId: "" }; } },
    },
  },
}));
mock.module("./auth", () => ({ getDEK: () => DEK, isAuthError: () => false, markSessionExpired: () => {}, restoreSession: async () => {} }));
// Native surface of the background task: no quick-log queue file, hourly nudge off.
let hourlyTask: (() => Promise<unknown>) | null = null;
mock.module("expo-task-manager", () => ({
  defineTask: (_name: string, fn: () => Promise<unknown>) => { hourlyTask = fn; },
  isTaskRegisteredAsync: async () => false,
}));
mock.module("expo-background-fetch", () => ({
  BackgroundFetchResult: { NewData: "new", Failed: "failed" },
  registerTaskAsync: async () => {},
}));
mock.module("expo-file-system", () => ({ File: class { exists = false; }, Paths: { document: "" } }));
mock.module("react-native", () => ({ NativeModules: {}, Platform: { OS: "android" } }));
mock.module("./time", () => ({ useDate: () => new Date() }));
mock.module("./config", () => ({ getConfig: () => undefined, subscribeConfig: () => () => {} }));
mock.module("@/components/Icon", () => ({ Icon: () => null, VerySadIcon: () => null }));

const { cellId, configCellId, deriveFromRecoveryCode, noteCellId, normalizeRecoveryCode, openEntry, openNote, sealNote, wrapDEK } = await import("./crypto");
const { CIPHERTEXT_MAX, noteFits } = await import("./recordLimit");
const { serializeBackup } = await import("./backup");

let run = 0;
/** A new process: fresh module state over whatever is on disk. */
async function boot() {
  run++;
  const db: typeof import("./entryDb") = await import(`./entryDb.ts?run=${run}`);
  const activities: typeof import("./activities") = await import(`./activities.tsx?run=${run}`);
  mock.module("./entryDb", () => ({ ...db }));
  mock.module("./activities", () => ({ ...activities }));
  const entries: typeof import("./entries") = await import(`./entries.ts?run=${run}`);
  return { entries, activities };
}

const flag = (id: string) => (sqlite.query("SELECT dirty FROM entries WHERE cell_id = ?").get(id) as { dirty: number } | null)?.dirty;
const noteFlag = (date: string) => (sqlite.query("SELECT dirty FROM notes WHERE date = ?").get(date) as { dirty: number } | null)?.dirty;
const ID = cellId(DEK, "2026-11-10", 3);

beforeEach(() => {
  sqlite = new Database(":memory:");
  kv.clear();
  sent = [];
  server.clear();
  secrets.clear();
  pulls = 0;
  remote = [];
  refuse = new Set();
  oldServer = false;
  online = true;
  onSend = null;
});

test("an entry never pushed before the process ended is pushed after restart", async () => {
  online = false;
  const first = await boot();
  await first.entries.importEntries([{ date: "2026-11-10", hour: 3, activity: 0, source: "health" }]);
  await first.entries.setNote("2026-11-10", "note");
  await expect(first.entries.push()).rejects.toThrow();

  online = true;
  const second = await boot();
  await second.entries.loadStore();
  // The retry the app used to rely on changes nothing: the values already match.
  await second.entries.importEntries([{ date: "2026-11-10", hour: 3, activity: 0, source: "health" }]);
  await second.entries.push();
  expect(sent.map((r) => r.cellId)).toContain(ID);
  expect(sent).toHaveLength(2);
  expect(flag(ID)).toBe(0);
  expect(noteFlag("2026-11-10")).toBe(0);

  // Nothing left to send on the run after that.
  sent = [];
  const third = await boot();
  await third.entries.sync();
  expect(third.entries.getSyncStatus().status).toBe("ok");
  expect(sent).toEqual([]);
});

test("push failure leaves the flag in the database", async () => {
  online = false;
  const { entries } = await boot();
  await entries.setEntry("2026-11-10", 3, 3, 2);
  await entries.setNote("2026-11-10", "note");
  await expect(entries.push()).rejects.toThrow("network");
  expect(flag(ID)).toBe(1);
  expect(noteFlag("2026-11-10")).toBe(1);
});

test("push success clears the flag in the database", async () => {
  const { entries } = await boot();
  await entries.setEntry("2026-11-10", 3, 3, 2);
  expect(flag(ID)).toBe(1);
  await entries.push();
  expect(flag(ID)).toBe(0);
});

test("an edit made while its batch is in flight stays flagged and is sent", async () => {
  const { entries } = await boot();
  await entries.setEntry("2026-11-10", 3, 3, 2);
  let second: Promise<void> | null = null;
  onSend = async () => {
    onSend = null;
    await entries.setEntry("2026-11-10", 3, 8, 4);
    expect(flag(ID)).toBe(1);
    second = entries.push();
  };
  await entries.push();
  await second;
  expect(sent.filter((r) => r.cellId === ID)).toHaveLength(2);
  expect(flag(ID)).toBe(0);
});

test("a database without the column gains it with every row flagged, then pushes once", async () => {
  sqlite.exec(`
    CREATE TABLE entries (cell_id TEXT PRIMARY KEY NOT NULL, date TEXT NOT NULL, hour INTEGER NOT NULL,
      activity INTEGER, feeling INTEGER, source TEXT NOT NULL, updated_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE notes (date TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    INSERT INTO entries VALUES ('${ID}', '2026-11-10', 3, 3, 2, 'manual', 1000, 0);
    INSERT INTO entries VALUES ('other', '2026-11-10', 4, NULL, NULL, 'manual', 1000, 1);
    INSERT INTO notes VALUES ('2026-11-10', 'note', 1000);
  `);
  online = false;
  const first = await boot();
  await first.entries.loadStore();
  expect([flag(ID), flag("other"), noteFlag("2026-11-10")]).toEqual([1, 1, 1]);

  online = true;
  const second = await boot(); // the migration must not run twice
  await second.entries.push();
  expect(sent).toHaveLength(3);
  expect([flag(ID), flag("other"), noteFlag("2026-11-10")]).toEqual([0, 0, 0]);
});

test("an unpushed activity edit survives a restart", async () => {
  online = false;
  const first = await boot();
  await first.entries.loadStore();
  first.activities.upsertActivity({ index: 20, name: "Test", color: "#000000", icon: "tv" });

  online = true;
  const second = await boot();
  await second.entries.push();
  expect(sent.map((r) => r.cellId)).toEqual([configCellId(DEK)]);

  sent = [];
  const third = await boot();
  await third.entries.push();
  expect(sent).toEqual([]);
});

// Let a test's 400 ms debounce timers fire against its own database, before the next
// test (or test file) swaps what is underneath them.
afterEach(() => new Promise<void>((resolve) => setTimeout(resolve, 450)));

/** A flagged row left on disk by an earlier run, then the real background task. */
async function backgroundRun() {
  const first = await boot();
  await first.entries.loadStore(); // creates the tables
  const entries = await import("./entries"); // the instance the task itself uses
  await import("./hourlyReminder");
  await entries.clearStore(); // back to a process that has not loaded the store
  sqlite.query("INSERT INTO entries VALUES (?, '2026-11-10', 3, 0, NULL, 'health', 1000, 0, 1)").run(ID);
  return hourlyTask!();
}

test("a background run with an empty queue sends a flagged row", async () => {
  expect(await backgroundRun()).toBe("new");
  expect(sent.map((r) => r.cellId)).toEqual([ID]);
  expect(flag(ID)).toBe(0);
});

test("a background run that cannot reach the server keeps the flag and logs", async () => {
  online = false;
  const errors = mock((..._args: unknown[]) => {});
  const original = console.error;
  console.error = errors;
  try { await backgroundRun(); } finally { console.error = original; }
  expect(sent).toEqual([]);
  expect(flag(ID)).toBe(1);
  expect(errors.mock.calls.map((c) => c[0])).toContain("[entries] push failed:");
});

const onServer = (id: string) => openEntry(DEK, server.get(id)!);

test("a quick-log answer over a cell logged in the app at T is accepted by the server", async () => {
  const { entries } = await boot();
  await entries.setEntry("2026-11-10", 3, 3, 2);
  await entries.push();
  const T = server.get(ID)!.updatedAt;
  await entries.importEntries([{ date: "2026-11-10", hour: 3, activity: 8, feeling: 4 }]);
  await entries.push();
  expect(server.get(ID)!.updatedAt).toBeGreaterThan(T);
  expect(onServer(ID).activity).toBe(8);
  expect(flag(ID)).toBe(0);
});

test("transit, health and note backfills over newer records are accepted", async () => {
  const { entries } = await boot();
  const later = Date.now() + 10 * 365 * 24 * 3600_000; // newer than any slot time
  const stamp = () => sqlite.query("UPDATE entries SET updated_at = ?").run(later);
  await entries.setTransitEntry("2026-11-10", 3, 3, 2);
  await entries.setEntry("2026-11-10", 4, null, null, "health");
  await entries.setNote("2026-11-10", "old");
  await entries.push();
  stamp();
  sqlite.query("UPDATE notes SET updated_at = ?").run(later);

  const next = await boot();
  server.clear();
  await next.entries.fillTransit([{ date: "2026-11-10", hour: 3, activity: 8, feeling: 4 }]);
  await next.entries.fillHealthSleep([{ date: "2026-11-10", hour: 4 }], 0);
  await next.entries.importNotes([{ date: "2026-11-10", note: "new" }]);
  await next.entries.push();
  expect([...server.values()].map((r) => r.updatedAt)).toEqual([later + 1, later + 1, later + 1]);
});

test("a backfill that changes nothing writes and sends nothing", async () => {
  const { entries } = await boot();
  await entries.importEntries([{ date: "2026-11-10", hour: 3, activity: 3 }]);
  await entries.fillTransit([{ date: "2026-11-10", hour: 4, activity: 3, feeling: 2 }]);
  await entries.importNotes([{ date: "2026-11-10", note: "note" }]);
  await entries.push();
  const before = [...server.values()].map((r) => r.updatedAt);
  sent = [];
  await entries.importEntries([{ date: "2026-11-10", hour: 3, activity: 3 }]);
  await entries.fillTransit([{ date: "2026-11-10", hour: 4, activity: 3, feeling: 2 }]);
  expect(await entries.importNotes([{ date: "2026-11-10", note: "note" }])).toBe(1);
  await entries.push();
  expect(sent).toEqual([]);
  expect([...server.values()].map((r) => r.updatedAt)).toEqual(before);
});

test("an oversized note stays flagged while the rest is sent and sync still pulls", async () => {
  const { entries } = await boot();
  await entries.setNote("2026-11-10", "x".repeat(3000));
  await entries.setEntry("2026-11-10", 3, 3, 2);
  const errors = mock((..._args: unknown[]) => {});
  const original = console.error;
  console.error = errors;
  try { await entries.sync(); } finally { console.error = original; }
  expect(sent.map((r) => r.cellId)).toEqual([ID]);
  expect(flag(ID)).toBe(0);
  expect(noteFlag("2026-11-10")).toBe(1);
  expect(pulls).toBe(1);
  expect(entries.getSyncStatus().status).toBe("ok");
  expect(String(errors.mock.calls[0][0])).toContain(`[entries] record too large to sync: cell ${noteCellId(DEK, "2026-11-10")}`);
});

test("the note limit is the largest size that seals under the server cap", () => {
  const date = "2026-12-31";
  for (const ch of ["a", "é", "漢", "😀", "\n", '"']) {
    let note = "";
    while (noteFits(date, note + ch)) note += ch;
    expect(sealNote(DEK, { date, note }).ciphertext.length).toBeLessThanOrEqual(CIPHERTEXT_MAX);
  }
  // 1888 bytes of text is the last size that fits; one more byte needs another block.
  const limit = "漢".repeat(629) + "a";
  expect(noteFits(date, limit)).toBe(true);
  expect(noteFits(date, limit + "a")).toBe(false);
  expect(sealNote(DEK, { date, note: limit + "a" }).ciphertext.length).toBeGreaterThan(CIPHERTEXT_MAX);
});

test("signing in again keeps unsent rows for the same account and clears them for another", async () => {
  const code = "ABCDE-FGHJK-MNPQR-STVWX-YZ234";
  const wrapped = wrapDEK(deriveFromRecoveryCode(normalizeRecoveryCode(code)).kek, DEK);
  account = { userId: "user-a", wrappedDekRc: wrapped.ciphertext, wrappedDekRcNonce: wrapped.nonce };
  await boot();
  const auth: typeof import("./auth") = await import("./auth.ts?real");
  const entries = await import("./entries"); // the instance auth clears
  await entries.clearStore();
  await auth.signInWithCode(code);
  online = false;
  await entries.setEntry("2026-11-10", 3, 3, 2);

  await auth.signInWithCode(code); // expired session, same account
  expect(flag(ID)).toBe(1);

  account = { ...account, userId: "user-b" };
  await auth.signInWithCode(code);
  expect(flag(ID)).toBeUndefined();
  expect(entries.getAllEntries()).toEqual([]);
});

test("a note restored after a pulled deletion reaches the server, and is not exported while deleted", async () => {
  const date = "2026-11-10";
  const id = noteCellId(DEK, date);
  const first = await boot();
  await first.entries.setNote(date, "restored note");
  await first.entries.push();

  // Another device deletes the note at D.
  const D = server.get(id)!.updatedAt + 1000;
  const deletion = { cellId: id, ...sealNote(DEK, { date, note: "" }), deleted: true, updatedAt: D };
  server.set(id, deletion);
  remote = [deletion];
  await first.entries.sync();
  expect(first.entries.getNote(date)).toBeUndefined();
  expect(first.entries.getNotes()).toEqual({});
  expect(first.entries.countInRange(date, date)).toBe(0);
  const backup = serializeBackup(first.activities.getActivities(), first.entries.getAllEntries(), first.entries.getNotes(), "2026-12-23T00:00:00Z");
  expect(JSON.parse(backup).notes).toEqual([]);
  expect(backup).not.toContain("restored note");

  // Restore in a later process: the deletion's time must have been kept on disk.
  const second = await boot();
  sent = [];
  await second.entries.importNotes([{ date, note: "restored note" }]);
  await second.entries.push();
  expect(sent).toHaveLength(1);
  expect(server.get(id)!.updatedAt).toBeGreaterThan(D);
  expect(server.get(id)!.deleted).toBe(false);
  expect(openNote(DEK, server.get(id)!).note).toBe("restored note");
  expect(noteFlag(date)).toBe(0);
});

test("one refused record of three stays flagged; the others clear and the pull runs", async () => {
  const { entries } = await boot();
  const [a, b, c] = [3, 4, 5].map((hour) => cellId(DEK, "2026-11-10", hour));
  for (const hour of [3, 4, 5]) await entries.setEntry("2026-11-10", hour, 3, 2);
  refuse.add(b);
  const errors = mock((..._args: unknown[]) => {});
  const original = console.error;
  console.error = errors;
  try {
    await entries.sync();
    expect([flag(a), flag(b), flag(c)]).toEqual([0, 1, 0]);
    expect(pulls).toBe(1);
    expect(entries.getSyncStatus().status).toBe("ok");
    expect(errors.mock.calls).toEqual([[`[entries] record refused: cell ${b}, bad_format`]]);

    // No retry loop: once the debounce queued by the writes has fired, nothing goes
    // out again until something asks for a sync.
    await new Promise((resolve) => setTimeout(resolve, 500));
    sent = [];
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(sent).toEqual([]);
    await entries.sync();
    expect(sent.map((r) => r.cellId)).toEqual([b]);
    expect(flag(b)).toBe(1);
  } finally {
    console.error = original;
  }
});

test("a response without per-record results counts as all accepted", async () => {
  oldServer = true;
  const { entries } = await boot();
  await entries.setEntry("2026-11-10", 3, 3, 2);
  await entries.push();
  expect(flag(ID)).toBe(0);
});
