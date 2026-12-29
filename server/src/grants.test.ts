// Connected apps against a real Postgres. Runs only against a local database
// whose name ends in "_test" (see README of sdk, or):
//   DB_HOST=127.0.0.1 DB_PORT=... DB_USER=... DB_PASSWORD=... DB_NAME=x_test bun run migrate && bun test
import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';

const local = ['127.0.0.1', 'localhost'].includes(process.env.DB_HOST ?? '') && !!process.env.DB_NAME?.endsWith('_test');

describe.skipIf(!local)('connected apps', async () => {
    if (!local) return;
    const { eq } = await import('drizzle-orm');
    const { db } = await import('./db');
    const { grantsTable, grantRecordsTable } = await import('./schema/grants');
    const { authRouter } = await import('./router/auth');
    const { grantsRouter } = await import('./router/grants');
    const { handleGrantsApi } = await import('./grantsApi');
    const { hashToken, router } = await import('./trpc');
    const app = router({ auth: authRouter, grants: grantsRouter });

    const hex = (n: number) => randomBytes(n).toString('hex');

    async function user() {
        const anonymous = app.createCaller({ db, session: null, ip: '' });
        const { userId } = await anonymous.auth.register({
            email: `${hex(8)}@example.com`, authTokenRc: hex(32), wrappedDekRc: 'x', wrappedDekRcNonce: 'y',
        });
        return { userId, api: app.createCaller({ db, session: { userId, tokenId: '00000000-0000-0000-0000-000000000000', kind: 'session' }, ip: '' }) };
    }
    type Api = Awaited<ReturnType<typeof user>>['api'];

    async function grant(api: Api) {
        const token = hex(32);
        const { grantId } = await api.grants.create({
            consumerPubkey: hex(32), tokenHash: hashToken(token),
            wrappedKey: { ephemeralPub: hex(32), nonce: hex(24), ciphertext: hex(48) },
            ownerBlob: { ciphertext: hex(64), nonce: hex(24) },
        });
        return { grantId, token };
    }

    const record = (updatedAt = 1000, over: Partial<{ recordId: string; ciphertext: string; deleted: boolean }> = {}) =>
        ({ recordId: hex(32), ciphertext: hex(144), nonce: hex(24), deleted: false, updatedAt, ...over });

    const get = (token: string, path: string, method = 'GET') =>
        handleGrantsApi(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}` } }));
    type Page = { records: { recordId: string; ciphertext: string; deleted: boolean }[]; cursor: string; more: boolean };
    const page = async (token: string, query = '') => (await (await get(token, `/v1/grant/records${query}`)).json()) as Page;

    test('a record pushed to grant A is never returned for the token of grant B', async () => {
        const a = await user();
        const b = await user();
        const [one, two, other] = [await grant(a.api), await grant(a.api), await grant(b.api)];
        const same = record();
        await a.api.grants.push({ grantId: one.grantId, records: [same] });
        expect((await page(one.token)).records.map((r) => r.recordId)).toEqual([same.recordId]);
        expect((await page(two.token)).records).toEqual([]);
        expect((await page(other.token)).records).toEqual([]);
        // A cursor taken from A's page gives B nothing of A's either.
        const { cursor } = await page(one.token);
        expect((await page(two.token, `?since=${cursor}`)).records).toEqual([]);
        expect((await page(two.token, '?since=0_00000000-0000-0000-0000-000000000000')).records).toEqual([]);
    });

    test('push is refused for a foreign, unknown or revoked grant', async () => {
        const a = await user();
        const b = await user();
        const g = await grant(a.api);
        const refused = 'Unknown or revoked connected app';
        await expect(b.api.grants.push({ grantId: g.grantId, records: [record()] })).rejects.toThrow(refused);
        await expect(a.api.grants.push({ grantId: crypto.randomUUID(), records: [record()] })).rejects.toThrow(refused);
        await b.api.grants.revoke({ grantId: g.grantId }); // someone else's: no effect
        expect((await get(g.token, '/v1/grant')).status).toBe(200);
        expect(await b.api.grants.list()).toEqual([]);
        await a.api.grants.revoke({ grantId: g.grantId });
        await expect(a.api.grants.push({ grantId: g.grantId, records: [record()] })).rejects.toThrow(refused);
    });

    test('only the owner marks a history complete', async () => {
        const a = await user();
        const b = await user();
        const g = await grant(a.api);
        const complete = async () => (await a.api.grants.list())[0].backfillComplete;
        expect(await complete()).toBe(false);
        await expect(b.api.grants.backfillComplete({ grantId: g.grantId })).rejects.toThrow('Unknown or revoked connected app');
        expect(await complete()).toBe(false);
        await a.api.grants.backfillComplete({ grantId: g.grantId });
        await a.api.grants.backfillComplete({ grantId: g.grantId });
        expect(await complete()).toBe(true);
        await a.api.grants.revoke({ grantId: g.grantId });
        await expect(a.api.grants.backfillComplete({ grantId: g.grantId })).rejects.toThrow('Unknown or revoked connected app');
    });

    test('revoke deletes the records and the token gets 401', async () => {
        const a = await user();
        const g = await grant(a.api);
        await a.api.grants.push({ grantId: g.grantId, records: [record(), record()] });
        await a.api.grants.revoke({ grantId: g.grantId });
        for (const path of ['/v1/grant', '/v1/grant/records']) {
            const res = await get(g.token, path);
            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({ error: 'Unknown or revoked grant' });
        }
        expect(await db.select().from(grantRecordsTable).where(eq(grantRecordsTable.grant_id, g.grantId))).toEqual([]);
        expect(await a.api.grants.list()).toEqual([]);
    });

    test('cursor pages return every record once, then changes only', async () => {
        const a = await user();
        const g = await grant(a.api);
        const records = Array.from({ length: 7 }, () => record());
        await a.api.grants.push({ grantId: g.grantId, records });
        const seen: string[] = [];
        let query = '?limit=3';
        let pages = 0;
        let last: Page;
        do {
            last = await page(g.token, query);
            seen.push(...last.records.map((r) => r.recordId));
            query = `?limit=3&since=${last.cursor}`;
            pages++;
        } while (last.more);
        expect(pages).toBe(3);
        expect([...seen].sort()).toEqual(records.map((r) => r.recordId).sort());
        const idle = await page(g.token, `?since=${last.cursor}`);
        expect(idle).toEqual({ records: [], cursor: last.cursor, more: false });

        // Older write loses; newer one (a delete) comes back under the same id.
        await a.api.grants.push({ grantId: g.grantId, records: [record(500, { recordId: records[0].recordId })] });
        expect((await page(g.token, `?since=${last.cursor}`)).records).toEqual([]);
        await a.api.grants.push({ grantId: g.grantId, records: [record(2000, { recordId: records[0].recordId, deleted: true })] });
        const changed = await page(g.token, `?since=${last.cursor}`);
        expect(changed.records.map((r) => [r.recordId, r.deleted])).toEqual([[records[0].recordId, true]]);
    });

    test('push limits: bad records refused one by one, batch size capped', async () => {
        const a = await user();
        const g = await grant(a.api);
        const good = record();
        const note = record(1000, { ciphertext: 'ab'.repeat(2064) }); // one pad block over the entries limit
        const huge = record(1000, { ciphertext: 'ab'.repeat(3000) });
        const res = await a.api.grants.push({ grantId: g.grantId, records: [good, note, huge] });
        expect(res.results.map((r) => r.accepted)).toEqual([true, true, false]);
        expect(res.results[2].recordId).toBe(huge.recordId);
        expect((await page(g.token)).records).toHaveLength(2);
        await expect(a.api.grants.push({ grantId: g.grantId, records: Array.from({ length: 501 }, () => good) })).rejects.toThrow();
    });

    test('10 active grants per user, also when created at once', async () => {
        const a = await user();
        const made = await Promise.allSettled(Array.from({ length: 14 }, () => grant(a.api)));
        expect(made.filter((m) => m.status === 'fulfilled')).toHaveLength(10);
        const [first] = await a.api.grants.list();
        await a.api.grants.revoke({ grantId: first.id });
        await grant(a.api);
        await expect(grant(a.api)).rejects.toThrow('Connected app limit reached (10)');
    });

    test('REST: read only, any origin, bad input, rate limit, last read', async () => {
        const a = await user();
        const g = await grant(a.api);
        expect((await a.api.grants.list())[0].lastPullAt).toBeNull();
        expect((await get('nope', '/v1/grant')).status).toBe(401);
        const preflight = await get('', '/v1/grant', 'OPTIONS');
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
        expect((await get(g.token, '/v1/grant', 'POST')).status).toBe(405);
        expect((await get(g.token, '/v1/other')).status).toBe(404);
        expect((await get(g.token, '/v1/grant/records?limit=1001')).status).toBe(400);
        expect((await get(g.token, '/v1/grant/records?since=abc')).status).toBe(400);
        expect((await a.api.grants.list())[0].lastPullAt).toBeGreaterThan(0);
        let limited: Response | undefined;
        for (let i = 0; i < 60 && !limited; i++) {
            const res = await get(g.token, '/v1/grant');
            if (res.status === 429) limited = res;
        }
        expect(limited?.headers.get('retry-after')).toBe('60');
    });

    test('account deletion removes grants and their records', async () => {
        const a = await user();
        const keep = await user();
        const [g, other] = [await grant(a.api), await grant(keep.api)];
        await a.api.grants.push({ grantId: g.grantId, records: [record()] });
        await keep.api.grants.push({ grantId: other.grantId, records: [record()] });
        await a.api.auth.deleteAccount();
        expect(await db.select().from(grantsTable).where(eq(grantsTable.user_id, a.userId))).toEqual([]);
        expect(await db.select().from(grantRecordsTable).where(eq(grantRecordsTable.grant_id, g.grantId))).toEqual([]);
        expect((await get(g.token, '/v1/grant')).status).toBe(401);
        expect((await page(other.token)).records).toHaveLength(1);
    });
});
