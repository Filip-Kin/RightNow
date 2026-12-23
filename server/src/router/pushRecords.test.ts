// Run: bun test src/
import { expect, test } from 'bun:test';
import { checkRecords, type PushResult } from './pushRecords';

const rec = (cellId: string, extra: Record<string, unknown> = {}) =>
    ({ cellId, ciphertext: 'ab'.repeat(72), nonce: 'cd'.repeat(24), deleted: false, updatedAt: 1000, ...extra });
const reasons = (results: PushResult[]) => results.map((r) => (r.accepted ? 'ok' : r.reason));

test('a mixed batch gets one result per record and keeps only the good ones', () => {
    const { rows, results, refusals } = checkRecords([
        rec('good'),
        rec('big', { ciphertext: 'a'.repeat(4097) }),
        rec('bad', { updatedAt: 'yesterday' }),
        rec('nul', { nonce: 'a\0' }),
        rec('future', { updatedAt: 1e15 }),
        null,
        rec('x'.repeat(129)),
        rec('edge', { ciphertext: 'a'.repeat(4096) }),
    ]);
    expect(reasons(results)).toEqual(['ok', 'too_large', 'bad_format', 'bad_format', 'bad_format', 'bad_format', 'too_large', 'ok']);
    expect(results.map((r) => r.cellId)).toEqual(['good', 'big', 'bad', 'nul', 'future', null, null, 'edge']);
    expect(rows.map((r) => r.cellId)).toEqual(['good', 'edge']);
    expect(refusals[0]).toEqual({ cellId: 'big', reason: 'too_large', ciphertextLength: 4097, nonceLength: 48 });
});

test('no result or refusal carries record content', () => {
    const secret = 'f00dfeed'.repeat(600);
    const { results, refusals } = checkRecords([rec('big', { ciphertext: secret }), rec(secret)]);
    expect(JSON.stringify([results, refusals])).not.toContain('f00dfeed');
});

test('a cell sent twice is stored once, newest copy, and both count as accepted', () => {
    const { rows, results } = checkRecords([rec('c', { updatedAt: 2000 }), rec('c', { updatedAt: 1000 })]);
    expect(rows.map((r) => r.updatedAt)).toEqual([2000]);
    expect(reasons(results)).toEqual(['ok', 'ok']);
});
