// Validates the records of one entries.push, each on its own, so that one bad
// record is refused without failing the rest of the batch. Pure: no database.
// Nothing here may log or return record content - only cell id, reason and sizes.
import { z } from 'zod';

/** Request-level limits. A full batch of the largest records is about 2.4 MB. */
export const MAX_RECORDS = 500;
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

// updatedAt is stored as a Postgres timestamp: nothing past year 9999.
const MAX_UPDATED_AT = 253_402_300_799_999;

// Postgres cannot store a NUL in a text column.
const text = (max: number) => z.string().max(max).refine((s) => !s.includes('\0'));

// One opaque encrypted cell. cellId is an HMAC the server can match on but not
// interpret; ciphertext/nonce are AEAD output. updatedAt is the client's logical
// clock (epoch ms) used for last-write-wins.
const schemaFor = (ciphertextMax: number) => z.object({
    cellId: text(128).min(1),
    ciphertext: text(ciphertextMax),
    nonce: text(512),
    deleted: z.boolean().default(false),
    updatedAt: z.number().int().nonnegative().max(MAX_UPDATED_AT),
});

export const CIPHERTEXT_MAX = 4096;
// A connected app's copy of a note or of the activity list carries a "k" field on
// top of the synced form, which can spill into one more 128-byte pad block.
export const GRANT_CIPHERTEXT_MAX = CIPHERTEXT_MAX + 256;
const recordSchema = schemaFor(CIPHERTEXT_MAX);

export type PushRecordInput = z.input<typeof recordSchema>;
export type PushRecordRow = z.output<typeof recordSchema>;
export type RefusalReason = 'too_large' | 'bad_format';

/** `accepted` means the server is done with the record: stored, or older than the
 *  copy it already has (the next pull brings that one). cellId is null only when
 *  the record had no usable one. */
export type PushResult =
    | { cellId: string | null; accepted: true }
    | { cellId: string | null; accepted: false; reason: RefusalReason };

export interface Refusal {
    cellId: string | null;
    reason: RefusalReason;
    ciphertextLength: number | null;
    nonceLength: number | null;
}

const length = (v: unknown) => (typeof v === 'string' ? v.length : null);

/** Splits a batch into the rows to store and one result per record, in order. */
export function checkRecords(records: unknown[], ciphertextMax = CIPHERTEXT_MAX): { rows: PushRecordRow[]; results: PushResult[]; refusals: Refusal[] } {
    const schema = ciphertextMax === CIPHERTEXT_MAX ? recordSchema : schemaFor(ciphertextMax);
    // One row per cell (the newest): Postgres rejects an upsert that touches a row twice.
    const rows = new Map<string, PushRecordRow>();
    const results: PushResult[] = [];
    const refusals: Refusal[] = [];

    for (const record of records) {
        const parsed = schema.safeParse(record);
        if (parsed.success) {
            const r = parsed.data;
            const same = rows.get(r.cellId);
            if (!same || same.updatedAt < r.updatedAt) rows.set(r.cellId, r);
            results.push({ cellId: r.cellId, accepted: true });
            continue;
        }
        const raw = (typeof record === 'object' && record !== null ? record : {}) as Record<string, unknown>;
        const id = recordSchema.shape.cellId.safeParse(raw.cellId);
        const cellId = id.success ? id.data : null;
        const tooLarge = parsed.error.issues.some(
            (i) => i.code === 'too_big' && ['cellId', 'ciphertext', 'nonce'].includes(String(i.path[0])),
        );
        const reason: RefusalReason = tooLarge ? 'too_large' : 'bad_format';
        results.push({ cellId, accepted: false, reason });
        refusals.push({ cellId, reason, ciphertextLength: length(raw.ciphertext), nonceLength: length(raw.nonce) });
    }
    return { rows: [...rows.values()], results, refusals };
}
