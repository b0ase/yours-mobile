/** The sealed copy, the signed request and the merge rules, on their own. */
import { describe, expect, test } from 'bun:test';
import { PrivateKey, Utils } from '@bsv/sdk';
import { getCopy, putCopy, signedRequest, type Line } from './client';
import { BackupError, MAX_BUNDLE } from './protocol';
import {
  bundleText,
  DELETE_KEEP_MS,
  hasShrunk,
  mergeRecords,
  parseBundle,
  recordsText,
  tally,
  tidy,
  type BackupRecord,
  type Records,
} from './records';
import { openRecords, sealRecords } from './seal';
import { looksLikeKeys } from './secrets';
import { makeWorld, ORIGIN } from './testServer';

const owner = PrivateKey.fromRandom();
const rec = (id: string, v: unknown, at = 1, dev = 'a'): BackupRecord => ({ id, v, at, dev });
const of = (...r: BackupRecord[]): Records => new Map(r.map((x) => [x.id, x]));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof BackupError ? e.code : String(e);
  }
  return 'no error';
};

describe('sealing', () => {
  const records = of(rec('x||1', { name: 'plain text' }), rec('x||2', null, 5));

  test('opens again with the same key and number, and with nothing else', async () => {
    const s = await sealRecords(records, owner, 7);
    expect(recordsText(await openRecords(s, owner, 7))).toBe(recordsText(records));
    expect(s).not.toContain('plain text');
    expect(await code(openRecords(s, owner, 8))).toBe('damaged');
    expect(await code(openRecords(s, PrivateKey.fromRandom(), 7))).toBe('damaged');
  });

  test('every part of the header is bound to it', async () => {
    const s = JSON.parse(await sealRecords(records, owner, 7));
    const other = PrivateKey.fromRandom().toPublicKey().toString();
    expect(await code(openRecords(JSON.stringify({ ...s, n: 8 }), owner, 8))).toBe('damaged');
    expect(await code(openRecords(JSON.stringify({ ...s, key: other }), owner, 7))).toBe('damaged');
    expect(await code(openRecords(JSON.stringify({ ...s, salt: s.iv }), owner, 7))).toBe('damaged');
    expect(await code(openRecords(JSON.stringify({ ...s, kind: 'bwallet-accounts' }), owner, 7))).toBe('damaged');
    expect(await code(openRecords(JSON.stringify({ ...s, ct: s.ct.slice(0, -4) + 'AAAA' }), owner, 7))).toBe('damaged');
    expect(await code(openRecords(JSON.stringify({ ...s, v: 2 }), owner, 7))).toBe('newer');
    for (const bad of ['', 'null', '[]', '{}']) expect(await code(openRecords(bad, owner, 7))).toBe('damaged');
  });

  test('comes in 16 KB steps, with a fresh salt and iv each time', async () => {
    const bytes = async (r: Records) => {
      const s = JSON.parse(await sealRecords(r, owner, 1));
      return { ...s, len: Buffer.from(s.ct, 'base64url').length };
    };
    const [a, b] = [await bytes(records), await bytes(of(rec('x||1', 'y'.repeat(9000))))];
    expect(a.len).toBe(16 * 1024 + 16);
    expect(b.len).toBe(a.len);
    expect((await bytes(of(rec('x||1', 'y'.repeat(17_000))))).len).toBe(32 * 1024 + 16);
    expect(a.salt).not.toBe(b.salt);
    expect(a.iv).not.toBe(b.iv);
  });
});

describe('records', () => {
  test('the newest wins, ties by device, an exact tie changes nothing, whatever the order', () => {
    const a = of(rec('1', 'old', 1), rec('2', 'a', 5, 'a'), rec('3', 'same', 5, 'a'));
    const b = of(rec('1', 'new', 2), rec('2', 'b', 5, 'b'), rec('4', null, 9));
    expect(recordsText(mergeRecords(a, b))).toBe(recordsText(mergeRecords(b, a)));
    expect(mergeRecords(a, b).get('1')?.v).toBe('new');
    expect(mergeRecords(a, b).get('2')?.v).toBe('b');
    expect(mergeRecords(a, b).get('4')?.v).toBeNull();
  });

  test('deletes are kept 180 days; a time in the future becomes now', () => {
    const now = DELETE_KEEP_MS * 3;
    const t = tidy(
      of(rec('1', null, now - DELETE_KEEP_MS), rec('2', null, now - DELETE_KEEP_MS - 1), rec('3', 1, now + 9)),
      now,
    );
    expect([...t.keys()]).toEqual(['1', '3']);
    expect(t.get('3')?.at).toBe(now);
  });

  test('a card that was joined into another one is remembered for good: a later join of it needs the date', () => {
    const [now, old] = [DELETE_KEEP_MS * 9, 5];
    const gone = (id: string, field: string) => ({
      ...rec(id, null, old),
      f: { [field]: { s: [[old, 'a', 0, 'x']] } },
    });
    expect([...tidy(of(gone('joined', 'was|>'), gone('removed', '#')), now).keys()]).toEqual(['joined']);
  });

  test('one bad record, or the same one twice, and the copy is not used', () => {
    const good = bundleText(of(rec('1', 'x')));
    expect((parseBundle(good) as Records).size).toBe(1);
    const make = (...r: unknown[]) => JSON.stringify({ v: 1, records: r });
    for (const bad of [
      make({ id: '1', v: 1, at: 1 }),
      make({ id: '1', at: 1, dev: 'a' }),
      make({ id: '', v: 1, at: 1, dev: 'a' }),
      make({ id: '1', v: 1, at: '1', dev: 'a' }),
      make(rec('1', 1), rec('1', 2)),
      '{"v":1}',
      'x',
    ])
      expect(parseBundle(bad)).toBeNull();
    expect(parseBundle('{"v":2,"records":[]}')).toBe('newer');
  });

  test('shrunk is under half, of contacts or of everything', () => {
    const t = (contacts: number, records: number) => ({ contacts, records });
    expect(hasShrunk(t(4, 10), t(2, 5))).toBe(false);
    expect(hasShrunk(t(4, 10), t(1, 10))).toBe(true);
    expect(hasShrunk(t(0, 10), t(0, 4))).toBe(true);
    expect(tally(of(rec('contact||a', 1), rec('contact||b', null), rec('x||1', 1), rec('x||#order', ['1'])))).toEqual(
      t(1, 2),
    );
  });
});

test('keys and recovery words are recognised anywhere in a value', () => {
  expect(looksLikeKeys({ a: [{ b: `see ${owner.toWif()}` }] })).toBe(true);
  expect(
    looksLikeKeys({
      body: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    }),
  ).toBe(true);
  expect(
    looksLikeKeys({ txid: 'ab'.repeat(32), body: 'See you at the market on Friday, bring the apples and the red box' }),
  ).toBe(false);
});

test('a public key or transaction id with the look of a private key is not one; a real one is found wherever it stands', () => {
  // About 1 public key in 2,000 has the shape: 51 letters in a row that a private key could have.
  const key = '028e90df605bbe45d96e81836c55b5ca494a314c48f35e435a769c693514ea078c';
  const tx = `7${key.slice(3)}`.slice(0, 64);
  for (const s of [key, key.slice(2), tx, `${tx}_0`]) {
    expect(s).toMatch(/[5KL][1-9A-HJ-NP-Za-km-z]{50}/);
    expect(looksLikeKeys({ from: [{ acct: s }] })).toBe(false);
  }
  const wif = owner.toWif();
  const old = Utils.toBase58Check(owner.toArray('be', 32), [0x80]); // as wallets wrote them at first
  expect(old).toMatch(/^5/);
  for (const w of [wif, old])
    for (const s of [w, `key:${w}`, `key${w}`, `${w}9`, `${key} ${w}`, `L${w}`])
      expect(looksLikeKeys({ notes: s })).toBe(true);
});

describe('requests', () => {
  const line = (w: ReturnType<typeof makeWorld>, over: Partial<Line> = {}): Line => ({
    fetch: w.fetch,
    owner,
    origin: ORIGIN,
    now: () => w.clock.t,
    ...over,
  });

  test('a request is good once, for one server, one body and a few minutes', async () => {
    const w = makeWorld();
    const q = await signedRequest(owner, ORIGIN, 'put', { expect: 0, bundle: 'x' }, w.clock.t);
    expect((await w.server.handle({ ...q, payload: '{"expect":0,"bundle":"y"}' }))[1].error).toBe('bad-signature');
    expect((await w.server.handle({ ...q, op: 'delete' }))[1].error).toBe('bad-signature');
    expect((await w.server.handle(q))[0]).toBe(200);
    expect((await w.server.handle(q))[1].error).toBe('replay');
    const elsewhere = await signedRequest(owner, 'https://evil.test', 'get', {}, w.clock.t);
    expect((await w.server.handle(elsewhere))[1].error).toBe('bad-signature');
    const old = await signedRequest(owner, ORIGIN, 'get', {}, w.clock.t - 6 * 60_000);
    expect((await w.server.handle(old))[1].error).toBe('clock');
  });

  test('a strange answer is never read as "there is no backup"', async () => {
    const w = makeWorld();
    const says = (status: number, text: string) => line(w, { fetch: async () => new Response(text, { status }) });
    expect(await code(getCopy(says(200, '<html>Sign in to Wi-Fi</html>')))).toBe('server');
    expect(await code(getCopy(says(200, '{}')))).toBe('server');
    expect(await code(getCopy(says(200, '{"n":4,"size":0,"bundle":null}')))).toBe('server');
    expect(await code(getCopy(says(500, '{}')))).toBe('server');
    expect(await code(getCopy(says(429, '{}')))).toBe('busy');
    expect(await code(putCopy(says(503, '{"error":"full"}'), 0, 'x', false))).toBe('full');
    expect(await code(getCopy(says(503, '{"error":"not-available"}')))).toBe('later');
    expect(await code(getCopy(says(503, '<html>')))).toBe('later');
    expect(await code(putCopy(says(200, '{"n":9}'), 0, 'x', false))).toBe('server');
  });

  test('a copy over 4 MB is not sent', async () => {
    const w = makeWorld();
    expect(await code(putCopy(line(w), 0, 'x'.repeat(MAX_BUNDLE + 1), false))).toBe('too-big');
    expect(w.net.ops).toEqual([]);
  });
});
