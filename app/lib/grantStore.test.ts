// Connected apps end to end on the device: the real store, SQLite layer and
// grant store, an in-memory server, and the SDK reading what was sent. A
// "restart" is a fresh import of the modules over the same storage.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { connectString, generateKeypair } from "rightnow-client/grant-crypto";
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
interface Rec { recordId: string; ciphertext: string; nonce: string; deleted: boolean; updatedAt: number }
interface ServerGrant {
    id: string; wrappedKey: unknown; ownerBlob: unknown; createdAt: number; lastPullAt: number | null;
    records: Map<string, Rec>; log: string[];
}
const serverGrants = new Map<string, ServerGrant>();
let listDown = false;
let pushDown = false;
const gone = () => Object.assign(new Error("Unknown or revoked connected app"), { data: { code: "NOT_FOUND" } });
mock.module("./trpc", () => ({
    setAuthToken: () => {},
    trpc: {
        entries: {
            push: { mutate: async () => ({ ok: true }) },
            pull: { query: async () => ({ records: [], total: 0, hasMore: false, cursor: 0, cursorId: "" }) },
        },
        grants: {
            create: { mutate: async (input: { wrappedKey: unknown; ownerBlob: unknown }) => {
                const id = `g${serverGrants.size + 1}`;
                serverGrants.set(id, { id, wrappedKey: input.wrappedKey, ownerBlob: input.ownerBlob, createdAt: serverGrants.size, lastPullAt: null, records: new Map(), log: [] });
                return { grantId: id };
            } },
            list: { query: async () => {
                if (listDown) throw new Error("network request failed");
                return [...serverGrants.values()].map(({ records, log, ...row }) => row);
            } },
            revoke: { mutate: async ({ grantId }: { grantId: string }) => { serverGrants.delete(grantId); return { ok: true }; } },
            push: { mutate: async ({ grantId, records }: { grantId: string; records: Rec[] }) => {
                if (pushDown) throw new Error("network request failed");
                const g = serverGrants.get(grantId);
                if (!g) throw gone();
                expect(records.length).toBeLessThanOrEqual(500);
                for (const r of records) {
                    g.log.push(r.recordId);
                    if ((g.records.get(r.recordId)?.updatedAt ?? -1) < r.updatedAt) g.records.set(r.recordId, r);
                }
                return { ok: true, count: records.length, results: records.map((r) => ({ recordId: r.recordId, accepted: true })) };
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
    .flatMap((r) => (r.kind === "entry" ? [`${r.date} ${r.hour} ${r.activity} ${r.feeling} ${r.deleted}`] : []))
    .sort();

beforeEach(() => {
    sqlite = new Database(":memory:");
    kv.clear();
    serverGrants.clear();
    listDown = false;
    pushDown = false;
});
let last: App | undefined;
afterAll(() => last?.grants.resetGrants());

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
    expect(hours(seen)).toEqual(["2026-10-2 2 6 undefined false"]);
    expect(seen.map((r) => r.kind).sort()).toEqual(["entry", "taxonomy"]);
    expect(app.grants.getApps()[0]).toMatchObject({ name: "Dash", waiting: false, error: null });

    await app.entries.setEntry("2026-10-3", 5, 2, 1);
    await app.entries.setEntry("2026-10-2", 2, null, null); // cleared
    await app.entries.setEntry("2026-10-1", 1, 9, 1); // before the start date
    await app.entries.push();
    seen = await consumer(grant);
    expect(hours(seen)).toEqual(["2026-10-2 2 null undefined true", "2026-10-3 5 2 undefined false"]);

    await app.entries.deleteRange("2026-10-3", "2026-10-3");
    await app.entries.push();
    expect(hours(await consumer(grant))).toContain("2026-10-3 5 null undefined true");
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
    expect(hours(seen)).toEqual(["2026-10-4 8 11 5 false"]);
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
    expect(hours(await consumer(grant))).toEqual(["2026-10-5 9 1 1 false", "2026-9-1 1 3 null false"]);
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
