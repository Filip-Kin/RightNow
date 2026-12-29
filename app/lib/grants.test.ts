// Connected apps, pure part: what each scope sends, and that the SDK reads what
// the app seals.
import { describe, expect, test } from "bun:test";
import {
    connectString, deriveGrantKeys, fromHex, generateKeypair, openRecord, unwrapGrantKey,
} from "rightnow-client/grant-crypto";
import {
    entryRecord, fieldsLabel, hasContent, keysFor, newGrant, noteRecord, parseStartDate, taxonomyRecord,
    type Change, type EntryValue, type GrantScope,
} from "./grants";

const consumer = generateKeypair();
const scope = (over: Partial<GrantScope> = {}): GrantScope => ({ activity: true, feeling: false, notes: false, fromDate: null, ...over });
const made = newGrant(connectString(consumer.publicKey, "Dash"), scope(), 1);
const keys = deriveGrantKeys(fromHex(made.owner.gk));
const entry = (over: Partial<EntryValue> = {}): EntryValue =>
    ({ date: "2026-10-2", hour: 7, activity: 3, feeling: 5, source: "manual", updatedAt: 10, deleted: false, ...over });

describe("grant records", () => {
    test("the consumer opens the grant key and the app's records", () => {
        const consumerKeys = deriveGrantKeys(unwrapGrantKey(made.server.wrappedKey, consumer.privateKey));
        const record = entryRecord(keys, scope({ feeling: true }), entry())!;
        expect(openRecord(consumerKeys, record)).toEqual({ kind: "entry", date: "2026-10-2", hour: 7, activity: 3, feeling: 5, source: "manual" });
        expect(record).toMatchObject({ deleted: false, updatedAt: 10 });
        expect(made.owner.name).toBe("Dash");
    });

    test("feeling is omitted when out of scope", () => {
        expect("feeling" in openRecord(keys, entryRecord(keys, scope(), entry())!)).toBe(false);
        // An hour with only a feeling shows nothing to such a grant.
        expect(entryRecord(keys, scope(), entry({ activity: null }))!.deleted).toBe(true);
        expect(hasContent(scope(), entry({ activity: null }))).toBe(false);
        expect(hasContent(scope({ feeling: true }), entry({ activity: null }))).toBe(true);
    });

    test("notes are excluded unless in scope", () => {
        const note = { text: "hello", updatedAt: 3 };
        expect(noteRecord(keys, scope(), "2026-10-2", note)).toBeNull();
        expect(openRecord(keys, noteRecord(keys, scope({ notes: true }), "2026-10-2", note)!)).toEqual({ kind: "note", date: "2026-10-2", text: "hello" });
        expect(noteRecord(keys, scope({ notes: true }), "2026-10-2", { text: "", updatedAt: 4 })!.deleted).toBe(true);
    });

    test("the start date is inclusive and compares numerically", () => {
        const from = scope({ fromDate: "2026-10-2", notes: true });
        expect(entryRecord(keys, from, entry({ date: "2026-9-30" }))).toBeNull();
        expect(noteRecord(keys, from, "2026-10-1", { text: "x", updatedAt: 1 })).toBeNull();
        expect(entryRecord(keys, from, entry())).not.toBeNull();
        expect(entryRecord(keys, from, entry({ date: "2026-10-10" }))).not.toBeNull();
        const changes: Change[] = [
            { kind: "entry", cellId: "old", date: "2026-9-30" }, { kind: "entry", cellId: "new", date: "2026-10-3" },
            { kind: "note", date: "2026-9-30" }, { kind: "note", date: "2026-10-3" }, { kind: "taxonomy" },
        ];
        expect(keysFor(from, changes)).toEqual(["e:new", "n:2026-10-3", "t"]);
        expect(keysFor(scope(), changes)).toEqual(["e:old", "e:new", "t"]);
    });

    test("deleted and cleared hours go as deleted, without values, under the same id", () => {
        const id = entryRecord(keys, scope(), entry())!.recordId;
        for (const gone of [entry({ deleted: true }), entry({ activity: null, feeling: null })]) {
            const record = entryRecord(keys, scope({ feeling: true }), gone)!;
            expect(record).toMatchObject({ recordId: id, deleted: true });
            expect(openRecord(keys, record)).toMatchObject({ activity: null, feeling: null });
        }
    });

    test("hour records have one length whatever they hold", () => {
        const lengths = [
            entry(), entry({ activity: null, deleted: true }), entry({ hour: 23, date: "2026-12-31", activity: 1234567, source: "transit" }),
        ].map((e) => entryRecord(keys, scope({ feeling: true }), e)!.ciphertext.length);
        expect(new Set(lengths).size).toBe(1);
    });

    test("the activity list", () => {
        const data = openRecord(keys, taxonomyRecord(keys, [{ index: 0, name: "Sleep", color: "#000000", icon: "bed" }], 0));
        expect(data).toEqual({ kind: "taxonomy", activities: [{ index: 0, name: "Sleep", color: "#000000", icon: "bed", skipFeeling: false }] });
    });
});

test("start date and field labels", () => {
    expect(parseStartDate(" 2026-01-05 ")).toBe("2026-1-5");
    expect(parseStartDate("2026-2-30")).toBeNull();
    expect(parseStartDate("January")).toBeNull();
    expect(fieldsLabel(scope({ feeling: true, notes: true }))).toBe("Activity, Feeling, Notes");
    expect(fieldsLabel(scope())).toBe("Activity");
});
