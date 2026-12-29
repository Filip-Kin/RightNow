// Plain REST for connected apps. Read-only, authenticated by the grant token,
// open to any origin (a bearer header, never cookies). Documented in sdk/README.md.
import { and, asc, eq, gt, isNull, or } from 'drizzle-orm';
import { db } from './db';
import { grantsTable, grantRecordsTable } from './schema/grants';
import { rateLimited } from './rateLimit';
import { hashToken } from './trpc';

const PAGE_MAX = 1000;
const REQUESTS_PER_MINUTE = 60;
const CURSOR = /^(\d{1,15})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization',
    'Access-Control-Expose-Headers': 'Retry-After',
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return Response.json(body, { status, headers: { ...CORS, 'Cache-Control': 'no-store', ...headers } });
}

async function authenticate(req: Request) {
    const header = req.headers.get('authorization');
    if (!header?.startsWith('Bearer ')) return undefined;
    const hash = hashToken(header.slice('Bearer '.length).trim());
    return (await db.select().from(grantsTable)
        .where(and(eq(grantsTable.token_hash, hash), isNull(grantsTable.revoked_at))))[0];
}

async function records(grantId: string, params: URLSearchParams): Promise<Response> {
    const limit = Number(params.get('limit') ?? PAGE_MAX);
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return json({ error: `limit must be 1-${PAGE_MAX}` }, 400);
    const since = params.get('since') ?? '';
    const match = CURSOR.exec(since);
    if (since && !match) return json({ error: 'Unknown cursor' }, 400);

    const mine = eq(grantRecordsTable.grant_id, grantId);
    const at = match ? new Date(Number(match[1])) : null;
    const where = match && at
        ? and(mine, or(
            gt(grantRecordsTable.received_at, at),
            and(eq(grantRecordsTable.received_at, at), gt(grantRecordsTable.id, match[2])),
        ))
        : mine;
    // One extra row answers "is there more" without a count.
    const rows = await db.select().from(grantRecordsTable).where(where)
        .orderBy(asc(grantRecordsTable.received_at), asc(grantRecordsTable.id))
        .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return json({
        records: page.map((r) => ({
            recordId: r.record_id,
            ciphertext: r.ciphertext,
            nonce: r.nonce,
            deleted: r.deleted,
            updatedAt: r.updated_at.getTime(),
        })),
        cursor: last ? `${last.received_at.getTime()}_${last.id}` : since,
        more: rows.length > limit,
    });
}

export async function handleGrantsApi(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const route = url.pathname === '/v1/grant' ? 'grant' : url.pathname === '/v1/grant/records' ? 'records' : null;
    if (!route) return json({ error: 'Not found' }, 404);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'GET') return json({ error: 'Read only' }, 405);
    try {
        const grant = await authenticate(req);
        if (!grant) return json({ error: 'Unknown or revoked grant' }, 401);
        if (rateLimited(`grant:${grant.id}`, REQUESTS_PER_MINUTE, 60_000)) {
            return json({ error: 'Too many requests' }, 429, { 'Retry-After': '60' });
        }
        await db.update(grantsTable).set({ last_pull_at: new Date() }).where(eq(grantsTable.id, grant.id));
        if (route === 'records') return await records(grant.id, url.searchParams);
        return json({
            grantId: grant.id,
            wrappedKey: {
                ephemeralPub: grant.wrapped_ephemeral_pub,
                nonce: grant.wrapped_nonce,
                ciphertext: grant.wrapped_ciphertext,
            },
            createdAt: grant.created_at.getTime(),
        });
    } catch (e) {
        const code = (e as { cause?: { code?: string } }).cause?.code ?? 'unknown';
        console.error(`[grants.api] failed: route=${route} code=${code}`);
        return json({ error: 'Server error' }, 500);
    }
}
