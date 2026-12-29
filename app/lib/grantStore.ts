// The connected apps of this account on this device: their list and keys, the
// changes still to be sent to each, and sending them. Persisted in SQLite (a
// backfill can flag tens of thousands of keys).
//
// The list is cached as the server returns it, so keys on disk stay sealed under
// the DEK.
import { useEffect, useState } from "react";
import { deriveGrantKeys, fromHex, grantString, type GrantKeys } from "rightnow-client/grant-crypto";
import { trpc } from "./trpc";
import { getDEK } from "./auth";
import { openJson, sealJson } from "./crypto";
import {
    dbGrantBackfilled, dbGrantDirtyAdd, dbGrantDrop, dbGrantPut, dbGrantSettle, dbGrantsLoad,
    type DbGrant, type GrantState,
} from "./entryDb";
import {
    entryKey, entryRecord, hasContent, keysFor, newGrant, noteKey, noteRecord, taxonomyRecord, TAXONOMY_KEY,
    type Change, type EntryValue, type GrantRecordPush, type GrantScope, type OwnerData,
} from "./grants";

/** The decrypted store, registered by lib/entries (which imports this module). */
export interface GrantSource {
    load(): Promise<void>;
    entry(cellId: string): EntryValue | undefined;
    entries(): [string, EntryValue][];
    note(date: string): { text: string; updatedAt: number } | undefined;
    noteDates(): string[];
    taxonomy(): { activities: Parameters<typeof taxonomyRecord>[1]; updatedAt: number };
}
let source: GrantSource | null = null;
export function registerGrantSource(s: GrantSource): void {
    source = s;
}

interface ServerRow {
    id: string;
    ownerBlob: { ciphertext: string; nonce: string };
    createdAt: number;
    lastPullAt: number | null;
    backfillComplete: boolean;
}

interface Grant extends GrantState {
    row: ServerRow;
    owner: OwnerData;
    keys: GrantKeys;
    dirty: Set<string>;
    /** Keys the server will not take, by reason; the latest refusal is last. */
    refused: Map<string, string>;
    progress: { done: number; total: number } | null;
    error: string | null;
}

export interface ConnectedApp {
    id: string;
    name: string;
    scope: GrantScope;
    lastPullAt: number | null;
    /** False until some device has had the whole history accepted. */
    complete: boolean;
    progress: { done: number; total: number } | null;
    error: string | null;
    /** Records given up on because the server refused them. */
    refused: { count: number; reason: string } | null;
}

const BATCH = 500; // the server's cap per push
const YIELD_EVERY = 500;
/** Longest ciphertext the server takes for a grant record (hex characters). */
const CIPHERTEXT_MAX = 4352;
/** How long a history may stay incomplete before another device sends it too
 *  (once per device and app). */
export const BACKFILL_RETRY_MS = 10 * 60 * 1000;

let grants = new Map<string, Grant>();
let loading: Promise<void> | null = null;
// Bumped by resetGrants: work started for the previous account stops.
let epoch = 0;

const listeners = new Set<() => void>();
function emit() {
    for (const l of listeners) l();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Calls that change the list run one at a time, so a list fetched before an
 *  app was added can't drop it. */
let listChain: Promise<unknown> = Promise.resolve();
function withList<T>(work: () => Promise<T>): Promise<T> {
    const run = listChain.then(work);
    listChain = run.catch(() => {/* the caller gets the error */});
    return run;
}

const fresh: GrantState = { backfill: false, sending: false, checkedAt: 0 };

function openGrant(dek: Uint8Array, row: ServerRow, state: GrantState): Grant {
    const owner = openJson<OwnerData>(dek, row.ownerBlob);
    return {
        row, owner, keys: deriveGrantKeys(fromHex(owner.gk)), dirty: new Set(), refused: new Map(), progress: null, error: null,
        backfill: state.backfill, sending: state.sending, checkedAt: state.checkedAt,
    };
}

const stored = (g: Grant): DbGrant =>
    ({ id: g.row.id, row: JSON.stringify(g.row), backfill: g.backfill, sending: g.sending, checkedAt: g.checkedAt });

function load(): Promise<void> {
    loading ??= (async () => {
        const dek = getDEK();
        if (!dek) throw new Error("Locked: no decryption key");
        const at = epoch;
        const saved = await dbGrantsLoad();
        if (at !== epoch) return;
        for (const s of saved.grants) {
            try {
                grants.set(s.id, openGrant(dek, JSON.parse(s.row) as ServerRow, s));
            } catch (e) {
                console.error(`[grants] cached app ${s.id} unreadable:`, reasonOf(e));
            }
        }
        for (const d of saved.dirty) grants.get(d.grantId)?.dirty.add(d.key);
        for (const r of saved.refused) grants.get(r.grantId)?.refused.set(r.key, r.reason);
        emit();
    })().catch((e) => { loading = null; throw e; });
    return loading;
}

/** Fetch the list: apps added elsewhere appear, removed ones drop their changes. */
export function refreshGrants(): Promise<void> {
    return withList(async () => {
        await load();
        const dek = getDEK();
        if (!dek) return;
        const at = epoch;
        const rows: ServerRow[] = await trpc.grants.list.query();
        if (at !== epoch) return;
        const listed = new Set(rows.map((r) => r.id));
        for (const id of [...grants.keys()]) {
            if (listed.has(id)) continue;
            grants.delete(id);
            await dbGrantDrop(id);
        }
        for (const row of rows) {
            let grant = grants.get(row.id);
            if (grant) grant.row = row;
            else {
                try {
                    grant = openGrant(dek, row, fresh);
                } catch (e) {
                    console.error(`[grants] app ${row.id} unreadable:`, reasonOf(e));
                    continue;
                }
                grants.set(row.id, grant);
            }
            await dbGrantPut(stored(grant));
        }
        emit();
    });
}

/**
 * Flag local changes for every app that may see them. Returns false when that
 * could not be done for sure (list not fetched, local database failing): the
 * caller then keeps its own flags and the changes are flagged on a later push.
 * Never throws, so the account's own sync goes on.
 */
export async function flagGrantChanges(changes: Change[]): Promise<boolean> {
    let current = true;
    try {
        await refreshGrants();
    } catch (e) {
        console.error("[grants] list failed:", reasonOf(e));
        // A server without connected apps has none to miss.
        current = (e as { data?: { code?: string } }).data?.code === "NOT_FOUND";
    }
    const flagged = await flagKnownGrants(changes);
    return current && flagged;
}

/** Apps whose history this device should gather: its own new ones, and any
 *  left incomplete too long (the device sending it may be gone). The latter only
 *  if this device has never gathered it; what it gathered stays queued. */
export async function dueBackfills(now: number = Date.now()): Promise<string[]> {
    await load();
    return [...grants]
        .filter(([, g]) => g.backfill
            || (!g.row.backfillComplete && !g.checkedAt && now - g.row.createdAt > BACKFILL_RETRY_MS))
        .map(([id]) => id);
}

/** Flag everything in scope. Call only once the local store holds the whole
 *  account (right after a successful pull). */
export async function backfillGrants(ids: string[]): Promise<void> {
    if (!source) return;
    for (const id of ids) {
        const grant = grants.get(id);
        if (!grant) continue;
        const at = epoch;
        const { scope } = grant.owner;
        const keys = [TAXONOMY_KEY];
        let n = 0;
        for (const [cellId, e] of source.entries()) {
            if (hasContent(scope, e)) keys.push(...keysFor(scope, [{ kind: "entry", cellId, date: e.date }]));
            if (++n % YIELD_EVERY === 0) await tick();
        }
        for (const date of source.noteDates()) {
            if (source.note(date)?.text) keys.push(...keysFor(scope, [{ kind: "note", date }]));
        }
        // Signed out, or the app was removed, while the keys were gathered.
        if (at !== epoch || grants.get(id) !== grant) continue;
        const next = { ...stored(grant), backfill: false, sending: true, checkedAt: Date.now() };
        await dbGrantBackfilled(next, keys);
        for (const k of keys) grant.dirty.add(k);
        grant.backfill = next.backfill;
        grant.sending = next.sending;
        grant.checkedAt = next.checkedAt;
        emit();
    }
}

/** Flag changes for the apps already known here, without fetching the list: for
 *  changes received from the server, after refreshGrants. */
export async function flagKnownGrants(changes: Change[]): Promise<boolean> {
    try {
        await load();
        for (const [id, grant] of grants) {
            const keys = keysFor(grant.owner.scope, changes).filter((k) => !grant.dirty.has(k));
            if (!keys.length) continue;
            // Stored before the caller clears its own flags or moves its cursor.
            await dbGrantDirtyAdd(id, keys);
            for (const k of keys) grant.dirty.add(k);
        }
        return true;
    } catch (e) {
        console.error("[grants] flag failed:", reasonOf(e));
        return false;
    }
}

interface Built {
    key: string;
    record: GrantRecordPush;
    /** False once the value changed after it was sealed: the key stays flagged. */
    unchanged: () => boolean;
}

/** The record for one flagged key; null when there is nothing to send for it. */
function build(grant: Grant, key: string): Built | null {
    if (!source) return null;
    const src = source;
    const { scope } = grant.owner;
    if (key === TAXONOMY_KEY) {
        const t = src.taxonomy();
        return { key, record: taxonomyRecord(grant.keys, t.activities, t.updatedAt), unchanged: () => src.taxonomy().updatedAt === t.updatedAt };
    }
    const id = key.slice(2);
    if (key === entryKey(id)) {
        const e = src.entry(id);
        const record = e && entryRecord(grant.keys, scope, e);
        return record ? { key, record, unchanged: () => src.entry(id) === e } : null;
    }
    if (key === noteKey(id)) {
        const n = src.note(id);
        const record = n && noteRecord(grant.keys, scope, id, n);
        return record ? { key, record, unchanged: () => src.note(id) === n } : null;
    }
    return null;
}

async function sendGrant(id: string, grant: Grant): Promise<void> {
    const at = epoch;
    const keys = [...grant.dirty];
    for (let i = 0; i < keys.length; i += BATCH) {
        if (at !== epoch || grants.get(id) !== grant) return;
        grant.progress = { done: i, total: keys.length };
        emit();
        await tick();
        const done: string[] = [];
        // A refusal is final (the server judged the record itself), unlike a
        // failed request, which throws and leaves every key queued.
        const refused: { key: string; reason: string }[] = [];
        const batch: Built[] = [];
        const refuse = (b: Built, reason: string) => {
            console.error(`[grants] record refused, dropped: ${b.record.recordId}, ${reason}`);
            refused.push({ key: b.key, reason });
        };
        for (const key of keys.slice(i, i + BATCH)) {
            const built = build(grant, key);
            if (!built) done.push(key);
            else if (built.record.ciphertext.length > CIPHERTEXT_MAX) refuse(built, "too_large");
            else batch.push(built);
        }
        if (batch.length) {
            const res = await trpc.grants.push.mutate({ grantId: id, records: batch.map((b) => b.record) });
            const results = new Map(res.results.map((r) => [r.recordId, r]));
            for (const b of batch) {
                const result = results.get(b.record.recordId);
                // Changed since it was sealed: the new value is still to be sent.
                if (!result || !b.unchanged()) continue;
                if (result.accepted) done.push(b.key);
                else refuse(b, ("reason" in result && result.reason) || "refused");
            }
        }
        if (at !== epoch) return;
        for (const key of done) {
            grant.dirty.delete(key);
            grant.refused.delete(key);
        }
        for (const { key, reason } of refused) {
            grant.dirty.delete(key);
            grant.refused.delete(key);
            grant.refused.set(key, reason);
        }
        await dbGrantSettle(id, done, refused);
    }
}

/** The history is all accepted or refused for good: tell the server, so no other
 *  device sends it. */
async function complete(id: string, grant: Grant): Promise<void> {
    if (!grant.row.backfillComplete) {
        await trpc.grants.backfillComplete.mutate({ grantId: id });
        grant.row = { ...grant.row, backfillComplete: true };
    }
    grant.sending = false;
    if (grants.get(id) === grant) await dbGrantPut(stored(grant));
}

let sendChain: Promise<void> = Promise.resolve();
/** Send every flagged change. Never throws: a failure is logged and shown on the
 *  app's row, and the keys stay flagged for the next run. */
export function flushGrants(): Promise<void> {
    sendChain = sendChain.then(async () => {
        try {
            if (!getDEK()) return;
            await load();
            const pending = (g: Grant) => g.dirty.size > 0 || g.sending;
            if (![...grants.values()].some(pending)) return;
            await source?.load();
            for (const [id, grant] of [...grants]) {
                if (!pending(grant)) continue;
                try {
                    await sendGrant(id, grant);
                    if (grant.sending && !grant.dirty.size) await complete(id, grant);
                    grant.error = null;
                } catch (e) {
                    // Removed on another device: the refreshed list drops it.
                    if ((e as { data?: { code?: string } }).data?.code === "NOT_FOUND") await refreshGrants();
                    console.error(`[grants] send failed for ${id}:`, reasonOf(e));
                    grant.error = reasonOf(e);
                }
                grant.progress = null;
                emit();
            }
        } catch (e) {
            console.error("[grants] send failed:", reasonOf(e));
        }
    });
    return sendChain;
}

/** Create the grant and return the grant code (shown once). The history goes out
 *  with the next full sync. */
export function addApp(connectCode: string, scope: GrantScope): Promise<string> {
    return withList(async () => {
        await load();
        const dek = getDEK();
        if (!dek) throw new Error("Locked: no decryption key");
        const made = newGrant(connectCode, scope, Date.now());
        const ownerBlob = sealJson(dek, made.owner);
        const { grantId } = await trpc.grants.create.mutate({ ...made.server, ownerBlob });
        const row: ServerRow = { id: grantId, ownerBlob, createdAt: made.owner.createdAt, lastPullAt: null, backfillComplete: false };
        const grant = openGrant(dek, row, { ...fresh, backfill: true });
        grants.set(grantId, grant);
        await dbGrantPut(stored(grant));
        emit();
        return grantString(grantId, made.token, made.fingerprint);
    });
}

export function removeApp(id: string): Promise<void> {
    return withList(async () => {
        await trpc.grants.revoke.mutate({ grantId: id });
        grants.delete(id);
        await dbGrantDrop(id);
        emit();
    });
}

/** Forget the previous account (the tables are wiped with the rest of the store). */
export function resetGrants(): void {
    epoch++;
    grants = new Map();
    loading = null;
    emit();
}

export function getApps(): ConnectedApp[] {
    return [...grants.values()]
        .sort((a, b) => a.row.createdAt - b.row.createdAt)
        .map((g) => ({
            id: g.row.id, name: g.owner.name, scope: g.owner.scope, lastPullAt: g.row.lastPullAt,
            complete: g.row.backfillComplete, progress: g.progress, error: g.error,
            refused: g.refused.size
                ? { count: g.refused.size, reason: [...g.refused.values()][g.refused.size - 1].replace(/_/g, " ") }
                : null,
        }));
}

export function useApps(): ConnectedApp[] {
    const [apps, setApps] = useState(getApps);
    useEffect(() => {
        const update = () => setApps(getApps());
        listeners.add(update);
        update();
        return () => void listeners.delete(update);
    }, []);
    return apps;
}
