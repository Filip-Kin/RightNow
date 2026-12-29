// The CLI as a timer runs it: separate processes against a stand-in server.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    deriveGrantKeys, generateGrantKey, grantKeyFingerprint, grantRecordId, grantString, parseConnectString,
    sealRecord, wrapGrantKey, type RecordData, type SealedRecord, type WrappedKey,
} from "./grant-crypto";

const dir = mkdtempSync(join(tmpdir(), "rn-cli-"));
const gk = generateGrantKey();
const keys = deriveGrantKeys(gk);
let wrapped: WrappedKey;
let revoked = false;
const log: SealedRecord[] = [];

function add(data: RecordData, deleted = false) {
    const what = data.kind === "entry" ? data : data.kind === "note" ? data : { kind: "taxonomy" as const };
    log.push(sealRecord(keys, { recordId: grantRecordId(keys, what), updatedAt: log.length }, deleted ? null : data));
}

const server = Bun.serve({
    port: 0,
    fetch(req) {
        const url = new URL(req.url);
        if (revoked) return Response.json({ error: "Unknown or revoked grant" }, { status: 401 });
        if (url.pathname === "/v1/grant") return Response.json({ grantId: "g1", wrappedKey: wrapped });
        const since = Number(url.searchParams.get("since") ?? 0);
        const records = log.slice(since, since + 2); // tiny pages
        return Response.json({ records, cursor: String(since + records.length), more: since + records.length < log.length });
    },
});
afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });

async function cli(...args: string[]) {
    const run = Bun.spawn(["bun", join(import.meta.dir, "cli.ts"), ...args, "--dir", dir], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    return { out: out.trim(), err: err.trim(), code };
}

const entry = (date: string, hour: number, activity: number): RecordData =>
    ({ kind: "entry", date, hour, activity, feeling: 4, source: "manual" });

test("init, connect, incremental export with deletes, revoke", async () => {
    const init = await cli("init", "--name", "Test box");
    expect(init.code).toBe(0);
    const { publicKey, name } = parseConnectString(init.out);
    expect(name).toBe("Test box");
    expect((await cli("init")).out).toBe(init.out); // the key is kept
    expect(statSync(join(dir, "key.json")).mode & 0o777).toBe(0o600);
    wrapped = wrapGrantKey(gk, publicKey);

    const url = `http://localhost:${server.port}`;
    const forged = await cli("connect", grantString("g1", "token", grantKeyFingerprint(generateGrantKey())), "--base-url", url);
    expect(forged.err).toBe("[rightnow-client] Grant key does not match the grant code");
    expect((await cli("connect", grantString("g1", "token", grantKeyFingerprint(gk)), "--base-url", url)).out).toBe("Connected");

    add({ kind: "taxonomy", activities: [{ index: 3, name: "Work", color: "#111111", icon: "work", skipFeeling: false }] });
    add(entry("2026-12-31", 9, 3));
    add(entry("2027-1-1", 10, 3));
    add({ kind: "note", date: "2026-12-31", text: "a, note" });
    const json = join(dir, "out.json");
    expect((await cli("export", "--format", "json", "--out", json)).code).toBe(0);
    let out = JSON.parse(readFileSync(json, "utf8"));
    expect(out.schema).toBe("rightnow-backup");
    expect(out.entries).toEqual([
        { date: "2026-12-31", hour: 9, activity: 3, feeling: 4, source: "manual" },
        { date: "2027-1-1", hour: 10, activity: 3, feeling: 4, source: "manual" },
    ]);
    expect(out.notes).toEqual([{ date: "2026-12-31", note: "a, note" }]);
    expect(out.activities[0].name).toBe("Work");

    add(entry("2027-1-1", 10, 3), true);
    const second = await cli("export", "--format", "json", "--out", json);
    expect(second.out).toStartWith("1 changes");
    out = JSON.parse(readFileSync(json, "utf8"));
    expect(out.entries.map((e: { date: string }) => e.date)).toEqual(["2026-12-31"]);

    const csv = join(dir, "grid.csv");
    expect((await cli("export", "--format", "csv", "--out", csv)).code).toBe(0);
    const grid = readFileSync(join(dir, "grid-2026.csv"), "utf8").split("\n");
    expect(grid[0]).toStartWith("DATE,DAY,0:00,");
    expect(grid.at(-1)).toStartWith("12/31,Thu,,,,,,,,,,3,");
    expect(grid.at(-1)).toContain('"a, note"');

    revoked = true;
    const after = await cli("export", "--format", "json", "--out", json);
    expect(after.code).toBe(1);
    expect(after.err).toBe("[rightnow-client] Grant revoked or unknown");
    expect(JSON.parse(readFileSync(json, "utf8")).entries).toHaveLength(1); // untouched
});
