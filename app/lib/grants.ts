// Connected apps: what a grant may see and how one record for it is built. Pure
// (no store or native imports); the crypto itself is rightnow-client/grant-crypto,
// the same file the consumer side runs. lib/grantStore.ts drives this.
import {
    generateGrantKey, generateGrantToken, grantRecordId, hashGrantToken, parseConnectString,
    sealRecord, toHex, wrapGrantKey,
    type EntrySource, type GrantActivity, type GrantKeys, type WrappedKey,
} from "rightnow-client/grant-crypto";
import { compareDate } from "rightnow-client/shapes";

export interface GrantScope {
    activity: true;
    feeling: boolean;
    notes: boolean;
    fromDate: string | null; // "YYYY-M-D", inclusive
}

/** What owner_blob holds, sealed under the DEK, so every device of the user can
 *  produce records for the grant. */
export interface OwnerData {
    gk: string; // hex
    name: string;
    scope: GrantScope;
    createdAt: number;
}

export interface GrantRecordPush {
    recordId: string;
    ciphertext: string;
    nonce: string;
    deleted: boolean;
    updatedAt: number;
}

export interface NewGrant {
    owner: OwnerData;
    /** Shown to the user once, inside the grant code. */
    token: string;
    server: { consumerPubkey: string; tokenHash: string; wrappedKey: WrappedKey };
}

export function newGrant(connectCode: string, scope: GrantScope, now: number): NewGrant {
    const consumer = parseConnectString(connectCode);
    const gk = generateGrantKey();
    const token = generateGrantToken();
    return {
        owner: { gk: toHex(gk), name: consumer.name, scope, createdAt: now },
        token,
        server: {
            consumerPubkey: toHex(consumer.publicKey),
            tokenHash: hashGrantToken(token),
            wrappedKey: wrapGrantKey(gk, consumer.publicKey),
        },
    };
}

/** "YYYY-MM-DD" (or unpadded) as typed -> "YYYY-M-D"; null if it is not a date. */
export function parseStartDate(text: string): string | null {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text.trim());
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const date = new Date(y, mo - 1, d);
    return date.getMonth() === mo - 1 && date.getDate() === d ? `${y}-${mo}-${d}` : null;
}

export function fieldsLabel(scope: GrantScope): string {
    return ["Activity", scope.feeling && "Feeling", scope.notes && "Notes"].filter(Boolean).join(", ");
}

// #region which changes a grant gets
// A change waiting to be sent is kept as a key: "e:<cell id>", "n:<date>" or "t".
export const TAXONOMY_KEY = "t";
export const entryKey = (cellId: string) => `e:${cellId}`;
export const noteKey = (date: string) => `n:${date}`;

export type Change =
    | { kind: "entry"; cellId: string; date: string }
    | { kind: "note"; date: string }
    | { kind: "taxonomy" };

function dateInScope(scope: GrantScope, date: string): boolean {
    return !scope.fromDate || compareDate(date, scope.fromDate) >= 0;
}

export function keysFor(scope: GrantScope, changes: Change[]): string[] {
    const keys: string[] = [];
    for (const c of changes) {
        if (c.kind === "taxonomy") keys.push(TAXONOMY_KEY);
        else if (!dateInScope(scope, c.date)) continue;
        else if (c.kind === "entry") keys.push(entryKey(c.cellId));
        else if (scope.notes) keys.push(noteKey(c.date));
    }
    return keys;
}

export interface EntryValue {
    date: string;
    hour: number;
    activity: number | null;
    feeling: number | null;
    source: EntrySource;
    updatedAt: number;
    deleted: boolean;
}

/** Whether the grant sees anything in this hour. A cleared hour is not content. */
export function hasContent(scope: GrantScope, e: EntryValue): boolean {
    return !e.deleted && (e.activity !== null || (scope.feeling && e.feeling !== null));
}
// #endregion

// #region records (null = outside the grant's scope)
export function entryRecord(keys: GrantKeys, scope: GrantScope, e: EntryValue): GrantRecordPush | null {
    if (!dateInScope(scope, e.date)) return null;
    const live = hasContent(scope, e);
    return {
        recordId: grantRecordId(keys, { kind: "entry", date: e.date, hour: e.hour }),
        // A deleted hour carries no values: the consumer only needs to know which.
        ...sealRecord(keys, {
            kind: "entry", date: e.date, hour: e.hour,
            activity: live ? e.activity : null,
            ...(scope.feeling ? { feeling: live ? e.feeling : null } : {}),
            source: e.source,
        }),
        deleted: !live,
        updatedAt: e.updatedAt,
    };
}

export function noteRecord(keys: GrantKeys, scope: GrantScope, date: string, note: { text: string; updatedAt: number }): GrantRecordPush | null {
    if (!scope.notes || !dateInScope(scope, date)) return null;
    return {
        recordId: grantRecordId(keys, { kind: "note", date }),
        ...sealRecord(keys, { kind: "note", date, text: note.text }),
        deleted: !note.text,
        updatedAt: note.updatedAt,
    };
}

export function taxonomyRecord(
    keys: GrantKeys,
    activities: { index: number; name: string; color: string; icon: string; skipFeeling?: boolean }[],
    updatedAt: number,
): GrantRecordPush {
    const list: GrantActivity[] = activities.map((a) => ({
        index: a.index, name: a.name, color: a.color, icon: a.icon, skipFeeling: !!a.skipFeeling,
    }));
    return {
        recordId: grantRecordId(keys, { kind: "taxonomy" }),
        ...sealRecord(keys, { kind: "taxonomy", activities: list }),
        deleted: false,
        updatedAt,
    };
}
// #endregion
