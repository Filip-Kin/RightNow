// The un-pushed flag must survive the JS process: an entry written but never pushed
// (background sleep fill, offline, push error) is sent after a restart. Runs the real
// entryDb.ts and activities.tsx over bun:sqlite and an in-memory AsyncStorage; a
// "restart" is a fresh import of the modules over the same storage.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";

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

interface Sent { cellId: string; updatedAt: number; deleted: boolean }
let sent: Sent[] = [];
let online = true;
let onSend: (() => Promise<void>) | null = null;
mock.module("./trpc", () => ({
  trpc: {
    entries: {
      push: {
        mutate: async ({ records }: { records: Sent[] }) => {
          if (!online) throw new Error("network request failed");
          await onSend?.();
          sent.push(...records);
        },
      },
      pull: { query: async () => ({ records: [], total: 0, hasMore: false, cursor: 0, cursorId: "" }) },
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
mock.module("./config", () => ({ getConfig: () => undefined }));
mock.module("@/components/Icon", () => ({ Icon: () => null, VerySadIcon: () => null }));

const { cellId, configCellId } = await import("./crypto");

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

// Let the debounce timers of the earlier "processes" fire before the next test file
// swaps the mocked modules under them.
afterAll(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));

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
