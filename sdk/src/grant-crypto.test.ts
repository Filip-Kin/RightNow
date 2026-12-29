import { describe, expect, test } from "bun:test";
import {
    connectString, deriveGrantKeys, fromBase64Url, generateGrantKey, generateGrantToken, generateKeypair,
    grantKeyFingerprint, grantRecordId, grantString, hashGrantToken, openRecord, parseConnectString, parseGrantString,
    sealRecord, toBase64Url, unwrapGrantKey, wrapGrantKey,
} from "./grant-crypto";

describe("grant key", () => {
    test("wrap and unwrap round trip", () => {
        const consumer = generateKeypair();
        const gk = generateGrantKey();
        const wrapped = wrapGrantKey(gk, consumer.publicKey);
        expect(wrapped.ciphertext).toHaveLength(96);
        expect(unwrapGrantKey(wrapped, consumer.privateKey)).toEqual(gk);
    });

    test("a wrong private key fails", () => {
        const wrapped = wrapGrantKey(generateGrantKey(), generateKeypair().publicKey);
        expect(() => unwrapGrantKey(wrapped, generateKeypair().privateKey)).toThrow();
    });
});

describe("records", () => {
    const gk = generateGrantKey();
    const keys = deriveGrantKeys(gk);
    const entry = (hour: number, activity: number | null, feeling?: number) =>
        ({ kind: "entry" as const, date: "2026-12-29", hour, activity, ...(feeling === undefined ? {} : { feeling }), source: "transit" as const });

    test("record ids are stable per key and differ by kind, date, hour and grant", () => {
        const id = grantRecordId(keys, { kind: "entry", date: "2026-1-2", hour: 3 });
        expect(id).toMatch(/^[0-9a-f]{64}$/);
        expect(grantRecordId(deriveGrantKeys(gk.slice()), { kind: "entry", date: "2026-1-2", hour: 3 })).toBe(id);
        expect(new Set([
            id,
            grantRecordId(keys, { kind: "entry", date: "2026-1-2", hour: 4 }),
            grantRecordId(keys, { kind: "note", date: "2026-1-2" }),
            grantRecordId(keys, { kind: "taxonomy" }),
            grantRecordId(deriveGrantKeys(generateGrantKey()), { kind: "entry", date: "2026-1-2", hour: 3 }),
        ]).size).toBe(5);
    });

    const at = { recordId: "ab".repeat(32), updatedAt: 1_700_000_000_000 };
    const seal = (data: Parameters<typeof sealRecord>[2]) => sealRecord(keys, at, data);

    test("every hour record and every deletion has the same length", () => {
        const lengths = [entry(0, null), entry(23, 10, 5), entry(1, 123456, 0), null].map((e) => seal(e).ciphertext.length);
        expect(new Set(lengths)).toEqual(new Set([(128 + 16) * 2]));
    });

    test("round trip keeps the data, without a feeling key when none was given", () => {
        expect(openRecord(keys, seal(entry(5, 3, 4)))).toEqual(entry(5, 3, 4));
        expect("feeling" in openRecord(keys, seal(entry(5, 3)))!).toBe(false);
        const note = { kind: "note" as const, date: "2026-1-2", text: "x".repeat(400) + " é 😀" };
        expect(openRecord(keys, seal(note))).toEqual(note);
    });

    test("a deletion is an authenticated empty payload", () => {
        const gone = seal(null);
        expect(gone.deleted).toBe(true);
        expect(openRecord(keys, gone)).toBeNull();
    });

    test("the id, the deleted flag and the time cannot be altered", () => {
        for (const record of [seal(entry(5, 3)), seal(null)]) {
            expect(() => openRecord(keys, { ...record, deleted: !record.deleted })).toThrow();
            expect(() => openRecord(keys, { ...record, updatedAt: record.updatedAt + 1 })).toThrow();
            expect(() => openRecord(keys, { ...record, recordId: "cd".repeat(32) })).toThrow();
        }
    });
});

describe("codes", () => {
    test("base64url matches the platform encoder for every length", () => {
        for (let n = 0; n < 70; n++) {
            const bytes = crypto.getRandomValues(new Uint8Array(n));
            expect(toBase64Url(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
            expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
        }
    });

    test("connect and grant codes round trip and reject junk", () => {
        const { publicKey } = generateKeypair();
        expect(parseConnectString(` ${connectString(publicKey, "My: dashboard é")}\n`)).toEqual({ publicKey, name: "My: dashboard é" });
        const token = generateGrantToken();
        const fingerprint = grantKeyFingerprint(generateGrantKey());
        expect(fingerprint).toHaveLength(22);
        expect(parseGrantString(grantString("id-1", token, fingerprint))).toEqual({ grantId: "id-1", token, fingerprint });
        expect(hashGrantToken(token)).toMatch(/^[0-9a-f]{64}$/);
        for (const bad of ["", "rightnow-connect:v2:a:b", "rightnow-connect:v1:AAAA:name", grantString("a", "b", "c")]) {
            expect(() => parseConnectString(bad)).toThrow();
        }
        expect(() => parseGrantString("rightnow-grant:v1:id:token")).toThrow("Not a grant code");
    });
});
