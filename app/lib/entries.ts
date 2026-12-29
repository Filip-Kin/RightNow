// Local-first encrypted entry store. Holds the decrypted entries on-device (so
// the catch-up flow and any history render instantly and offline), encrypts on
// the way out, and syncs with the server via entries.push / entries.pull.
//
// The server only ever sees opaque cells. Each entry's payload (incl. date+hour)
// is encrypted; the cell_id is an HMAC, so a fresh device pulls everything and
// rebuilds this store by decrypting.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import { trpc } from "./trpc";
import { getDEK, isAuthError, markSessionExpired } from "./auth";
import { useDate } from "./time";
import {
    cellId, configCellId, noteCellId, openCell, sealEntry, sealNote,
    type EntryPayload, type NotePayload,
} from "./crypto";
import {
    applyPulledConfig, getActivities, loadTaxonomy, markTaxonomyClean,
    subscribeTaxonomy, taxonomyDirty, taxonomySealedRecord, taxonomyUpdatedAt,
} from "./activities";
import { dbLoadAll, dbFlush, dbClearAll, dbFirstPull, dbSetFirstPull, type DbEntry, type DbNote } from "./entryDb";
import { markFilled, markFilledMany, clearFilled, trimFilled } from "./filledHours";
import { getConfig } from "./config";
import {
    backfillGrants, dueBackfills, flagGrantChanges, flagKnownGrants, flushGrants, refreshGrants,
    registerGrantSource, resetGrants,
} from "./grantStore";
import type { Change } from "./grants";
import { CIPHERTEXT_MAX } from "./recordLimit";

export interface LocalEntry {
    date: string; // "YYYY-M-D"
    hour: number; // 0-23
    activity: number | null;
    feeling: number | null;
    source: "manual" | "health" | "transit";
    updatedAt: number; // epoch ms, logical clock for LWW
    deleted: boolean;
}

export interface LocalNote {
    text: string;
    updatedAt: number; // epoch ms, logical clock for LWW
}

// Legacy AsyncStorage keys (pre-SQLite). Removed on first load to reclaim space;
// the data is re-pulled from the server into SQLite.
const LEGACY_KEYS = ["rn_entries", "rn_notes", "rn_cursor"];
const HOUR_MS = 60 * 60 * 1000;

let store: Record<string, LocalEntry> = {}; // cellId -> entry
let notes: Record<string, LocalNote> = {}; // date "YYYY-M-D" -> note
let cursor = 0; // server receivedAt cursor (ms) for incremental pull
let cursorId = ""; // tie-breaker id for the keyset cursor (rows can share a received_at)
// Un-pushed local changes. Stored as the `dirty` column of each row, written by the
// same persist() as the row itself and rebuilt by loadStore(), so they survive the
// process ending before a push succeeds.
const dirty = new Set<string>(); // entry cellIds with un-pushed local changes
const noteDirty = new Set<string>(); // dates with un-pushed note changes
// Disk-write queues, drained by persist(). Separate from `dirty`/`noteDirty`: a
// pulled server change must be written to disk even though it isn't "dirty" to
// push back.
const diskEntries = new Set<string>(); // cellIds whose row needs (re)writing
const diskNotes = new Set<string>(); // dates whose note row needs writing/deleting
let diskCursor = false; // cursor changed and needs writing
let loaded = false;
// Bumped by clearStore: a push started for the previous account stops.
let storeEpoch = 0;

const listeners = new Set<() => void>();
function emit() {
    for (const l of listeners) l();
}

export function subscribeEntries(fn: () => void): () => void {
    listeners.add(fn);
    return () => void listeners.delete(fn);
}

/** Flush queued row changes to SQLite. Flushes run one at a time: they share one
 *  connection, and overlapping transactions would roll each other back. */
let persistChain: Promise<void> = Promise.resolve();
function persist(): Promise<void> {
    const run = persistChain.then(flushDisk);
    persistChain = run.catch(() => {/* the caller gets the error */});
    return run;
}

/** Drains the disk queues; reads each row's current state from the in-memory store
 *  so we always write the latest value. A failed write goes back on the queue. */
async function flushDisk() {
    if (!diskEntries.size && !diskNotes.size && !diskCursor) return;
    const eids = [...diskEntries]; diskEntries.clear();
    const ndates = [...diskNotes]; diskNotes.clear();
    const cflag = diskCursor; diskCursor = false;

    const entries: DbEntry[] = [];
    for (const id of eids) {
        const e = store[id];
        if (e) entries.push({ cellId: id, date: e.date, hour: e.hour, activity: e.activity, feeling: e.feeling, source: e.source, updatedAt: e.updatedAt, deleted: e.deleted, dirty: dirty.has(id) });
    }
    const noteUpserts: DbNote[] = [];
    const noteDeletes: string[] = [];
    for (const d of ndates) {
        const n = notes[d];
        if (n) noteUpserts.push({ date: d, text: n.text, updatedAt: n.updatedAt, dirty: noteDirty.has(d) });
        else noteDeletes.push(d);
    }
    try {
        await dbFlush({ entries, notes: noteUpserts, deleteNotes: noteDeletes, cursor: cflag ? cursor : null, cursorId: cflag ? cursorId : null });
    } catch (e) {
        for (const id of eids) diskEntries.add(id);
        for (const d of ndates) diskNotes.add(d);
        if (cflag) diskCursor = true;
        throw e;
    }
}

// Concurrent callers share one load, so a second load can't replace the store
// under a caller that has already written to it.
let loading: Promise<void> | null = null;
export function loadStore(): Promise<void> {
    if (loaded) return Promise.resolve();
    loading ??= readStore().finally(() => { loading = null; });
    return loading;
}

async function readStore(): Promise<void> {
    // Drop the old oversized AsyncStorage blobs (safe even when unreadable -
    // removeItem deletes by key without reading the value).
    AsyncStorage.multiRemove(LEGACY_KEYS).catch(() => {});
    try {
        const [all] = await Promise.all([dbLoadAll(), loadTaxonomy()]);
        store = {};
        for (const e of all.entries) {
            store[e.cellId] = { date: e.date, hour: e.hour, activity: e.activity, feeling: e.feeling, source: e.source as LocalEntry["source"], updatedAt: e.updatedAt, deleted: e.deleted };
            if (e.dirty) dirty.add(e.cellId);
        }
        notes = {};
        for (const n of all.notes) {
            notes[n.date] = { text: n.text, updatedAt: n.updatedAt };
            if (n.dirty) noteDirty.add(n.date);
        }
        cursor = all.cursor;
        cursorId = all.cursorId;
    } catch (e) {
        // Don't hang the app if the DB can't open (e.g. a misconfigured web build);
        // start empty - sync will try to repopulate from the server. Log the real
        // cause so a systemic DB failure is diagnosable instead of silently empty.
        // eslint-disable-next-line no-console
        console.error("[entries] DB load failed, starting empty:", e);
        store = {};
        notes = {};
        cursor = 0;
        cursorId = "";
    }
    loaded = true;
    emit();
}

/** Clear local state (on logout). */
export async function clearStore(): Promise<void> {
    store = {};
    notes = {};
    cursor = 0;
    cursorId = "";
    dirty.clear();
    noteDirty.clear();
    diskEntries.clear();
    diskNotes.clear();
    diskCursor = false;
    loaded = false;
    storeEpoch++;
    resetGrants();
    await persistChain; // an in-flight flush must not land after the wipe
    await dbClearAll();
    emit();
}

export function dateKey(d: Date): string {
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function getEntry(date: string, hour: number): LocalEntry | undefined {
    const dek = getDEK();
    if (!dek) return undefined;
    const e = store[cellId(dek, date, hour)];
    return e && !e.deleted ? e : undefined;
}

/** Whether an hour counts as logged for catch-up purposes: it has a cell with an
 *  activity OR a feeling. A cleared cell (both null) is treated as still unlogged,
 *  so clearing an hour re-surfaces it in the "to log" count. */
export function isHourLogged(date: string, hour: number): boolean {
    const e = getEntry(date, hour);
    return !!e && (e.activity !== null || e.feeling !== null);
}

/** All non-deleted entries currently in the local store (decrypted). */
export function getAllEntries(): LocalEntry[] {
    const out: LocalEntry[] = [];
    for (const id in store) {
        const e = store[id];
        if (!e.deleted) out.push(e);
    }
    return out;
}

/** Reactive view of every non-deleted entry; re-renders when the store changes. */
export function useEntries(): LocalEntry[] {
    const [entries, setEntries] = useState<LocalEntry[]>(getAllEntries);
    useEffect(() => {
        loadStore();
        return subscribeEntries(() => setEntries(getAllEntries()));
    }, []);
    return entries;
}

// #region per-day notes
export function getNote(date: string): string | undefined {
    const n = notes[date];
    return n && n.text ? n.text : undefined;
}

/** Map of date -> note text (only non-empty notes), for the grid. */
export function getNotes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const d in notes) if (notes[d].text) out[d] = notes[d].text;
    return out;
}

/** Set (or clear, when text is empty) a day's note, then push it (debounced). */
export async function setNote(date: string, text: string): Promise<void> {
    notes[date] = { text, updatedAt: Date.now() };
    noteDirty.add(date);
    diskNotes.add(date);
    emit();
    await persist();
    schedulePush();
}

/** Reactive map of date -> note text; re-renders when notes change. */
export function useNotes(): Record<string, string> {
    const [v, setV] = useState<Record<string, string>>(getNotes);
    useEffect(() => {
        loadStore();
        return subscribeEntries(() => setV(getNotes()));
    }, []);
    return v;
}
// #endregion

// The "what hours still need filling" decision lives in lib/filledHours now (shared
// plaintext ledger used by the app, the native overlay, and the watch). Seed it from
// the decrypted store with seedFilledFromStore() above.

/** Whether the local store has finished its initial load (vs. still empty). */
export function getStoreLoaded(): boolean {
    return loaded;
}

/** Reactive store-loaded flag, so callers can tell "loading" from "nothing here". */
export function useStoreLoaded(): boolean {
    const [v, setV] = useState(loaded);
    useEffect(() => {
        loadStore();
        return subscribeEntries(() => setV(getStoreLoaded()));
    }, []);
    return v;
}

/** Record (or overwrite) one hour's entry, then push it (debounced). Optimistic. */
export async function setEntry(
    date: string,
    hour: number,
    activity: number | null,
    feeling: number | null,
    source: "manual" | "health" = "manual",
): Promise<void> {
    const dek = getDEK();
    if (!dek) throw new Error("Locked: no decryption key");
    const id = cellId(dek, date, hour);
    store[id] = { date, hour, activity, feeling, source, updatedAt: Date.now(), deleted: false };
    dirty.add(id);
    diskEntries.add(id);
    // Keep the shared "what to ask" ledger in step: a real entry marks the hour
    // filled; blanking it to nothing re-surfaces it. (Mirrors isHourLogged.)
    if (activity !== null || feeling !== null) markFilled(date, hour);
    else clearFilled(date, hour);
    emit();
    await persist();
    schedulePush();
}

/**
 * Union every hour the store knows is logged within the last `windowHours` into the
 * shared filled-ledger. Seeds a fresh device / picks up hours logged on another
 * device or the web (after a pull) so the overlay + watch stop asking for them.
 * Union-only - never clears - so it can't un-fill an hour a store glitch hides.
 * No-op without the DEK (can't read the store). Returns true if it ran with a key.
 */
export function seedFilledFromStore(now: number = Date.now(), windowHours = 25): boolean {
    if (!getDEK()) return false;
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    for (let i = 1; i <= windowHours; i++) {
        const t = new Date(hourStart.getTime() - i * HOUR_MS);
        const date = `${t.getFullYear()}-${t.getMonth() + 1}-${t.getDate()}`;
        if (isHourLogged(date, t.getHours())) markFilled(date, t.getHours());
    }
    return true;
}

/**
 * Auto-fill the given hours with the Sleep activity from a Health read. Only
 * touches hours with no logged data - a manual entry (or any non-health entry)
 * is left alone. Prior health fills are re-labelled if the sleep activity index
 * changed. updatedAt is the slot's real time (or just past the cell it replaces)
 * so a later manual edit always wins LWW. Returns the number of cells changed.
 */
export async function fillHealthSleep(
  slots: { date: string; hour: number }[],
  activityIndex: number,
): Promise<number> {
  const dek = getDEK();
  if (!dek) throw new Error("Locked: no decryption key");
  await loadStore();
  let changed = 0;
  for (const { date, hour } of slots) {
    const id = cellId(dek, date, hour);
    const prev = store[id];
    // Never overwrite a manual entry; skip a health fill that's already correct.
    if (prev && !prev.deleted && prev.source !== "health") continue;
    if (prev && !prev.deleted && prev.source === "health" && prev.activity === activityIndex) continue;
    store[id] = {
      date, hour, activity: activityIndex, feeling: null,
      source: "health", updatedAt: stampAfter(slotMs(date, hour), prev), deleted: false,
    };
    dirty.add(id);
    diskEntries.add(id);
    markFilled(date, hour);
    changed++;
  }
  if (changed) {
    emit();
    await persist();
    schedulePush();
  }
  return changed;
}

/**
 * Write resampled travel-transit cells into the grid. Like fillHealthSleep, this
 * NEVER overwrites a manual (or any non-transit) entry - so a westbound flight
 * can't clobber the origin-timezone day it overlaps - and uses the slot's real
 * time as updatedAt so a later manual edit always wins LWW. A prior transit cell
 * at the same slot is replaced (re-resampling on resolution, or re-logging an
 * hour in flight). Returns cells written.
 */
export async function fillTransit(
  cells: { date: string; hour: number; activity: number | null; feeling: number | null }[],
): Promise<number> {
  const dek = getDEK();
  if (!dek) throw new Error("Locked: no decryption key");
  await loadStore();
  let changed = 0;
  for (const { date, hour, activity, feeling } of cells) {
    const id = cellId(dek, date, hour);
    const prev = store[id];
    if (prev && !prev.deleted && prev.source !== "transit") continue; // never clobber manual/health
    if (prev && !prev.deleted && prev.activity === activity && prev.feeling === feeling) continue;
    store[id] = { date, hour, activity, feeling, source: "transit", updatedAt: stampAfter(slotMs(date, hour), prev), deleted: false };
    dirty.add(id);
    diskEntries.add(id);
    if (activity !== null || feeling !== null) markFilled(date, hour);
    changed++;
  }
  if (changed) {
    emit();
    await persist();
    schedulePush();
  }
  return changed;
}

/** Delete the transit cells in the given slots (used when re-resolving a trip so a
 *  prior over-long resample doesn't leave stray Transition tails). Manual/health
 *  cells are never touched. */
export async function clearTransit(slots: { date: string; hour: number }[]): Promise<number> {
  const dek = getDEK();
  if (!dek) throw new Error("Locked: no decryption key");
  await loadStore();
  let changed = 0;
  for (const { date, hour } of slots) {
    const id = cellId(dek, date, hour);
    const prev = store[id];
    if (!prev || prev.deleted || prev.source !== "transit") continue;
    store[id] = { ...prev, activity: null, feeling: null, deleted: true, updatedAt: Date.now() };
    dirty.add(id);
    diskEntries.add(id);
    clearFilled(date, hour);
    changed++;
  }
  if (changed) {
    emit();
    await persist();
    schedulePush();
  }
  return changed;
}

function slotMs(date: string, hour: number): number {
    const [y, mo, d] = date.split("-").map(Number);
    return new Date(y, mo - 1, d, hour, 0, 0, 0).getTime();
}

/** updatedAt for a backfilled write: the slot's time, but strictly after whatever
 *  it replaces. The server only accepts a strictly newer record. */
function stampAfter(slot: number, prev: { updatedAt: number } | undefined): number {
    return prev ? Math.max(slot, prev.updatedAt + 1) : slot;
}

/** Local-time epoch ms for a (date "YYYY-M-D", hour) slot start. Exported for the
 *  timezone module's span math (it must reason in the same local clock as slots). */
export function slotMsOf(date: string, hour: number): number {
    return slotMs(date, hour);
}

/** Read the (activity, feeling) for an hour as a transit segment cell, or null if
 *  unlogged. Used to reconstruct the transit segment on "I just arrived". */
export function transitCellAt(date: string, hour: number): { activity: number | null; feeling: number | null } | null {
    const e = getEntry(date, hour);
    if (!e || (e.activity === null && e.feeling === null)) return null;
    return { activity: e.activity, feeling: e.feeling };
}

/** All current transit-source cells, in lived order (by slot start). These ARE the
 *  in-flight buffer: source "transit" entries are visible on the grid + synced, and
 *  this reads them back as the segment to resample at resolution. */
export function getTransitCells(): { date: string; hour: number; activity: number | null; feeling: number | null }[] {
    const out: { date: string; hour: number; activity: number | null; feeling: number | null }[] = [];
    for (const id in store) {
        const e = store[id];
        if (!e.deleted && e.source === "transit") out.push({ date: e.date, hour: e.hour, activity: e.activity, feeling: e.feeling });
    }
    return out.sort((a, b) => slotMs(a.date, a.hour) - slotMs(b.date, b.hour));
}

/** Log one hour during an active trip: written as a "transit" cell (so it's the
 *  resample buffer) and NEVER over a manual/health entry (protects origin data a
 *  westbound flight overlaps). Visible on the grid + synced like any cell. */
export async function setTransitEntry(date: string, hour: number, activity: number | null, feeling: number | null): Promise<void> {
    await fillTransit([{ date, hour, activity, feeling }]);
}

// Yield to the event loop every this many cells in a bulk import, so a restore of
// tens of thousands of cells keeps the UI (and its progress bar) alive between
// batches instead of blocking the JS thread for the whole HMAC loop.
const IMPORT_YIELD = 500;

/**
 * Bulk import (one metric per call). Merges with any existing cell so importing
 * activity then feeling for the same hour keeps both. `updatedAt` is the slot's
 * real time, so a genuine later manual edit always wins last-write-wins (import
 * never clobbers newer data, locally or on the server). A cell whose merged value
 * and source already match the store is left alone: no disk write, no push, so
 * restoring a backup over the same data uploads nothing. `source` defaults to
 * "manual" (CSV import); a backup restore passes each entry's own source.
 * `onProgress(done,total)` reports the loop for a progress bar. Returns items seen.
 *
 * `fillMissing` (backup restore) never replaces a value the cell already has:
 * activity and feeling are each filled only when empty, whatever the timestamps
 * say. No feeling is added to an activity in `skipFeeling`. Returns cells changed.
 */
export async function importEntries(
    items: { date: string; hour: number; activity?: number | null; feeling?: number | null; source?: LocalEntry["source"] }[],
    onProgress?: (done: number, total: number) => void,
    fillMissing?: { skipFeeling: ReadonlySet<number> },
): Promise<number> {
    const dek = getDEK();
    if (!dek) throw new Error("Locked: no decryption key");
    await loadStore();
    const total = items.length;
    const filledSlots: { date: string; hour: number }[] = [];
    let changed = 0;
    onProgress?.(0, total);
    for (let i = 0; i < total; i++) {
        if (i > 0 && i % IMPORT_YIELD === 0) {
            onProgress?.(i, total);
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        const it = items[i];
        const id = cellId(dek, it.date, it.hour);
        const prev = store[id];
        let activity = it.activity !== undefined ? it.activity : (prev?.activity ?? null);
        let feeling = it.feeling !== undefined ? it.feeling : (prev?.feeling ?? null);
        let source = it.source ?? "manual";
        if (fillMissing && prev && !prev.deleted) {
            activity = prev.activity ?? it.activity ?? null;
            const skips = activity !== null && fillMissing.skipFeeling.has(activity);
            feeling = prev.feeling ?? (skips ? null : it.feeling ?? null);
            if (activity === prev.activity && feeling === prev.feeling) continue;
            if (prev.activity !== null || prev.feeling !== null) source = prev.source;
        }
        if (activity !== null || feeling !== null) filledSlots.push({ date: it.date, hour: it.hour });
        if (prev && !prev.deleted && prev.activity === activity && prev.feeling === feeling && prev.source === source) continue;
        const updatedAt = stampAfter(slotMs(it.date, it.hour), prev);
        store[id] = { date: it.date, hour: it.hour, activity, feeling, source, updatedAt, deleted: false };
        dirty.add(id);
        diskEntries.add(id);
        changed++;
    }
    onProgress?.(total, total);
    // One ledger write for the whole batch (a markFilled per cell is O(n^2)).
    markFilledMany(filledSlots);
    if (changed) {
        emit();
        await persist();
        schedulePush();
    }
    return fillMissing ? changed : total;
}

/** Bulk import day notes (CSV import, backup restore). Day-real-time updatedAt so
 *  manual edits win. `fillMissing` keeps every existing note and returns the
 *  number added. */
export async function importNotes(items: { date: string; note: string }[], fillMissing = false): Promise<number> {
    const dek = getDEK();
    if (!dek) throw new Error("Locked: no decryption key");
    await loadStore();
    let n = 0;
    let changed = 0;
    for (const it of items) {
        if (!it.note) continue;
        n++;
        const prev = notes[it.date];
        if (prev && (prev.text === it.note || (fillMissing && prev.text))) continue;
        notes[it.date] = { text: it.note, updatedAt: stampAfter(slotMs(it.date, 0), prev) };
        noteDirty.add(it.date);
        diskNotes.add(it.date);
        changed++;
    }
    if (changed) {
        emit();
        await persist();
        schedulePush();
    }
    return fillMissing ? changed : n;
}

/** Chronological compare of two "YYYY-M-D" date strings (numeric per field). */
function cmpDate(a: string, b: string): number {
    const [ay, am, ad] = a.split("-").map(Number);
    const [by, bm, bd] = b.split("-").map(Number);
    return ay - by || am - bm || ad - bd;
}

/** How many non-deleted entries + notes fall within [start, end] (inclusive, "YYYY-M-D"). */
export function countInRange(start: string, end: string): number {
    let n = 0;
    for (const id in store) {
        const e = store[id];
        if (!e.deleted && cmpDate(e.date, start) >= 0 && cmpDate(e.date, end) <= 0) n++;
    }
    for (const d in notes) {
        if (notes[d].text && cmpDate(d, start) >= 0 && cmpDate(d, end) <= 0) n++;
    }
    return n;
}

/** Delete (tombstone) every entry and note whose date is within [start, end] inclusive.
 *  Pushed with deleted=true (LWW) so other devices delete them too. Returns the count. */
export async function deleteRange(start: string, end: string): Promise<number> {
    const dek = getDEK();
    if (!dek) throw new Error("Locked: no decryption key");
    await loadStore();
    const now = Date.now();
    let n = 0;
    for (const id in store) {
        const e = store[id];
        if (e.deleted) continue;
        if (cmpDate(e.date, start) >= 0 && cmpDate(e.date, end) <= 0) {
            store[id] = { ...e, deleted: true, updatedAt: now };
            dirty.add(id);
            diskEntries.add(id);
            n++;
        }
    }
    for (const d in notes) {
        if (notes[d].text && cmpDate(d, start) >= 0 && cmpDate(d, end) <= 0) {
            notes[d] = { text: "", updatedAt: now }; // empty text = deleted note (pushed as deleted)
            noteDirty.add(d);
            diskNotes.add(d);
            n++;
        }
    }
    if (n) {
        emit();
        await persist();
        schedulePush();
    }
    return n;
}

let pushTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePush() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
        pushTimer = null;
        void flushPending();
    }, 400);
}

/** Push everything flagged now. Background callers await this, because the process
 *  can end before the debounce fires. Never throws: a failed record stays flagged
 *  and goes with the next sync, app start or background run. */
export async function flushPending(): Promise<void> {
    try {
        await push();
    } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[entries] push failed:", e);
    }
}

// Editing custom activities marks the taxonomy dirty; push it on the same debounce.
subscribeTaxonomy(() => {
    if (taxonomyDirty()) schedulePush();
});

// The server caps each push at 500 records, so a large import (years of hourly
// cells) must go up in batches - sending them all at once was silently rejected.
const PUSH_CHUNK = 500;
let pushChain: Promise<void> = Promise.resolve();

interface PushRecord { cellId: string; ciphertext: string; nonce: string; deleted: boolean; updatedAt: number }

/**
 * Push dirty cells (+ dirty notes + the taxonomy config cell) in <=500-record
 * batches; a record's dirty flag clears (in memory and on disk) only once the
 * server accepts it, so a failed batch or a refused record stays flagged and goes
 * again with a later push. LWW on updatedAt
 * server-side. `onProgress(sent,total)` lets a restore show a progress bar. Calls
 * run one after another, so each one covers everything flagged when it was made.
 */
export function push(onProgress?: (sent: number, total: number) => void): Promise<void> {
    // Connected apps get their copies after the account's own cells are safe; a
    // long backfill there does not hold up the next cell push.
    return pushCells(onProgress).then(flushGrants);
}

function pushCells(onProgress?: (sent: number, total: number) => void): Promise<void> {
    const run = pushChain.then(() => pushDirty(onProgress));
    pushChain = run.catch(() => {/* the caller gets the error */});
    return run;
}

async function pushDirty(onProgress?: (sent: number, total: number) => void): Promise<void> {
    const dek = getDEK();
    if (!dek) return;
    await loadStore();
    // Defer the (CPU-heavy) sealing to the chunk loop so a big push doesn't freeze
    // the JS thread up front: each chunk is sealed right before it's uploaded, and
    // we yield between chunks so the progress bar repaints.
    // `clear` leaves the flag set if the record changed while its batch was in
    // flight (every write replaces the object), so the new value is sent too.
    type Sealer = () => { record: PushRecord; clear: () => void };
    const sealers: Sealer[] = [];
    const ids = [...dirty].filter((id) => store[id]);
    const dates = [...noteDirty].filter((d) => notes[d]);
    const taxonomy = taxonomyDirty();
    // Connected apps are flagged for the same changes before any flag clears
    // here. If their list is unknown, everything stays flagged for a later push.
    const changes: Change[] = [
        ...ids.map((cellId) => ({ kind: "entry" as const, cellId, date: store[cellId].date })),
        ...dates.map((date) => ({ kind: "note" as const, date })),
        ...(taxonomy ? [{ kind: "taxonomy" as const }] : []),
    ];
    const epoch = storeEpoch;
    const flagged = !changes.length || (await flagGrantChanges(changes));
    if (epoch !== storeEpoch) return; // signed out while the list was fetched
    for (const id of ids) {
        sealers.push(() => {
            const e = store[id];
            const sealed = sealEntry(dek, { date: e.date, hour: e.hour, activity: e.activity, feeling: e.feeling, source: e.source });
            const clear = () => { if (flagged && store[id] === e) { dirty.delete(id); diskEntries.add(id); } };
            return { record: { cellId: id, ciphertext: sealed.ciphertext, nonce: sealed.nonce, deleted: e.deleted, updatedAt: e.updatedAt }, clear };
        });
    }
    for (const d of dates) {
        sealers.push(() => {
            const n = notes[d];
            const sealed = sealNote(dek, { date: d, note: n.text });
            const clear = () => { if (flagged && notes[d] === n) { noteDirty.delete(d); diskNotes.add(d); } };
            return { record: { cellId: noteCellId(dek, d), ciphertext: sealed.ciphertext, nonce: sealed.nonce, deleted: !n.text, updatedAt: n.updatedAt }, clear };
        });
    }
    if (taxonomy) {
        sealers.push(() => {
            const record = taxonomySealedRecord(dek);
            return { record, clear: () => { if (flagged) markTaxonomyClean(record.updatedAt); } };
        });
    }
    const total = sealers.length;
    if (total === 0) return;

    onProgress?.(0, total);
    for (let i = 0; i < total; i += PUSH_CHUNK) {
        const slice = sealers.slice(i, i + PUSH_CHUNK).map((seal) => seal()).filter(({ record }) => {
            if (record.ciphertext.length <= CIPHERTEXT_MAX) return true;
            // The server would refuse the whole batch. It stays flagged.
            // eslint-disable-next-line no-console
            console.error(`[entries] record too large to sync: cell ${record.cellId}, ${record.ciphertext.length} > ${CIPHERTEXT_MAX}`);
            return false;
        });
        const res = slice.length ? await trpc.entries.push.mutate({ records: slice.map((x) => x.record) }) : undefined;
        // A server from before per-record results sends none: all accepted.
        const results = res?.results;
        for (const r of results ?? []) {
            // eslint-disable-next-line no-console
            if (!r.accepted) console.error(`[entries] record refused: cell ${r.cellId}, ${r.reason}`);
        }
        const accepted = results && new Set(results.filter((r) => r.accepted).map((r) => r.cellId));
        for (const x of slice) if (!accepted || accepted.has(x.record.cellId)) x.clear();
        await persist();
        onProgress?.(Math.min(i + PUSH_CHUNK, total), total);
        if (i + PUSH_CHUNK < total) await new Promise((resolve) => setTimeout(resolve, 0));
    }
}

// #region sync status (surfaced in Settings + drives the sync-failure notification)
export type SyncStatus = "idle" | "syncing" | "ok" | "offline" | "error";
let syncStatus: SyncStatus = "idle";
let lastSyncAt = 0;
const syncListeners = new Set<() => void>();
let onSyncStatusChange: ((s: SyncStatus) => void) | null = null;

function setSyncStatus(s: SyncStatus) {
    syncStatus = s;
    if (s === "ok") lastSyncAt = Date.now();
    for (const l of syncListeners) l();
    onSyncStatusChange?.(s);
}

export function getSyncStatus(): { status: SyncStatus; lastSyncAt: number } {
    return { status: syncStatus, lastSyncAt };
}
export function subscribeSyncStatus(fn: () => void): () => void {
    syncListeners.add(fn);
    return () => void syncListeners.delete(fn);
}
/** Reactive sync status for the Settings indicator. */
export function useSyncStatus(): { status: SyncStatus; lastSyncAt: number } {
    const [v, setV] = useState(getSyncStatus);
    useEffect(() => subscribeSyncStatus(() => setV(getSyncStatus())), []);
    return v;
}
/** notification.ts registers here (callback avoids a circular import). */
export function setSyncStatusListener(fn: (s: SyncStatus) => void) {
    onSyncStatusChange = fn;
}

// Live progress of the current sync, so the setup screen, the Settings bar, and the
// initial-sync gate all read one source instead of threading callbacks. null = idle.
export interface SyncProgress { done: number; total: number; phase: "push" | "pull"; }
let syncProgress: SyncProgress | null = null;
function setSyncProgress(p: SyncProgress | null) {
    syncProgress = p;
    for (const l of syncListeners) l(); // shares the sync-status listener set
}
export function getSyncProgress(): SyncProgress | null { return syncProgress; }
/** Reactive sync progress (re-renders on the same channel as useSyncStatus). */
export function useSyncProgress(): SyncProgress | null {
    const [v, setV] = useState(getSyncProgress);
    useEffect(() => subscribeSyncStatus(() => setV(getSyncProgress())), []);
    return v;
}

// "error" = the server is reachable but rejecting us (e.g. invalid session) - a real
// problem to surface. "offline" = no connectivity - stay quiet, it'll retry.
function classifySyncError(e: unknown): SyncStatus {
    if (typeof navigator !== "undefined" && (navigator as { onLine?: boolean }).onLine === false) return "offline";
    const httpStatus = (e as { data?: { httpStatus?: number } })?.data?.httpStatus;
    if (httpStatus === 401 || httpStatus === 403) return "error";
    const msg = String((e as { message?: string })?.message ?? "");
    if (/fetch|network|failed to fetch|timeout|econn/i.test(msg)) return "offline";
    return "error";
}
// #endregion

/** Push local changes, pull remote changes (LWW merge). Never throws; updates sync
 *  status. `onProgress(done,total)` reports the pull+decrypt phase (the slow part on
 *  a fresh device) so a sign-in screen can show a download bar. */
// Coalesce concurrent callers so a sign-in that mounts several screens (index then
// setup, etc.) downloads the data ONCE, not once per screen. Extra callers get the
// in-flight promise; their onProgress is ignored (the first caller drives the bar).
let syncInFlight: Promise<void> | null = null;
export function sync(onProgress?: (done: number, total: number, phase?: "push" | "pull") => void): Promise<void> {
    if (syncInFlight) return syncInFlight;
    syncInFlight = runSync(onProgress).finally(() => { syncInFlight = null; });
    return syncInFlight;
}
async function runSync(onProgress?: (done: number, total: number, phase?: "push" | "pull") => void): Promise<void> {
    const dek = getDEK();
    if (!dek) return;
    // Fan progress out to both the legacy callback and the shared store.
    const report = (done: number, total: number, phase: "push" | "pull") => {
        setSyncProgress({ done, total, phase });
        onProgress?.(done, total, phase);
    };
    setSyncStatus("syncing");
    try {
    await loadStore();
    // eslint-disable-next-line no-console
    if (__DEV__) console.warn(`[sync] start cursor=${cursor} storeSize=${Object.keys(store).length} dirty=${dirty.size}`);
    // The first download of an account brings nothing new to a connected app
    // (its history is sent by dueBackfills), so it is not forwarded to them.
    const firstPull = await dbFirstPull().catch((e) => {
        console.error("[grants] first pull state unread:", e);
        return "pending" as const;
    });
    const initial = firstPull !== "done" && (firstPull === "pending" || (!cursor && !Object.keys(store).length));
    if (initial) await dbSetFirstPull("pending");
    await pushCells((sent, ptotal) => report(sent, ptotal, "push"));
    // Read before the pull: an app added while it runs waits for the next sync,
    // whose pull is sure to include everything logged before it was added.
    await refreshGrants().catch((e) => console.error("[grants] list failed:", e));
    const backfills = await dueBackfills().catch((e) => {
        console.error("[grants] backfill check failed:", e);
        return [];
    });

    const cfgId = configCellId(dek);
    // Pull is paginated: loop until the server says there's nothing left. `total`
    // (from the first page) is the full count to download, so the progress bar is
    // accurate across pages. Each page is decrypted, merged (LWW), and persisted
    // before the next, so an interrupted multi-page pull keeps what it got.
    let grandTotal = 0;
    let processed = 0;
    let hasMore = true;
    let firstPage = true;
    while (hasMore) {
        const res = await trpc.entries.pull.query({ since: cursor || undefined, sinceId: cursorId || undefined });
        // eslint-disable-next-line no-console
        if (__DEV__) console.warn(`[sync] page since=${cursor}/${cursorId} -> records=${res.records.length} total=${res.total} hasMore=${res.hasMore}`);
        if (firstPage) { grandTotal = res.total; report(0, grandTotal, "pull"); firstPage = false; }
        let changed = false;
        // Changes received here go to connected apps too: the device that made
        // them may run a version without connected apps.
        const received: Change[] = [];
        const pageFilled: { date: string; hour: number }[] = [];
        for (const r of res.records) {
            processed++;
            // Yield every so often so a big decrypt loop doesn't freeze the UI and the
            // progress bar can repaint.
            if (processed % 250 === 0) {
                report(processed, grandTotal, "pull");
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
            // The taxonomy config rides the same table as one reserved cell; route it.
            if (r.cellId === cfgId) {
                if (applyPulledConfig(dek, r)) {
                    changed = true;
                    received.push({ kind: "taxonomy" });
                }
                continue;
            }
            let p: EntryPayload | NotePayload;
            try {
                p = openCell(dek, { ciphertext: r.ciphertext, nonce: r.nonce });
            } catch {
                continue; // skip undecryptable
            }
            if ("hour" in p) {
                const existing = store[r.cellId];
                if (existing && existing.updatedAt >= r.updatedAt) continue; // local newer or equal
                store[r.cellId] = {
                    date: p.date, hour: p.hour, activity: p.activity, feeling: p.feeling,
                    source: p.source, updatedAt: r.updatedAt, deleted: r.deleted,
                };
                diskEntries.add(r.cellId);
                received.push({ kind: "entry", cellId: r.cellId, date: p.date });
                // Reflect a hour logged on another device / the web into the shared
                // ledger so the overlay + watch stop asking for it here.
                // Collected per page: a markFilled per record is O(n^2) on a big pull.
                if (!r.deleted && (p.activity !== null || p.feeling !== null)) pageFilled.push({ date: p.date, hour: p.hour });
                changed = true;
            } else {
                const existing = notes[p.date];
                if (existing && existing.updatedAt >= r.updatedAt) continue;
                // A deleted note stays as empty text with the deletion's time (like an
                // entry tombstone), so a later restore can be stamped after it.
                const text = r.deleted ? "" : p.note;
                notes[p.date] = { text, updatedAt: r.updatedAt };
                if (!text) noteDirty.delete(p.date);
                diskNotes.add(p.date);
                received.push({ kind: "note", date: p.date });
                changed = true;
            }
        }
        // Before the cursor is stored, so a process that ends here pulls them again.
        if (!initial && received.length) await flagKnownGrants(received);
        markFilledMany(pageFilled);
        cursor = res.cursor;
        cursorId = res.cursorId;
        diskCursor = true;
        hasMore = res.hasMore;
        if (changed) emit();
        await persist();
    }
    report(processed, grandTotal, "pull");
    if (firstPull !== "done") await dbSetFirstPull("done");
    // Reconcile the shared ask-ledger with the freshly-merged store, and drop stale
    // rows so it can't grow unbounded.
    seedFilledFromStore();
    trimFilled();
    // eslint-disable-next-line no-console
    if (__DEV__) console.warn(`[sync] done processed=${processed} finalCursor=${cursor}/${cursorId}`);
    setSyncStatus("ok");
    // The first successful pull flips this permanently; the initial-sync gate keys off
    // it to release the app UI.
    const cfg = getConfig();
    if (cfg) cfg.initialSyncDone = true;
    // Connected apps: the store is whole now, so a new app's history can go out.
    // Not awaited: sync status is about this account's own data.
    void backfillGrants(backfills).then(flushGrants).catch((e) => console.error("[grants] backfill failed:", e));
    } catch (e) {
        // Surface the failure via status AND log the real cause (the status alone
        // hides why a sync failed).
        // eslint-disable-next-line no-console
        console.error("[entries] sync failed:", e);
        // A rejected token means the session is dead - gate the app for re-sign-in.
        if (isAuthError(e)) markSessionExpired();
        setSyncStatus(classifySyncError(e));
    } finally {
        setSyncProgress(null); // back to idle whether we finished or failed
    }
}

/** A sync that started after this call (not one already under way). */
export async function syncFresh(): Promise<void> {
    await syncInFlight;
    await sync();
}

registerGrantSource({
    load: loadStore,
    entry: (id) => store[id],
    entries: () => Object.entries(store),
    note: (date) => notes[date],
    noteDates: () => Object.keys(notes),
    taxonomy: () => ({ activities: getActivities(), updatedAt: taxonomyUpdatedAt() }),
});

/** Full two-way reconcile for the manual "Sync now": push EVERY local cell/note (not
 *  just the flagged ones) so
 *  anything on this device but missing/edited on the server is uploaded; then reset the
 *  incremental cursor so the pull returns EVERY server cell and merge by LWW. This
 *  repairs gaps the cursor-based sync can't: cells whose received_at fell below the
 *  cursor (a re-import that didn't bump received_at, or one that failed to decrypt on an
 *  earlier pass) and local cells that were never successfully pushed. Server LWW
 *  (updated_at) makes the re-push idempotent. */
export async function fullResync(onProgress?: (done: number, total: number, phase?: "push" | "pull") => void): Promise<void> {
    await loadStore();
    for (const id in store) { dirty.add(id); diskEntries.add(id); }
    for (const d in notes) { noteDirty.add(d); diskNotes.add(d); }
    cursor = 0;
    cursorId = "";
    diskCursor = true;
    await persist();
    // The activity list is not re-flagged above; connected apps get it again too.
    await flagGrantChanges([{ kind: "taxonomy" }]);
    await sync(onProgress);
}
