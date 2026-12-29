// The one implementation of the connected-app ("grant") crypto, shared by the
// RightNow app (which seals) and by consumers (which open). Only @noble imports
// and no relative imports, so Metro, Bun and tsc all take this file as it is.
// Byte layouts and parameters are documented in ../README.md - change both.
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { bytesToUtf8, utf8ToBytes } from "@noble/ciphers/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils.js";

// #region types
export interface Sealed {
    ciphertext: string; // hex
    nonce: string; // hex
}

export interface WrappedKey extends Sealed {
    ephemeralPub: string; // hex
}

export interface Keypair {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
}

export interface GrantActivity {
    index: number;
    name: string;
    color: string;
    icon: string;
    skipFeeling: boolean;
}

export type EntrySource = "manual" | "health" | "transit";

export interface EntryData {
    kind: "entry";
    date: string; // "YYYY-M-D", the user's local calendar
    hour: number; // 0-23, the user's local clock
    activity: number | null;
    feeling?: number | null; // absent when feelings are not shared
    source: EntrySource;
}

export interface NoteData {
    kind: "note";
    date: string;
    text: string;
}

export interface TaxonomyData {
    kind: "taxonomy";
    activities: GrantActivity[];
}

export type RecordData = EntryData | NoteData | TaxonomyData;
// #endregion

export const toHex = bytesToHex;
export const fromHex = hexToBytes;

export const CONNECT_PREFIX = "rightnow-connect";
export const GRANT_PREFIX = "rightnow-grant";
export const RECORD_BLOCK = 128;
const WRAP_INFO = "rightnow-grant-v1";
const DATA_INFO = "rightnow-grant-v1/data";
const ID_INFO = "rightnow-grant-v1/id";
const RECORD_AAD = "rightnow-grant-v1/record";
const FINGERPRINT_DOMAIN = "rightnow-grant-v1/fingerprint";
const FINGERPRINT_BYTES = 16;
const NONCE_BYTES = 24;
const KEY_BYTES = 32;
const NAME_MAX = 64;

// #region base64url
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function toBase64Url(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
        const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
        for (let j = 0; j < chars; j++) out += B64[(n >> (18 - 6 * j)) & 63];
    }
    return out;
}

export function fromBase64Url(text: string): Uint8Array {
    const out = new Uint8Array(Math.floor((text.length * 6) / 8));
    let buffer = 0;
    let bits = 0;
    let at = 0;
    for (const char of text) {
        const value = B64.indexOf(char);
        if (value < 0) throw new Error("Not base64url");
        buffer = ((buffer << 6) | value) & 0xffffff;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[at++] = (buffer >> bits) & 0xff;
        }
    }
    return out;
}
// #endregion

// #region strings the user copies between the two sides
export function generateKeypair(): Keypair {
    const privateKey = x25519.utils.randomSecretKey();
    return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

export function publicKeyOf(privateKey: Uint8Array): Uint8Array {
    return x25519.getPublicKey(privateKey);
}

export function connectString(publicKey: Uint8Array, name: string): string {
    const clean = name.trim();
    if (!clean || clean.length > NAME_MAX) throw new Error(`Name must be 1-${NAME_MAX} characters`);
    return `${CONNECT_PREFIX}:v1:${toBase64Url(publicKey)}:${encodeURIComponent(clean)}`;
}

export function parseConnectString(text: string): { publicKey: Uint8Array; name: string } {
    const parts = text.trim().split(":");
    if (parts.length !== 4 || parts[0] !== CONNECT_PREFIX || parts[1] !== "v1") {
        throw new Error("Not a connect code");
    }
    const publicKey = fromBase64Url(parts[2]);
    const name = decodeURIComponent(parts[3]).trim();
    if (publicKey.length !== KEY_BYTES || !name || name.length > NAME_MAX) throw new Error("Not a connect code");
    return { publicKey, name };
}

/** Identifies the grant key inside the grant code, which the server never sees,
 *  so a consumer can tell that the key it unwraps is the one the user's device
 *  made. */
export function grantKeyFingerprint(grantKey: Uint8Array): string {
    const domain = utf8ToBytes(FINGERPRINT_DOMAIN);
    const input = new Uint8Array(domain.length + grantKey.length);
    input.set(domain);
    input.set(grantKey, domain.length);
    return toBase64Url(sha256(input).subarray(0, FINGERPRINT_BYTES));
}

export function grantString(grantId: string, token: string, fingerprint: string): string {
    return `${GRANT_PREFIX}:v1:${grantId}:${token}:${fingerprint}`;
}

export function parseGrantString(text: string): { grantId: string; token: string; fingerprint: string } {
    const parts = text.trim().split(":");
    if (parts.length !== 5 || parts[0] !== GRANT_PREFIX || parts[1] !== "v1" || !parts[2] || !parts[3] || !parts[4]) {
        throw new Error("Not a grant code");
    }
    return { grantId: parts[2], token: parts[3], fingerprint: parts[4] };
}
// #endregion

// #region grant key and token
export function generateGrantKey(): Uint8Array {
    return randomBytes(KEY_BYTES);
}

/** The bearer token a consumer sends. The server stores hashGrantToken() of it. */
export function generateGrantToken(): string {
    return toBase64Url(randomBytes(KEY_BYTES));
}

export function hashGrantToken(token: string): string {
    return bytesToHex(sha256(utf8ToBytes(token)));
}

function wrapKey(shared: Uint8Array, ephemeralPub: Uint8Array, consumerPub: Uint8Array): Uint8Array {
    const salt = new Uint8Array(ephemeralPub.length + consumerPub.length);
    salt.set(ephemeralPub);
    salt.set(consumerPub, ephemeralPub.length);
    return hkdf(sha256, shared, salt, utf8ToBytes(WRAP_INFO), KEY_BYTES);
}

export function wrapGrantKey(grantKey: Uint8Array, consumerPub: Uint8Array): WrappedKey {
    const ephemeral = generateKeypair();
    const key = wrapKey(x25519.getSharedSecret(ephemeral.privateKey, consumerPub), ephemeral.publicKey, consumerPub);
    return { ephemeralPub: bytesToHex(ephemeral.publicKey), ...seal(key, grantKey) };
}

export function unwrapGrantKey(wrapped: WrappedKey, privateKey: Uint8Array): Uint8Array {
    const ephemeralPub = hexToBytes(wrapped.ephemeralPub);
    const key = wrapKey(x25519.getSharedSecret(privateKey, ephemeralPub), ephemeralPub, publicKeyOf(privateKey));
    return open(key, wrapped);
}
// #endregion

// #region records
function seal(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Sealed {
    const nonce = randomBytes(NONCE_BYTES);
    return { ciphertext: bytesToHex(xchacha20poly1305(key, nonce, aad).encrypt(plaintext)), nonce: bytesToHex(nonce) };
}

function open(key: Uint8Array, sealed: Sealed, aad?: Uint8Array): Uint8Array {
    return xchacha20poly1305(key, hexToBytes(sealed.nonce), aad).decrypt(hexToBytes(sealed.ciphertext));
}

export interface GrantKeys {
    dataKey: Uint8Array;
    idKey: Uint8Array;
}

export function deriveGrantKeys(grantKey: Uint8Array): GrantKeys {
    const salt = new Uint8Array(0);
    return {
        dataKey: hkdf(sha256, grantKey, salt, utf8ToBytes(DATA_INFO), KEY_BYTES),
        idKey: hkdf(sha256, grantKey, salt, utf8ToBytes(ID_INFO), KEY_BYTES),
    };
}

/** Stable opaque id: HMAC(idKey, "kind|date|hour"). Unused parts stay empty. */
export function grantRecordId(
    keys: GrantKeys,
    what: { kind: "entry"; date: string; hour: number } | { kind: "note"; date: string } | { kind: "taxonomy" },
): string {
    const input = what.kind === "entry" ? `entry|${what.date}|${what.hour}`
        : what.kind === "note" ? `note|${what.date}|`
            : "taxonomy||";
    return bytesToHex(hmac(sha256, keys.idKey, utf8ToBytes(input)));
}

/** What travels in the clear beside a record. It is authenticated with the
 *  ciphertext, so none of it can be changed or moved to another record. */
export interface RecordHeader {
    recordId: string;
    deleted: boolean;
    updatedAt: number;
}

export type SealedRecord = RecordHeader & Sealed;

function recordAad(h: RecordHeader): Uint8Array {
    return utf8ToBytes(`${RECORD_AAD}|${h.recordId}|${h.deleted ? 1 : 0}|${h.updatedAt}`);
}

/** JSON with "k" as the kind, PKCS#7-padded to RECORD_BLOCK so every hour
 *  record has the same length. `data` null makes a deletion: an empty payload. */
export function sealRecord(
    keys: GrantKeys,
    at: { recordId: string; updatedAt: number },
    data: RecordData | null,
): SealedRecord {
    let json: Uint8Array = new Uint8Array(0);
    if (data) {
        const { kind, ...rest } = data;
        json = utf8ToBytes(JSON.stringify({ k: kind, ...rest }));
    }
    const pad = RECORD_BLOCK - (json.length % RECORD_BLOCK);
    const padded = new Uint8Array(json.length + pad);
    padded.set(json);
    padded.fill(pad, json.length);
    const header: RecordHeader = { recordId: at.recordId, deleted: !data, updatedAt: at.updatedAt };
    return { ...header, ...seal(keys.dataKey, padded, recordAad(header)) };
}

/** The data of a record, or null for a deletion. Throws if the ciphertext or
 *  any header field was altered. */
export function openRecord(keys: GrantKeys, record: SealedRecord): RecordData | null {
    const padded = open(keys.dataKey, record, recordAad(record));
    const pad = padded[padded.length - 1];
    if (pad < 1 || pad > RECORD_BLOCK || pad > padded.length) throw new Error("Invalid padding");
    if (record.deleted) return null;
    const { k, ...rest } = JSON.parse(bytesToUtf8(padded.subarray(0, padded.length - pad))) as { k: unknown };
    if (k !== "entry" && k !== "note" && k !== "taxonomy") throw new Error("Unknown record kind");
    return { kind: k, ...rest } as RecordData;
}
// #endregion
