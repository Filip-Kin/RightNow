import { boolean, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// A connected app ("grant"). The server cannot read anything here but the
// consumer's public key: the grant key is sealed to that key, and owner_blob
// (grant key, name, scope) is sealed under the user's DEK for their own devices.
export const grantsTable = pgTable("grants", {
    id: uuid().primaryKey().defaultRandom(),
    user_id: uuid().notNull().references(() => usersTable.id),
    token_hash: text().notNull().unique(), // SHA-256 of the bearer token
    consumer_pubkey: text().notNull(),
    wrapped_ephemeral_pub: text().notNull(),
    wrapped_nonce: text().notNull(),
    wrapped_ciphertext: text().notNull(),
    owner_blob: text().notNull(),
    owner_nonce: text().notNull(),
    created_at: timestamp({ precision: 3 }).notNull(),
    revoked_at: timestamp({ precision: 3 }),
    last_pull_at: timestamp({ precision: 3 }),
    // Set by a device once the history in scope has all been accepted.
    backfill_complete: boolean().notNull().default(false),
}, (t) => ({
    userIdx: index("grants_user_idx").on(t.user_id),
}));

// The records one consumer may read, sealed under keys of its grant key.
// Same conflict rule and cursor as the entries table.
export const grantRecordsTable = pgTable("grant_records", {
    id: uuid().primaryKey().defaultRandom(),
    grant_id: uuid().notNull().references(() => grantsTable.id, { onDelete: "cascade" }),
    record_id: text().notNull(),
    ciphertext: text().notNull(),
    nonce: text().notNull(),
    deleted: boolean().notNull().default(false),
    updated_at: timestamp({ precision: 3 }).notNull(),
    received_at: timestamp({ precision: 3 }).notNull().defaultNow(),
}, (t) => ({
    grantRecordUnique: unique().on(t.grant_id, t.record_id),
    grantReceivedIdx: index("grant_records_grant_received_idx").on(t.grant_id, t.received_at),
}));
