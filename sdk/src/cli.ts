#!/usr/bin/env node
// rightnow-client CLI. Unattended use: `export` from a systemd timer. Exit code is
// non-zero on any failure and the stored cursor only moves after the data is saved.
import "./webcrypto.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_BASE_URL, RightNowClient, RightNowError } from "./client.js";
import { mergeRecords, storeYears, toCsv, toJson, type Store } from "./export.js";
import { connectString, fromBase64Url, generateKeypair, publicKeyOf, toBase64Url } from "./grant-crypto.js";

const USAGE = `From the repository root:
bun sdk/src/cli.ts init [--name <name>]
bun sdk/src/cli.ts connect <grant code> [--base-url <url>]
bun sdk/src/cli.ts export --format csv|json --out <file> [--year <yyyy>] [--metric activity|feeling]
Common: --dir <state directory> (default $RIGHTNOW_DIR or ~/.config/rightnow-client)`;

interface KeyFile { privateKey: string; name: string }
interface GrantFile { grant: string; baseUrl: string }
interface StateFile { grantId: string; cursor: string; records: Store }

/** Write through a temporary file so a reader never sees half a file. 0600: the
 *  files hold keys or decrypted data. */
function writePrivate(path: string, content: string): void {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, content, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
}

function readJson<T>(path: string, missing: string): T {
    if (!existsSync(path)) throw new Error(missing);
    return JSON.parse(readFileSync(path, "utf8")) as T;
}

async function run(argv: string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
            dir: { type: "string" }, name: { type: "string" }, "base-url": { type: "string" },
            format: { type: "string" }, out: { type: "string" }, year: { type: "string" },
            metric: { type: "string" }, help: { type: "boolean" },
        },
    });
    const [command, argument] = positionals;
    if (values.help || !command) {
        console.log(USAGE);
        return;
    }
    const dir = resolve(values.dir ?? process.env.RIGHTNOW_DIR ?? join(homedir(), ".config", "rightnow-client"));
    const keyPath = join(dir, "key.json");
    const grantPath = join(dir, "grant.json");
    const statePath = join(dir, "state.json");

    if (command === "init") {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        // An existing key is kept: replacing it would orphan its grant.
        if (!existsSync(keyPath)) {
            const pair = generateKeypair();
            const key: KeyFile = { privateKey: toBase64Url(pair.privateKey), name: values.name ?? hostname() };
            writeFileSync(keyPath, JSON.stringify(key), { mode: 0o600, flag: "wx" });
        }
        const key = readJson<KeyFile>(keyPath, "No key");
        console.log(connectString(publicKeyOf(fromBase64Url(key.privateKey)), values.name ?? key.name));
        return;
    }

    const key = readJson<KeyFile>(keyPath, "No key: run init first");

    if (command === "connect") {
        if (!argument) throw new Error("Grant code missing");
        const baseUrl = values["base-url"] ?? DEFAULT_BASE_URL;
        // Proves the token and the key before anything is stored.
        await new RightNowClient({ grant: argument, privateKey: key.privateKey, baseUrl }).connect();
        const file: GrantFile = { grant: argument.trim(), baseUrl };
        writePrivate(grantPath, JSON.stringify(file));
        console.log("Connected");
        return;
    }

    if (command !== "export") throw new Error(`Unknown command: ${command}`);
    const { format, out } = values;
    if (format !== "csv" && format !== "json") throw new Error("--format must be csv or json");
    if (!out) throw new Error("--out missing");
    const metric = values.metric ?? "activity";
    if (metric !== "activity" && metric !== "feeling") throw new Error("--metric must be activity or feeling");
    if (values.year && !/^\d{4}$/.test(values.year)) throw new Error("--year must be yyyy");

    const grant = readJson<GrantFile>(grantPath, "No grant: run connect first");
    const client = new RightNowClient({ grant: grant.grant, privateKey: key.privateKey, baseUrl: grant.baseUrl });
    let state: StateFile = { grantId: client.grantId, cursor: "", records: {} };
    if (existsSync(statePath)) {
        const saved = readJson<StateFile>(statePath, "No state");
        if (saved.grantId === client.grantId) state = saved;
    }

    const pulled = await client.pullAll({ since: state.cursor || undefined });
    mergeRecords(state.records, pulled.records);
    // A record that did not open keeps the cursor where it was, so it is fetched again.
    if (!pulled.failed.length) state.cursor = pulled.cursor;

    const written: string[] = [];
    if (format === "json") {
        writePrivate(out, toJson(state.records, new Date().toISOString()));
        written.push(out);
    } else if (values.year) {
        writePrivate(out, toCsv(state.records, Number(values.year), metric));
        written.push(out);
    } else {
        // The grid holds one calendar year, so each year gets its own file.
        const extension = extname(out);
        const stem = out.slice(0, out.length - extension.length);
        for (const year of storeYears(state.records)) {
            const path = `${stem}-${year}${extension || ".csv"}`;
            writePrivate(path, toCsv(state.records, year, metric));
            written.push(path);
        }
    }
    writePrivate(statePath, JSON.stringify(state));
    console.log(`${pulled.records.length} changes, ${Object.keys(state.records).length} records, wrote ${written.join(", ") || "nothing"}`);
    if (pulled.failed.length) throw new Error(`${pulled.failed.length} records could not be decrypted`);
}

run(process.argv.slice(2)).catch((e: unknown) => {
    const reason = e instanceof RightNowError && e.status === 401
        ? "Grant revoked or unknown"
        : e instanceof Error ? e.message : String(e);
    console.error(`[rightnow-client] ${reason}`);
    process.exitCode = 1;
});
