/**
 * End-to-end check of the E2EE contract. Simulates everything the real app
 * client will do with crypto (the server does none), driving the actual tRPC
 * API. Uses node:crypto here; the app will use libsodium, but the wire contract
 * is identical: the server only ever sees opaque base64/hex strings.
 *
 * Run against a live server:  API_URL=http://localhost:3939/api bun run scripts/e2e.ts
 * With DB_HOST etc. set to that server's local database, the connected-apps part
 * also reads the tables and checks that they hold no plaintext.
 *
 * Every account it registers is deleted again at the end, also when a step
 * throws, so it is safe to run against a live server.
 */
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import {
    randomBytes, createHash, createHmac, hkdfSync,
    createCipheriv, createDecipheriv, scryptSync,
} from 'node:crypto';
import { Pool } from 'pg';
import { RightNowClient, RightNowError } from '../../sdk/src/client';
import * as grantCrypto from '../../sdk/src/grant-crypto';
import type { AppRouter } from '../src/index';

const API_URL = process.env.API_URL ?? 'http://localhost:3939';

// #region client-side crypto (mirrors the planned app)
const enc = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64');
const dec = (s: string) => Buffer.from(s, 'base64');

/** Derive a 64-byte stretched secret from a low/high-entropy secret, salted by email. */
function stretch(secret: string, email: string): Buffer {
    const salt = createHash('sha256').update(email.trim().toLowerCase()).digest();
    return scryptSync(secret, salt, 64); // [0..32) auth, [32..64) KEK
}
/** Recovery codes have no email, so they stretch with a fixed app salt (matches lib/crypto). */
function stretchRecovery(code: string): Buffer {
    const salt = createHash('sha256').update('rightnow/recovery-code/v1').digest();
    return scryptSync(code, salt, 64);
}
function splitAuth(stretched: Buffer) {
    return {
        authToken: stretched.subarray(0, 32).toString('hex'),
        kek: stretched.subarray(32, 64),
    };
}
function aeadSeal(key: Buffer, plaintext: Buffer) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { ciphertext: enc(ct), nonce: enc(nonce) };
}
function aeadOpen(key: Buffer, ciphertextB64: string, nonceB64: string) {
    const buf = dec(ciphertextB64);
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(0, buf.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, dec(nonceB64));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}
/** Sub-keys derived from the DEK for cell-id HMAC and payload AEAD. */
function dekKeys(dek: Buffer) {
    return {
        cellKey: Buffer.from(hkdfSync('sha256', dek, Buffer.alloc(0), Buffer.from('cell-id'), 32)),
        dataKey: Buffer.from(hkdfSync('sha256', dek, Buffer.alloc(0), Buffer.from('cell-data'), 32)),
    };
}
function cellId(cellKey: Buffer, date: string, hour: number) {
    return createHmac('sha256', cellKey).update(`${date}|${hour}`).digest('hex');
}
// #endregion

function client(token?: string) {
    return createTRPCClient<AppRouter>({
        links: [httpBatchLink({
            url: API_URL,
            headers: () => (token ? { authorization: `Bearer ${token}` } : {}),
        })],
    });
}

let pass = 0, fail = 0;
function check(name: string, cond: boolean) {
    if (cond) { pass++; console.log(`  ✓ ${name}`); }
    else { fail++; console.log(`  ✗ ${name}`); }
}

// #region cleanup
/** Accounts this run registered, with every token it holds for them. */
interface Account { userId: string; email: string; sessions: string[]; grantTokens: string[] }
const accounts: Account[] = [];

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const grantStatus = async (token: string) =>
    (await fetch(`${new URL(API_URL).origin}/v1/grant`, { headers: { authorization: `Bearer ${token}` } })).status;
const sessionStatus = (token: string) => client(token).auth.me.query()
    .then(() => 200)
    .catch((e: unknown) => (e as { data?: { httpStatus?: number } }).data?.httpStatus ?? 0);

async function removeAccounts() {
    console.log('cleanup');
    for (const account of accounts) {
        const api = client(account.sessions[0]);
        // A grant that is live at the moment of deletion, so its 401 afterwards
        // is the deletion's doing and not an earlier revoke.
        try {
            const token = grantCrypto.generateGrantToken();
            await api.grants.create.mutate({
                consumerPubkey: randomBytes(32).toString('hex'),
                tokenHash: grantCrypto.hashGrantToken(token),
                wrappedKey: {
                    ephemeralPub: randomBytes(32).toString('hex'),
                    nonce: randomBytes(24).toString('hex'),
                    ciphertext: randomBytes(48).toString('hex'),
                },
                ownerBlob: { ciphertext: randomBytes(64).toString('hex'), nonce: randomBytes(24).toString('hex') },
            });
            account.grantTokens.push(token);
            check('grant token works before the account is deleted', (await grantStatus(token)) === 200);
        } catch (e) {
            check(`live grant before deletion: ${reasonOf(e)}`, false);
        }
        try {
            await api.auth.deleteAccount.mutate();
            check(`account ${account.userId} deleted`, true);
            const sessions = await Promise.all(account.sessions.map(sessionStatus));
            check(`its ${sessions.length} session tokens are refused`, sessions.every((status) => status === 401));
            const grants = await Promise.all(account.grantTokens.map(grantStatus));
            check(`its ${grants.length} grant tokens get 401`, grants.every((status) => status === 401));
        } catch (e) {
            check(`cleanup of ${account.userId}: ${reasonOf(e)}`, false);
            console.log(`  LEFTOVER? user ${account.userId} ${account.email}`);
        }
    }
}
// #endregion

async function run() {
    const email = `e2e+${randomBytes(4).toString('hex')}@example.com`;
    const password = 'correct horse battery staple';
    const recoveryCode = randomBytes(32).toString('hex'); // 256-bit, high entropy

    // --- anonymous signup: recovery code only, server stores opaque blobs ---
    const dek = randomBytes(32);
    const { cellKey, dataKey } = dekKeys(dek);

    const rc = splitAuth(stretchRecovery(recoveryCode));
    const wrapRc = aeadSeal(rc.kek, dek);

    console.log('register (email + recovery code)');
    const reg = await client().auth.register.mutate({
        email,
        authTokenRc: rc.authToken,
        wrappedDekRc: wrapRc.ciphertext, wrappedDekRcNonce: wrapRc.nonce,
    });
    const account: Account = { userId: reg.userId, email, sessions: [reg.token], grantTokens: [] };
    accounts.push(account);
    console.log(`  registered user ${reg.userId} (${email})`);
    check('register returns a session token', !!reg.token);

    // --- push two encrypted cells ---
    console.log('push');
    const mk = (date: string, hour: number, activity: number, feeling: number, t: number) => {
        const seal = aeadSeal(dataKey, Buffer.from(JSON.stringify({ activity, feeling, source: 'manual' })));
        return { cellId: cellId(cellKey, date, hour), ...seal, deleted: false, updatedAt: t };
    };
    const t0 = 1_700_000_000_000;
    await client(reg.token).entries.push.mutate({
        records: [mk('2026-05-28', 9, 3, 4, t0), mk('2026-05-28', 10, 6, 5, t0)],
    });

    // --- sign in with the recovery code on a "new device": unwrap DEK from rc blob ---
    console.log('signInWithCode (fresh device)');
    const signin = await client().auth.signInWithCode.mutate({ authTokenRc: rc.authToken });
    const dekFromRc = aeadOpen(rc.kek, signin.wrappedDekRc, signin.wrappedDekRcNonce);
    check('DEK unwrapped via recovery code equals original', dekFromRc.equals(dek));

    // --- pull + decrypt with the recovered DEK ---
    console.log('pull');
    const k2 = dekKeys(dekFromRc);
    account.sessions.push(signin.token);
    const login = signin; // alias: subsequent calls use this session token
    const pulled = await client(login.token).entries.pull.query({});
    check('pull returns both cells', pulled.records.length === 2);
    const decoded = pulled.records.map((r) => JSON.parse(aeadOpen(k2.dataKey, r.ciphertext, r.nonce).toString()));
    check('decrypted activity/feeling round-trips', decoded.some((d) => d.activity === 3 && d.feeling === 4));

    // --- last-write-wins: stale update ignored, newer wins ---
    console.log('LWW');
    await client(login.token).entries.push.mutate({ records: [mk('2026-05-28', 9, 0, 0, t0 - 1000)] });
    const afterStale = await client(login.token).entries.pull.query({});
    const cell9 = afterStale.records.find((r) => r.cellId === cellId(k2.cellKey, '2026-05-28', 9))!;
    check('stale write ignored', JSON.parse(aeadOpen(k2.dataKey, cell9.ciphertext, cell9.nonce).toString()).activity === 3);
    await client(login.token).entries.push.mutate({ records: [mk('2026-05-28', 9, 7, 1, t0 + 1000)] });
    const afterNew = await client(login.token).entries.pull.query({});
    const cell9b = afterNew.records.find((r) => r.cellId === cellId(k2.cellKey, '2026-05-28', 9))!;
    check('newer write wins', JSON.parse(aeadOpen(k2.dataKey, cell9b.ciphertext, cell9b.nonce).toString()).activity === 7);

    // --- per-record results: one bad record never fails the batch ---
    console.log('mixed batch');
    const good = mk('2026-06-01', 9, 1, 1, t0);
    const oversized = { ...mk('2026-06-01', 10, 1, 1, t0), ciphertext: 'A'.repeat(4097) };
    const malformed = { ...mk('2026-06-01', 11, 1, 1, t0), updatedAt: 'yesterday' as unknown as number };
    const nul = { ...mk('2026-06-01', 12, 1, 1, t0), nonce: 'a\0' };
    const mixed = await client(login.token).entries.push.mutate({
        records: [good, oversized, malformed, nul, null as unknown as typeof good],
    });
    check('one result per record', mixed.results.length === 5);
    check('results are accepted, too_large, bad_format x3',
        mixed.results.map((r) => (r.accepted ? 'ok' : r.reason)).join() === 'ok,too_large,bad_format,bad_format,bad_format');
    check('results name the cell', mixed.results[1].cellId === oversized.cellId);
    check('response carries no ciphertext', !JSON.stringify(mixed).includes(good.ciphertext) && !JSON.stringify(mixed).includes('AAAA'));
    const afterMixed = await client(login.token).entries.pull.query({});
    const stored = (r: { cellId: string }) => afterMixed.records.some((p) => p.cellId === r.cellId);
    check('only the good record is stored', stored(good) && !stored(oversized) && !stored(malformed) && !stored(nul));

    const allBad = await client(login.token).entries.push.mutate({ records: [oversized] });
    check('a batch of only refused records succeeds', allBad.ok && !allBad.results[0].accepted);
    const older = await client(login.token).entries.push.mutate({ records: [{ ...good, updatedAt: t0 - 1 }] });
    check('a write that loses last-write-wins counts as accepted', older.results[0].accepted);
    const twice = await client(login.token).entries.push.mutate({
        records: [mk('2026-06-02', 9, 1, 1, t0), mk('2026-06-02', 9, 2, 2, t0 + 1)],
    });
    check('a cell twice in one batch is accepted', twice.results.every((r) => r.accepted));

    console.log('request limits');
    const rejected = (records: (typeof good)[]) =>
        client(login.token).entries.push.mutate({ records }).then(() => false).catch(() => true);
    check('501 records rejected', await rejected(Array.from({ length: 501 }, () => good)));
    check('request over the body ceiling rejected', await rejected([{ ...good, ciphertext: 'A'.repeat(5 * 1024 * 1024) }]));

    // --- incremental pull cursor ---
    const latest = await client(login.token).entries.pull.query({});
    const since = await client(login.token).entries.pull.query({ since: latest.cursor, sinceId: latest.cursorId });
    check('pull(since=cursor) returns nothing new', since.records.length === 0);

    // --- add the optional email+password backup, then sign in with it on a fresh device ---
    console.log('addBackup + email/password login');
    const pw = splitAuth(stretch(password, email));
    const wrapPw = aeadSeal(pw.kek, dek);
    await client(reg.token).auth.addBackup.mutate({
        email,
        authTokenPw: pw.authToken,
        wrappedDekPw: wrapPw.ciphertext, wrappedDekPwNonce: wrapPw.nonce,
    });
    const status = await client(reg.token).auth.backupStatus.query();
    check('backupStatus reports the backup email', status.email === email);

    const pwLogin = await client().auth.login.mutate({ email, authTokenPw: pw.authToken });
    account.sessions.push(pwLogin.token);
    const dekFromPw = aeadOpen(pw.kek, pwLogin.wrappedDekPw, pwLogin.wrappedDekPwNonce);
    check('DEK unwrapped via email+password equals original', dekFromPw.equals(dek));

    const wrongLoginFails = await client().auth.login.mutate({ email, authTokenPw: 'deadbeef'.repeat(8) })
        .then(() => false).catch(() => true);
    check('wrong password rejected', wrongLoginFails);

    const wrongCodeFails = await client().auth.signInWithCode.mutate({ authTokenRc: 'deadbeef'.repeat(8) })
        .then(() => false).catch(() => true);
    check('wrong recovery code rejected', wrongCodeFails);

    // --- auth enforcement ---
    console.log('auth enforcement');
    const noToken = await client().entries.pull.query({}).then(() => false).catch(() => true);
    check('entries.pull rejected without token', noToken);

    await connectedApps(account);
}

async function main() {
    try {
        await run();
    } finally {
        await removeAccounts();
        console.log(`\n${pass} passed, ${fail} failed`);
    }
    process.exit(fail === 0 ? 0 : 1);
}

// #region connected apps: the app side seals, an external consumer pulls over REST
async function connectedApps(account: Account) {
    console.log('connected app');
    const api = client(account.sessions[0]);
    const consumer = grantCrypto.generateKeypair();
    const name = 'Secret Dashboard Name';
    const connect = grantCrypto.parseConnectString(grantCrypto.connectString(consumer.publicKey, name));

    const gk = grantCrypto.generateGrantKey();
    const token = grantCrypto.generateGrantToken();
    const keys = grantCrypto.deriveGrantKeys(gk);
    const dek = randomBytes(32);
    const { grantId } = await api.grants.create.mutate({
        consumerPubkey: grantCrypto.toHex(connect.publicKey),
        tokenHash: grantCrypto.hashGrantToken(token),
        wrappedKey: grantCrypto.wrapGrantKey(gk, connect.publicKey),
        ownerBlob: (() => {
            const nonce = randomBytes(24);
            // Opaque to the server; any AEAD output will do here.
            const sealed = aeadSeal(dek, Buffer.from(JSON.stringify({ name: connect.name })));
            return { ciphertext: dec(sealed.ciphertext).toString('hex'), nonce: nonce.toString('hex') };
        })(),
    });
    account.grantTokens.push(token);
    const grant = grantCrypto.grantString(grantId, token, grantCrypto.grantKeyFingerprint(gk));

    const note = 'private note text';
    const entry = (hour: number, t: number, activity: number | null = 3) => grantCrypto.sealRecord(
        keys,
        { recordId: grantCrypto.grantRecordId(keys, { kind: 'entry', date: '2026-5-28', hour }), updatedAt: t },
        activity === null ? null : { kind: 'entry', date: '2026-5-28', hour, activity, feeling: 4, source: 'manual' },
    );
    const t0 = 1_700_000_000_000;
    const pushed = await api.grants.push.mutate({
        grantId,
        records: [
            ...Array.from({ length: 24 }, (_, h) => entry(h, t0)),
            grantCrypto.sealRecord(
                keys,
                { recordId: grantCrypto.grantRecordId(keys, { kind: 'note', date: '2026-5-28' }), updatedAt: t0 },
                { kind: 'note', date: '2026-5-28', text: note },
            ),
        ],
    });
    check('25 sealed records accepted', pushed.results.every((r) => r.accepted) && pushed.results.length === 25);

    const origin = new URL(API_URL).origin;
    const sdk = new RightNowClient({ baseUrl: origin, grant, privateKey: consumer.privateKey });
    const first = await sdk.pull({ limit: 10 });
    check('first page: 10 records, more', first.records.length === 10 && first.more && !first.failed.length);
    const rest = await sdk.pullAll({ since: first.cursor });
    check('cursor paging returns the other 15', rest.records.length === 15);
    const all = [...first.records, ...rest.records];
    check('no record twice', new Set(all.map((r) => r.recordId)).size === 25);
    check('consumer unwraps and decrypts',
        all.filter((r) => r.kind === 'entry').length === 24
        && all.some((r) => r.kind === 'note' && r.text === note)
        && all.some((r) => r.kind === 'entry' && r.date === '2026-5-28' && r.hour === 9 && r.activity === 3 && r.feeling === 4));
    check('nothing new after the last cursor', (await sdk.pull({ since: rest.cursor })).records.length === 0);

    await api.grants.push.mutate({ grantId, records: [entry(9, t0 + 1, null)] });
    const delta = await sdk.pull({ since: rest.cursor });
    check('a cleared hour arrives as deleted', delta.records.length === 1 && delta.records[0].deleted);

    const wrongKey = new RightNowClient({ baseUrl: origin, grant, privateKey: grantCrypto.generateKeypair().privateKey });
    check('wrong private key fails', await wrongKey.pull().then(() => false).catch(() => true));
    const listed = await api.grants.list.query();
    check('list shows the last read', listed.length === 1 && !!listed[0].lastPullAt);

    check('history starts incomplete', listed[0].backfillComplete === false);
    await api.grants.backfillComplete.mutate({ grantId });
    check('history marked complete', (await api.grants.list.query())[0].backfillComplete);

    const swapped = new RightNowClient({
        baseUrl: origin, privateKey: consumer.privateKey,
        // A server that substitutes its own grant key for the user's.
        grant,
        fetch: async (url, init) => (url.endsWith('/v1/grant')
            ? Response.json({ grantId, wrappedKey: grantCrypto.wrapGrantKey(grantCrypto.generateGrantKey(), consumer.publicKey) })
            : fetch(url, init)),
    });
    check('a substituted grant key is refused',
        await swapped.pull().then(() => false).catch((e: unknown) => String(e).includes('does not match the grant code')));
    const flipped = new RightNowClient({
        baseUrl: origin, grant, privateKey: consumer.privateKey,
        // A server that turns a live record into a deletion.
        fetch: async (url, init) => {
            const res = await fetch(url, init);
            if (!url.includes('/records')) return res;
            const page = (await res.json()) as { records: { deleted: boolean }[] };
            page.records[0].deleted = !page.records[0].deleted;
            return Response.json(page);
        },
    });
    check('an altered delete flag is refused', (await flipped.pull()).failed.length === 1);

    const tables = async () => {
        const pool = new Pool({
            user: process.env.DB_USER, password: process.env.DB_PASSWORD, host: process.env.DB_HOST,
            port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
        });
        const grants = (await pool.query('select * from grants where id = $1', [grantId])).rows;
        const records = (await pool.query('select * from grant_records where grant_id = $1', [grantId])).rows;
        await pool.end();
        return { grants, records };
    };
    if (process.env.DB_HOST) {
        const rows = await tables();
        const dump = JSON.stringify(rows);
        const plain = ['2026-5-28', '2026-05-28', '"hour"', '"date"', name, note, 'manual', 'feeling', token, grantCrypto.toHex(gk)];
        const inHex = plain.map((p) => Buffer.from(p).toString('hex'));
        check('tables hold the 25 records', rows.grants.length === 1 && rows.records.length === 25);
        check('no plaintext date, hour, name, note, token or key in either table',
            [...plain, ...inHex].every((p) => !dump.includes(p)));
    } else console.log('  - table inspection skipped (no DB_HOST)');

    await api.grants.revoke.mutate({ grantId });
    const after = await sdk.pull().then(() => 0).catch((e: unknown) => (e instanceof RightNowError ? e.status : -1));
    check('revoked token gets 401', after === 401);
    if (process.env.DB_HOST) check('revoke deleted the records', (await tables()).records.length === 0);
}
// #endregion

main().catch((e) => { console.error(e); process.exit(1); });
