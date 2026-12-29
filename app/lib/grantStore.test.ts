// Connected apps end to end on the device: the real store, SQLite layer and
// grant store, an in-memory server, and the SDK reading what was sent. A
// "restart" is a fresh import of the modules over the same storage.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { connectString, generateKeypair, type SealedRecord } from "rightnow-client/grant-crypto";
import { sealEntry, sealNote } from "./crypto";
import { RightNowClient, type GrantRecord } from "../../sdk/src/client";

let sqlite = new Database(":memory:");
const kv = new Map<string, string>();
const DEK = new Uint8Array(32).fill(9);
(globalThis as { __DEV__?: boolean }).__DEV__ = false;

mock.module("expo-sqlite", () => ({
    openDatabaseAsync: async () => ({
        execAsync: async (sql: string) => { sqlite.exec(sql); },
        getAllAsync: async (sql: string) => sqlite.query(sql).all(),
        getFirstAsync: async (sql: string) => sqlite.query(sql).get(),
        runAsync: async (sql: string, params: SQLQueryBindings[]) => { sqlite.query(sql).run(...params); },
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

// #region the server, in memory
type Rec = SealedRecord;
interface ServerGrant {
    id: string; wrappedKey: unknown; ownerBlob: unknown; createdAt: number; lastPullAt: number | null; backfillComplete: boolean;
    records: Map<string, Rec>; log: string[];
}
const serverGrants = new Map<string, ServerGrant>();
let listDown = false;
let pushDown = false;
let refuses: (r: SealedRecord) => boolean = () => false; // records the server will not take
let completeDown = false;
let pushesAllowed = Infinity; // grant pushes that succeed before the line drops
// Pages the next entries pull returns (cells another device wrote), and the
// cells this device pushed.
interface Cell { cellId: string; ciphertext: string; nonce: string; deleted: boolean; updatedAt: number }
let remote: Cell[][] = [];
let remoteFailsAfter = Infinity;
let cellPushes: Cell[] = [];
const gone = () => Object.assign(new Error("Unknown or revoked connected app"), { data: { code: "NOT_FOUND" } });
mock.module("./trpc", () => ({
    setAuthToken: () => {},
    trpc: {
        entries: {
            push: { mutate: async ({ records }: { records: Cell[] }) => { cellPushes.push(...records); return { ok: true }; } },
            pull: { query: async ({ since }: { since?: number }) => {
                if (remoteFailsAfter-- <= 0) throw new Error("network request failed");
                const records = remote.shift() ?? [];
                return { records, total: 0, hasMore: remote.length > 0, cursor: (since ?? 0) + records.length, cursorId: "" };
            } },
        },
        grants: {
            create: { mutate: async (input: { wrappedKey: unknown; ownerBlob: unknown }) => {
                const id = `g${serverGrants.size + 1}`;
                serverGrants.set(id, { id, wrappedKey: input.wrappedKey, ownerBlob: input.ownerBlob, createdAt: Date.now(), lastPullAt: null, backfillComplete: false, records: new Map(), log: [] });
                return { grantId: id };
            } },
            list: { query: async () => {
                if (listDown) throw new Error("network request failed");
                return [...serverGrants.values()].map(({ records, log, ...row }) => row);
            } },
            backfillComplete: { mutate: async ({ grantId }: { grantId: string }) => {
                if (completeDown) throw new Error("network request failed");
                const g = serverGrants.get(grantId);
                if (!g) throw gone();
                g.backfillComplete = true;
                return { ok: true };
            } },
            revoke: { mutate: async ({ grantId }: { grantId: string }) => { serverGrants.delete(grantId); return { ok: true }; } },
            push: { mutate: async ({ grantId, records }: { grantId: string; records: Rec[] }) => {
                if (pushDown || pushesAllowed-- <= 0) throw new Error("network request failed");
                const g = serverGrants.get(grantId);
                if (!g) throw gone();
                expect(records.length).toBeLessThanOrEqual(500);
                for (const r of records) {
                    g.log.push(r.recordId);
                    if (refuses(r)) continue;
                    if ((g.records.get(r.recordId)?.updatedAt ?? -1) < r.updatedAt) g.records.set(r.recordId, r);
                }
                return { ok: true, count: records.length, results: records.map((r) => (refuses(r)
                    ? { recordId: r.recordId, accepted: false, reason: "too_large" }
                    : { recordId: r.recordId, accepted: true })) };
            } },
        },
    },
}));
// #endregion
mock.module("./auth", () => ({ getDEK: () => DEK, isAuthError: () => false, markSessionExpired: () => {}, restoreSession: async () => {} }));
mock.module("expo-file-system", () => ({ File: class { exists = false; }, Paths: { document: "" } }));
mock.module("react-native", () => ({ NativeModules: {}, Platform: { OS: "android" } }));
mock.module("./time", () => ({ useDate: () => new Date() }));
mock.module("./config", () => ({ getConfig: () => undefined, subscribeConfig: () => () => {} }));
mock.module("@/components/Icon", () => ({ Icon: () => null, VerySadIcon: () => null }));

let run = 0;
/** A new process: fresh module state over whatever is on disk. */
async function boot() {
    run++;
    const db: typeof import("./entryDb") = await import(`./entryDb.ts?grants=${run}`);
    mock.module("./entryDb", () => ({ ...db }));
    const activities: typeof import("./activities") = await import(`./activities.tsx?grants=${run}`);
    mock.module("./activities", () => ({ ...activities }));
    const grants: typeof import("./grantStore") = await import(`./grantStore.ts?grants=${run}`);
    mock.module("./grantStore", () => ({ ...grants }));
    const entries: typeof import("./entries") = await import(`./entries.ts?grants=${run}`);
    return { entries, grants, activities };
}
type App = Awaited<ReturnType<typeof boot>>;

/** Let the un-awaited backfill and sends of a sync finish. */
async function settle(app: App) {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    await app.grants.flushGrants();
}

const pair = generateKeypair();
const code = connectString(pair.publicKey, "Dash");
const all = { activity: true as const, feeling: true, notes: true, fromDate: null };

/** What the consumer sees, through the SDK. */
async function consumer(grant: string) {
    const id = grant.split(":")[2];
    const client = new RightNowClient({
        grant, privateKey: pair.privateKey, baseUrl: "http://server",
        fetch: async (url) => {
            const g = serverGrants.get(id);
            if (!g) return Response.json({ error: "Unknown or revoked grant" }, { status: 401 });
            return url.endsWith("/v1/grant")
                ? Response.json({ grantId: id, wrappedKey: g.wrappedKey })
                : Response.json({ records: [...g.records.values()], cursor: "c", more: false });
        },
    });
    const { records, failed } = await client.pullAll();
    expect(failed).toEqual([]);
    return records;
}
const hours = (records: GrantRecord[]) => records
    .flatMap((r) => (r.kind === "entry" ? [`${r.date} ${r.hour} ${r.activity} ${r.feeling}`] : []))
    .sort();
const deletions = (records: GrantRecord[]) => records.filter((r) => r.deleted).map((r) => r.recordId);
const idOf = (records: GrantRecord[], date: string, hour: number) =>
    records.find((r) => r.kind === "entry" && r.date === date && r.hour === hour)!.recordId;

/** Cells as another device (an old app version) would have pushed them. */
let cells = 0;
const remoteEntry = (date: string, hour: number, activity: number, deleted = false): Cell =>
    ({ cellId: `remote-${date}-${hour}`, ...sealEntry(DEK, { date, hour, activity, feeling: 2, source: "manual" }), deleted, updatedAt: 2_000_000_000_000 + ++cells });
const remoteNote = (date: string, text: string): Cell =>
    ({ cellId: `remote-note-${date}`, ...sealNote(DEK, { date, note: text }), deleted: !text, updatedAt: 2_000_000_000_000 + ++cells });

beforeEach(() => {
    sqlite = new Database(":memory:");
    kv.clear();
    serverGrants.clear();
    listDown = false;
    pushDown = false;
    refuses = () => false;
    completeDown = false;
    pushesAllowed = Infinity;
    remote = [];
    remoteFailsAfter = Infinity;
    cellPushes = [];
});
let last: App | undefined;
// Let each test's debounced push (400 ms) run against its own server before the
// next test, or the next file, takes over the shared mocks.
afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 450));
    // One test drops a table on purpose, so the wipe may fail there.
    await last?.entries.clearStore().catch(() => {});
});

test("adding an app sends the history in scope, then each change", async () => {
    const app = (last = await boot());
    await app.entries.importEntries([
        { date: "2026-10-1", hour: 1, activity: 3, feeling: 4 },
        { date: "2026-10-2", hour: 2, activity: 6, feeling: 2 },
    ]);
    await app.entries.setNote("2026-10-2", "secret note");
    await app.entries.push();

    const grant = await app.grants.addApp(code, { ...all, feeling: false, notes: false, fromDate: "2026-10-2" });
    expect(serverGrants.get("g1")!.records.size).toBe(0); // waits for a full sync
    await app.entries.syncFresh();
    await settle(app);
    let seen = await consumer(grant);
    expect(hours(seen)).toEqual(["2026-10-2 2 6 undefined"]);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(true);
    expect(app.grants.getApps()[0].complete).toBe(true);
    const cleared = idOf(seen, "2026-10-2", 2);
    expect(seen.map((r) => r.kind).sort()).toEqual(["entry", "taxonomy"]);
    expect(app.grants.getApps()[0]).toMatchObject({ name: "Dash", complete: true, error: null });

    await app.entries.setEntry("2026-10-3", 5, 2, 1);
    await app.entries.setEntry("2026-10-2", 2, null, null); // cleared
    await app.entries.setEntry("2026-10-1", 1, 9, 1); // before the start date
    await app.entries.push();
    seen = await consumer(grant);
    expect(hours(seen)).toEqual(["2026-10-3 5 2 undefined"]);
    expect(deletions(seen)).toEqual([cleared]);
    const added = idOf(seen, "2026-10-3", 5);

    await app.entries.deleteRange("2026-10-3", "2026-10-3");
    await app.entries.push();
    expect(deletions(await consumer(grant)).sort()).toEqual([cleared, added].sort());
});

test("notes, feelings and the activity list reach an app that may see them", async () => {
    const app = (last = await boot());
    const grant = await app.grants.addApp(code, all);
    await app.entries.syncFresh();
    await app.entries.setNote("2026-10-4", "note text");
    app.activities.upsertActivity({ index: 11, name: "Climbing", color: "#123456", icon: "pets" });
    await app.entries.setEntry("2026-10-4", 8, 11, 5);
    await app.entries.push();
    const seen = await consumer(grant);
    expect(seen.find((r) => r.kind === "note")).toMatchObject({ date: "2026-10-4", text: "note text" });
    expect(hours(seen)).toEqual(["2026-10-4 8 11 5"]);
    const taxonomy = seen.find((r) => r.kind === "taxonomy");
    expect(taxonomy?.kind === "taxonomy" && taxonomy.activities.some((a) => a.name === "Climbing")).toBe(true);
});

test("a device that learns of an app elsewhere sends its own changes, no history", async () => {
    const creator = await boot();
    const grant = await creator.grants.addApp(code, all);
    creator.grants.resetGrants();

    sqlite = new Database(":memory:"); // the other device's storage
    kv.clear();
    listDown = true;
    const other = (last = await boot());
    await other.entries.importEntries([{ date: "2026-9-1", hour: 1, activity: 3 }]);
    await other.entries.push();
    // The list was unknown, so the change stayed flagged.
    expect(sqlite.query("SELECT dirty FROM entries").get()).toEqual({ dirty: 1 });

    listDown = false;
    await other.entries.setEntry("2026-10-5", 9, 1, 1);
    await other.entries.push();
    await other.entries.syncFresh();
    await settle(other);
    expect(hours(await consumer(grant))).toEqual(["2026-10-5 9 1 1", "2026-9-1 1 3 null"]);
    expect(sqlite.query("SELECT dirty FROM entries WHERE dirty = 1").all()).toEqual([]);
    expect(serverGrants.get("g1")!.log).toHaveLength(2);
});

test("a backfill that could not be sent survives a restart, in batches", async () => {
    const first = await boot();
    await first.entries.importEntries(Array.from({ length: 1200 }, (_, i) =>
        ({ date: `2026-${1 + Math.floor(i / 600)}-${1 + Math.floor((i % 600) / 24)}`, hour: i % 24, activity: 3 })));
    await first.entries.push();
    pushDown = true;
    const grant = await first.grants.addApp(code, all);
    await first.entries.syncFresh();
    await settle(first);
    expect(serverGrants.get("g1")!.records.size).toBe(0);
    expect(first.grants.getApps()[0].error).toBe("network request failed");
    first.grants.resetGrants();

    pushDown = false;
    const second = (last = await boot());
    await second.entries.push(); // nothing new to sync, the flagged history still goes
    expect(serverGrants.get("g1")!.records.size).toBe(1201);
    expect((await consumer(grant)).length).toBe(1201);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM grant_dirty").get()).toEqual({ n: 0 });
});

test("an app removed elsewhere loses its pending changes", async () => {
    const app = (last = await boot());
    await app.grants.addApp(code, all);
    pushDown = true;
    await app.entries.syncFresh();
    await app.entries.setEntry("2026-10-6", 1, 1, 1);
    await app.entries.push();
    serverGrants.clear();
    pushDown = false;
    await app.entries.push();
    await app.grants.refreshGrants();
    expect(app.grants.getApps()).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM grant_dirty").get()).toEqual({ n: 0 });
});

test("a failing grant table does not stop the account's own push", async () => {
    const app = (last = await boot());
    await app.grants.addApp(code, all);
    sqlite.exec("DROP TABLE grant_dirty");
    await app.entries.setEntry("2026-10-7", 1, 1, 1);
    await app.entries.push();
    // The cell went to the server but stays flagged, to be offered to the app later.
    expect(sqlite.query("SELECT dirty FROM entries").get()).toEqual({ dirty: 1 });
});

/** The same account on another device: empty storage, everything on the server. */
async function otherDevice() {
    last?.grants.resetGrants();
    sqlite = new Database(":memory:");
    kv.clear();
    cellPushes = [];
    return (last = await boot());
}
const age = (id: string) => { serverGrants.get(id)!.createdAt = Date.now() - 11 * 60_000; };

test("changes received from another device are forwarded, and never pushed back", async () => {
    const app = (last = await boot());
    const grant = await app.grants.addApp(code, all);
    await app.entries.syncFresh();
    await settle(app);
    cellPushes = [];

    remote = [[remoteEntry("2026-10-8", 1, 3), remoteNote("2026-10-8", "from the phone")]];
    await app.entries.syncFresh();
    await settle(app);
    let seen = await consumer(grant);
    expect(hours(seen)).toEqual(["2026-10-8 1 3 2"]);
    expect(seen.find((r) => r.kind === "note")).toMatchObject({ text: "from the phone" });

    const id = idOf(seen, "2026-10-8", 1);
    remote = [[remoteEntry("2026-10-8", 1, 3, true)]];
    await app.entries.syncFresh();
    await settle(app);
    seen = await consumer(grant);
    expect(deletions(seen)).toEqual([id]);

    // Forwarding marks nothing for the account's own push, so it cannot loop.
    await app.entries.push();
    expect(cellPushes).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM entries WHERE dirty = 1").get()).toEqual({ n: 0 });
});

test("a received change respects the scope", async () => {
    const app = (last = await boot());
    const grant = await app.grants.addApp(code, { ...all, feeling: false, notes: false, fromDate: "2026-10-9" });
    await app.entries.syncFresh();
    await settle(app);
    remote = [[remoteEntry("2026-10-8", 1, 3), remoteEntry("2026-10-9", 1, 3), remoteNote("2026-10-9", "private")]];
    await app.entries.syncFresh();
    await settle(app);
    const seen = await consumer(grant);
    expect(hours(seen)).toEqual(["2026-10-9 1 3 undefined"]);
    expect(seen.filter((r) => r.kind === "note")).toEqual([]);
});

test("the first download of a device is not sent again for a complete history", async () => {
    const creator = (last = await boot());
    await creator.grants.addApp(code, all);
    await creator.entries.syncFresh();
    await settle(creator);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(true);
    age("g1");
    const sent = serverGrants.get("g1")!.log.length;

    const other = await otherDevice();
    // Two pages, the line drops after the first, and the rest comes later.
    remote = [[remoteEntry("2026-10-1", 1, 3)], [remoteEntry("2026-10-1", 2, 3)]];
    remoteFailsAfter = 1;
    await other.entries.syncFresh();
    remoteFailsAfter = Infinity;
    await other.entries.syncFresh();
    await settle(other);
    expect(other.entries.getAllEntries()).toHaveLength(2);
    expect(serverGrants.get("g1")!.log).toHaveLength(sent);

    // From then on, what it receives is forwarded.
    remote = [[remoteEntry("2026-10-1", 3, 3)]];
    await other.entries.syncFresh();
    await settle(other);
    expect(serverGrants.get("g1")!.log).toHaveLength(sent + 1);
});

test("a history its creator left half sent is finished by another device after 10 minutes", async () => {
    const creator = (last = await boot());
    const items = Array.from({ length: 700 }, (_, i) => ({ date: `2026-9-${1 + Math.floor(i / 24)}`, hour: i % 24, activity: 3 }));
    await creator.entries.importEntries(items);
    await creator.entries.push();
    const account = cellPushes.map(({ cellId, ciphertext, nonce, deleted, updatedAt }) => ({ cellId, ciphertext, nonce, deleted, updatedAt }));
    pushesAllowed = 1;
    const grant = await creator.grants.addApp(code, all);
    await creator.entries.syncFresh();
    await settle(creator); // the creator never comes back
    expect(serverGrants.get("g1")!.records.size).toBe(500);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(false);

    pushesAllowed = Infinity;
    const other = await otherDevice();
    remote = [account];
    await other.entries.syncFresh();
    await settle(other);
    // Younger than 10 minutes: the creator may still be sending.
    expect(serverGrants.get("g1")!.records.size).toBe(500);
    expect(other.grants.getApps()[0].complete).toBe(false);

    age("g1");
    completeDown = true;
    await other.entries.syncFresh();
    await settle(other);
    expect((await consumer(grant)).length).toBe(701);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(false);
    const sent = serverGrants.get("g1")!.log.length;

    // The mark that failed is retried without gathering or sending again.
    completeDown = false;
    await other.entries.syncFresh();
    await settle(other);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(true);
    expect(other.grants.getApps()[0].complete).toBe(true);
    expect(serverGrants.get("g1")!.log).toHaveLength(sent);
});

test("a refused record is dropped and counted, and the history still completes", async () => {
    const app = (last = await boot());
    await app.entries.importEntries([1, 2, 3].map((hour) => ({ date: "2026-10-1", hour, activity: 3 })));
    await app.entries.push();
    const bad = new Date(2026, 9, 1, 2).getTime(); // the 02:00 record
    refuses = (r) => r.updatedAt === bad;
    const grant = await app.grants.addApp(code, all);
    await app.entries.syncFresh();
    await settle(app);

    expect(hours(await consumer(grant))).toEqual(["2026-10-1 1 3 null", "2026-10-1 3 3 null"]);
    expect(serverGrants.get("g1")!.backfillComplete).toBe(true);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM grant_dirty").get()).toEqual({ n: 0 });
    expect(app.grants.getApps()[0]).toMatchObject({ complete: true, error: null, refused: { count: 1, reason: "too large" } });

    // Nothing is sent again, also after a restart, and the count survives it.
    const sent = serverGrants.get("g1")!.log.length;
    app.grants.resetGrants();
    const again = (last = await boot());
    await again.entries.syncFresh();
    await settle(again);
    await again.grants.refreshGrants();
    expect(serverGrants.get("g1")!.log).toHaveLength(sent);
    expect(again.grants.getApps()[0].refused).toEqual({ count: 1, reason: "too large" });

    // A new value for that hour is tried again, and an accepted one clears the line.
    refuses = () => false;
    await again.entries.setEntry("2026-10-1", 2, 4, 1);
    await again.entries.push();
    expect(again.grants.getApps()[0].refused).toBeNull();
    expect(serverGrants.get("g1")!.log).toHaveLength(sent + 1);
});

test("a failed request is not a refusal", async () => {
    const app = (last = await boot());
    await app.entries.importEntries([{ date: "2026-10-1", hour: 1, activity: 3 }]);
    await app.grants.addApp(code, all);
    pushDown = true;
    await app.entries.syncFresh();
    await settle(app);
    expect(app.grants.getApps()[0]).toMatchObject({ complete: false, refused: null, error: "network request failed" });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM grant_dirty").get()).toEqual({ n: 2 });
});

test("a device gathers another's history at most once per app", async () => {
    const creator = (last = await boot());
    await creator.entries.importEntries([{ date: "2026-10-1", hour: 1, activity: 3 }]);
    await creator.entries.push();
    pushDown = true;
    await creator.grants.addApp(code, all);
    pushDown = false;

    const other = await otherDevice();
    age("g1");
    await other.grants.refreshGrants();
    const later = Date.now() + 24 * 60 * 60_000;
    expect(await other.grants.dueBackfills()).toEqual(["g1"]);
    await other.grants.backfillGrants(["g1"]);
    await other.grants.flushGrants();
    serverGrants.get("g1")!.backfillComplete = false; // as if the mark were lost
    await other.grants.refreshGrants();
    expect(await other.grants.dueBackfills(later)).toEqual([]);

    other.grants.resetGrants(); // the same storage, a new process
    const restarted = (last = await boot());
    await restarted.grants.refreshGrants();
    expect(await restarted.grants.dueBackfills(later)).toEqual([]);
});
