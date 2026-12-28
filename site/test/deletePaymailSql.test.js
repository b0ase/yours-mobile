// Runs migrations/20261228_paymail_delete_waiting.sql for real, on an in-memory Postgres (pglite). pglite is not a
// dependency here: set PGLITE_PATH to its dist/index.js to run these; without it only the shape checks run.
import { beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const read = (name) => fs.readFileSync(path.join(import.meta.dir, '..', '..', 'migrations', name), 'utf8');
const NAME = '20261228_paymail_delete_waiting.sql';
const sql = read(NAME);
const code = sql
  .split('\n')
  .filter((l) => !/^\s*--/.test(l))
  .join('\n');

describe(`migrations/${NAME}: shape`, () => {
  test('not run yet, one transaction, only our server may call it', () => {
    expect(sql.split('\n')[0]).toContain('NOT RUN YET');
    expect(code.match(/^begin;$/gm)?.length).toBe(1);
    expect(code.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    const fn = 'public.bwallet_delete_paymail(text, integer)';
    expect(code).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${fn} to service_role;`);
    expect(code).toContain('security invoker');
  });

  test('the rows are locked, names first, before anything is counted or deleted', () => {
    const names = code.indexOf(
      'from public.bwallet_paymail_aliases where identity_key = p_key order by alias for update',
    );
    const pays = code.indexOf(
      'from public.bwallet_paymail_payments where identity_key = p_key order by reference for update',
    );
    expect(names).toBeGreaterThan(0);
    expect(pays).toBeGreaterThan(names);
    expect(code.indexOf('select count(*)')).toBeGreaterThan(pays);
    expect(code.indexOf('delete from')).toBeGreaterThan(code.indexOf("'reason', 'waiting'"));
  });
});

const ANN = '02' + 'aa'.repeat(32);
const BOB = '03' + 'bb'.repeat(32);
const TX = 'cc'.repeat(32);

describe.skipIf(!process.env.PGLITE_PATH)(`migrations/${NAME}: run`, () => {
  let db;
  let n = 0;
  const pay = (key, alias, status, { txid = null, age = '1 day', sats = 1000 } = {}) =>
    db.query(
      `insert into bwallet_paymail_payments (reference, alias, identity_key, satoshis, outputs, status, txid, created_at)
       values ($1, $2, $3, $4, '[]', $5, $6, now() - $7::interval)`,
      [(++n).toString(16).padStart(32, '0'), alias, key, sats, status, txid, age],
    );
  const del = async (key, accept) =>
    (await db.query('select bwallet_delete_paymail($1, $2) as r', [key, accept ?? null])).rows[0].r;
  const left = async (key) => {
    const count = async (t) =>
      (await db.query(`select count(*)::int as n from ${t} where identity_key = $1`, [key])).rows[0].n;
    return [
      await count('bwallet_paymail_aliases'),
      await count('bwallet_paymail_payments'),
      await count('bwallet_paymail_forwards'),
    ];
  };

  beforeEach(async () => {
    const { PGlite } = await import(process.env.PGLITE_PATH);
    db = new PGlite();
    // pglite's bundle has no citext here: plain text is enough, names are stored lower-case.
    const base = read('20261001_bwallet_paymail.sql')
      .replace(/^create extension.*$/m, 'create domain citext as text;')
      .replace('identity_key text not null unique', 'identity_key text not null');
    await db.exec('create role anon; create role authenticated; create role service_role;');
    await db.exec(base);
    await db.exec(
      'create table bwallet_paymail_forwards (from_alias text primary key, to_alias text, identity_key text)',
    );
    await db.exec('grant select, insert, update, delete on bwallet_paymail_forwards to service_role');
    await db.exec(sql);
    await db.exec(sql); // safe to run twice
    for (const [a, k] of [
      ['ann', ANN],
      ['ann-2', ANN],
      ['bob', BOB],
    ])
      await db.query('insert into bwallet_paymail_aliases (alias, identity_key) values ($1, $2)', [a, k]);
    await db.query("insert into bwallet_paymail_forwards values ('old-ann', 'ann', $1)", [ANN]);
    await pay(BOB, 'bob', 'received', { txid: TX });
  }, 30_000);

  test('nothing waiting: every name, record and forward of this wallet goes, nobody else’s', async () => {
    await pay(ANN, 'ann', 'collected', { txid: TX });
    await pay(ANN, 'ann', 'pending');
    await pay(ANN, 'ann-2', 'expired');
    expect(await del(ANN.toUpperCase().replace('0X', '0x'))).toMatchObject({ deleted: true, aliases: 2, payments: 3 });
    expect(await left(ANN)).toEqual([0, 0, 0]);
    expect(await left(BOB)).toEqual([1, 1, 0]);
  });

  test('received or unconfirmed payments on any of its names refuse, all of them counted', async () => {
    for (let i = 0; i < 60; i++) await pay(ANN, 'ann', 'received', { txid: TX });
    await pay(ANN, 'ann-2', 'pending', { txid: TX, sats: 5, age: '30 days' });
    const before = await left(ANN);
    expect(await del(ANN)).toEqual({ deleted: false, reason: 'waiting', waiting: 61, satoshis: 60005, arriving: 0 });
    expect(await left(ANN)).toEqual(before);
  });

  test('an address given out in the last five minutes refuses; an older one does not', async () => {
    await pay(ANN, 'ann', 'pending', { age: '6 minutes' });
    await pay(ANN, 'ann', 'pending', { age: '4 minutes' });
    expect(await del(ANN)).toEqual({ deleted: false, reason: 'waiting', waiting: 0, satoshis: 0, arriving: 1 });
    expect((await del(ANN, 0)).deleted).toBe(true);
  });

  test('delete anyway covers the number agreed to and no more', async () => {
    await pay(ANN, 'ann', 'received', { txid: TX });
    await pay(ANN, 'ann', 'pending', { txid: TX });
    expect((await del(ANN, 1)).deleted).toBe(false);
    expect((await del(ANN, 0)).deleted).toBe(false);
    expect(await left(ANN)).toEqual([2, 2, 1]);
    expect(await del(ANN, 2)).toMatchObject({ deleted: true, waiting: 2, payments: 2 });
  });

  test('another wallet’s records on one of these names: refused, nothing deleted', async () => {
    await pay(BOB, 'ann', 'collected', { txid: TX });
    await pay(ANN, 'ann', 'collected', { txid: TX });
    expect(await del(ANN)).toEqual({ deleted: false, reason: 'blocked' });
    expect(await left(ANN)).toEqual([2, 1, 1]);
  });

  test('claimed reservations are released once that table exists', async () => {
    await db.exec(
      'create table bwallet_paymail_reservations (id int, claimed_key text, released_at timestamptz, updated_at timestamptz)',
    );
    await db.query('insert into bwallet_paymail_reservations values (1, $1, null, null), (2, $2, null, null)', [
      ANN,
      BOB,
    ]);
    await del(ANN);
    const r = await db.query('select id from bwallet_paymail_reservations where released_at is not null');
    expect(r.rows).toEqual([{ id: 1 }]);
  });

  test('a bad key or count is an error; the server role may call it, others may not', async () => {
    await expect(del('nope')).rejects.toThrow('bad key');
    await expect(del(ANN, -1)).rejects.toThrow('bad count');
    await db.exec('set role service_role');
    expect((await del(ANN)).deleted).toBe(true);
    await db.exec('set role anon');
    await expect(del(BOB)).rejects.toThrow('permission denied');
    await db.exec('reset role');
  });
});
