import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { grantsTable, grantRecordsTable } from '../schema/grants';
import { usersTable } from '../schema/users';
import { protectedProcedure, router } from '../trpc';
import { checkRecords, GRANT_CIPHERTEXT_MAX, MAX_RECORDS } from './pushRecords';

export const MAX_GRANTS = 10;

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const grantId = z.uuid();
/** A push record as the client names it; checkRecords does the validation. */
export interface GrantPushInput { recordId: string; ciphertext: string; nonce: string; deleted: boolean; updatedAt: number }

const unknownGrant = () => new TRPCError({ code: 'NOT_FOUND', message: 'Unknown or revoked connected app' });

export const grantsRouter = router({
    create: protectedProcedure
        .input(z.object({
            consumerPubkey: hex(32),
            tokenHash: hex(32),
            wrappedKey: z.object({ ephemeralPub: hex(32), nonce: hex(24), ciphertext: hex(48) }),
            ownerBlob: z.object({ ciphertext: z.string().regex(/^[0-9a-f]{32,4096}$/), nonce: hex(24) }),
        }))
        .mutation(async ({ ctx, input }) => {
            const uid = ctx.session.userId;
            const id = await db.transaction(async (tx) => {
                // One create at a time per user, so the cap holds under concurrency.
                await tx.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, uid)).for('update');
                const [active] = await tx.select({ value: count() }).from(grantsTable)
                    .where(and(eq(grantsTable.user_id, uid), isNull(grantsTable.revoked_at)));
                if (active.value >= MAX_GRANTS) {
                    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `Connected app limit reached (${MAX_GRANTS})` });
                }
                const [row] = await tx.insert(grantsTable).values({
                    user_id: uid,
                    token_hash: input.tokenHash,
                    consumer_pubkey: input.consumerPubkey,
                    wrapped_ephemeral_pub: input.wrappedKey.ephemeralPub,
                    wrapped_nonce: input.wrappedKey.nonce,
                    wrapped_ciphertext: input.wrappedKey.ciphertext,
                    owner_blob: input.ownerBlob.ciphertext,
                    owner_nonce: input.ownerBlob.nonce,
                    created_at: new Date(),
                }).returning({ id: grantsTable.id });
                return row.id;
            });
            return { grantId: id };
        }),

    list: protectedProcedure.query(async ({ ctx }) => {
        const rows = await db.select().from(grantsTable)
            .where(and(eq(grantsTable.user_id, ctx.session.userId), isNull(grantsTable.revoked_at)))
            .orderBy(asc(grantsTable.created_at), asc(grantsTable.id));
        return rows.map((r) => ({
            id: r.id,
            consumerPubkey: r.consumer_pubkey,
            wrappedKey: { ephemeralPub: r.wrapped_ephemeral_pub, nonce: r.wrapped_nonce, ciphertext: r.wrapped_ciphertext },
            ownerBlob: { ciphertext: r.owner_blob, nonce: r.owner_nonce },
            createdAt: r.created_at.getTime(),
            lastPullAt: r.last_pull_at?.getTime() ?? null,
            backfillComplete: r.backfill_complete,
        }));
    }),

    backfillComplete: protectedProcedure
        .input(z.object({ grantId }))
        .mutation(async ({ ctx, input }) => {
            const [row] = await db.update(grantsTable).set({ backfill_complete: true })
                .where(and(eq(grantsTable.id, input.grantId), eq(grantsTable.user_id, ctx.session.userId), isNull(grantsTable.revoked_at)))
                .returning({ id: grantsTable.id });
            if (!row) throw unknownGrant();
            return { ok: true };
        }),

    // Idempotent: revoking an unknown or already revoked grant of this user does nothing.
    revoke: protectedProcedure
        .input(z.object({ grantId }))
        .mutation(async ({ ctx, input }) => {
            await db.transaction(async (tx) => {
                const [row] = await tx.update(grantsTable).set({ revoked_at: new Date() })
                    .where(and(eq(grantsTable.id, input.grantId), eq(grantsTable.user_id, ctx.session.userId), isNull(grantsTable.revoked_at)))
                    .returning({ id: grantsTable.id });
                if (row) await tx.delete(grantRecordsTable).where(eq(grantRecordsTable.grant_id, row.id));
            });
            return { ok: true };
        }),

    push: protectedProcedure
        .input(z.object({ grantId, records: z.array(z.custom<GrantPushInput>()).min(1).max(MAX_RECORDS) }))
        .mutation(async ({ ctx, input }) => {
            const checked = checkRecords(
                input.records.map((r) => (typeof r === 'object' && r !== null ? { ...r, cellId: r.recordId } : r)),
                GRANT_CIPHERTEXT_MAX,
            );
            for (const r of checked.refusals) {
                console.warn(`[grants.push] refused record=${JSON.stringify(r.cellId)} reason=${r.reason} ciphertext=${r.ciphertextLength} nonce=${r.nonceLength}`);
            }

            try {
                await db.transaction(async (tx) => {
                    // The row lock serializes pushes and revocation of one grant: nothing
                    // is stored after a revoke, and received_at only moves forward, so a
                    // consumer's cursor can't pass a batch that has not committed yet.
                    const [grant] = await tx.select({ id: grantsTable.id }).from(grantsTable)
                        .where(and(eq(grantsTable.id, input.grantId), eq(grantsTable.user_id, ctx.session.userId), isNull(grantsTable.revoked_at)))
                        .for('update');
                    if (!grant) throw unknownGrant();
                    if (!checked.rows.length) return;
                    const now = sql`clock_timestamp() at time zone 'utc'`;
                    await tx.insert(grantRecordsTable).values(checked.rows.map((r) => ({
                        grant_id: grant.id,
                        record_id: r.cellId,
                        ciphertext: r.ciphertext,
                        nonce: r.nonce,
                        deleted: r.deleted,
                        updated_at: new Date(r.updatedAt),
                        received_at: now,
                    }))).onConflictDoUpdate({
                        target: [grantRecordsTable.grant_id, grantRecordsTable.record_id],
                        set: {
                            ciphertext: sql`excluded.ciphertext`,
                            nonce: sql`excluded.nonce`,
                            deleted: sql`excluded.deleted`,
                            updated_at: sql`excluded.updated_at`,
                            received_at: now,
                        },
                        setWhere: sql`${grantRecordsTable.updated_at} < excluded.updated_at`,
                    });
                });
            } catch (e) {
                if (e instanceof TRPCError) throw e;
                // The driver's error message quotes the query parameters, so it
                // must reach neither the log nor the client.
                const code = (e as { cause?: { code?: string } }).cause?.code ?? 'unknown';
                console.error(`[grants.push] store failed: code=${code} rows=${checked.rows.length}`);
                throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Store failed' });
            }

            return {
                ok: true,
                count: checked.rows.length,
                results: checked.results.map((r) => ({
                    recordId: r.cellId,
                    accepted: r.accepted,
                    ...(r.accepted ? {} : { reason: r.reason }),
                })),
            };
        }),
});
