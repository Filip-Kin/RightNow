// Size limit of one synced record. The server refuses a whole push batch when any
// ciphertext in it is longer than this (server/src/router/entries.ts).
import { utf8ToBytes } from "@noble/ciphers/utils.js";

export const CIPHERTEXT_MAX = 4096; // hex characters

// sealNote pads JSON {date, note} up to a multiple of 128 bytes (always at least
// one byte of padding), adds a 16-byte tag and hex-encodes: 1919 bytes of JSON
// seal to 3872 characters, 1920 bytes to 4128.
const NOTE_JSON_MAX = 1919;

/** Whether a day note is small enough to sync. Counts bytes, not characters. */
export function noteFits(date: string, note: string): boolean {
    return utf8ToBytes(JSON.stringify({ date, note })).length <= NOTE_JSON_MAX;
}
