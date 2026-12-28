// Runs migrations/20261228_paymail_delete_waiting.sql on a throwaway Postgres (fixtures/throwawayPostgres.js), with two
// connections at once where the order matters. Without Postgres on the machine only the shape checks run, except in CI,
// where that is a failure.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { findPostgres, startPostgres } from './fixtures/throwawayPostgres.js';

const read = (name) => fs.readFileSync(path.join(import.meta.dir, '..', '..', 'migrations', name), 'utf8');
const NAME = '20261228_paymail_delete_waiting.sql';
const sql = read(NAME);

test(`${NAME}: not run yet, one transaction, only our server may call it`, () => {
  const code = sql
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n');
  expect(sql.split('\n')[0]).toContain('NOT RUN YET');
  expect(code.match(/^begin;$/gm)?.length).toBe(1);
  expect(code.match(/^commit;$/gm)?.length).toBe(1);
  expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
  const fn = 'public.bwallet_delete_paymail(text, text, text[], text[], bigint)';
  expect(code).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
  expect(code).toContain(`grant execute on function ${fn} to service_role;`);
  expect(code).toContain('security invoker');
  // Before the first statement that locks a table: live payments are not to queue behind it.
  expect(code).toMatch(/begin;\nset local lock_timeout = '3s';\n\nalter table/);
});

const ANN = '02' + 'aa'.repeat(32);
const BOB = '03' + 'bb'.repeat(32);
const TX = 'cc'.repeat(32);
const TX2 = 'dd'.repeat(32);
const bin = findPostgres();
if (!bin && !process.env.CI) console.log(`${NAME}: no Postgres on this machine, so the SQL itself was not run`);
test.skipIf(!process.env.CI)(`${NAME}: CI has a Postgres to run it on`, () => expect(bin).not.toBeNull());

describe.skipIf(!bin)(`${NAME}: run`, () => {
  let pg;
  let a; // two sessions
  let b;
  let look; // and one to watch them
  let n = 0;
  beforeAll(async () => {
    pg = startPostgres(bin);
    [a, b, look] = [pg.connect(), pg.connect(), pg.connect()];
    await a.unsafe('create role anon; create role authenticated; create role service_role;');
    await a.unsafe(read('20261001_bwallet_paymail.sql'));
    // As on live: a wallet may have several names, and a forward per old one.
    await a.unsafe(`alter table bwallet_paymail_aliases drop constraint bwallet_paymail_aliases_identity_key_key;
      create table bwallet_paymail_forwards (from_alias citext primary key, to_alias citext, identity_key text);
      grant select, insert, update, delete on bwallet_paymail_forwards to service_role;`);
    await a.unsafe(sql);
    await a.unsafe(sql); // safe to run twice
  }, 60_000);
  afterAll(() => pg?.stop());

  const pay = async (
    key,
    alias,
    status,
    { txid = null, age = '1 day', sats = 1000, missing = null, since = '2 days', looked = '1 minute' } = {},
  ) => {
    const ref = (++n).toString(16).padStart(32, '0');
    await a.unsafe(
      `insert into bwallet_paymail_payments
         (reference, alias, identity_key, satoshis, outputs, status, txid, created_at,
          missing_txid, missing_since, missing_checked_at)
       values ($1, $2, $3, $4, '[]', $5, $6, now() - $7::interval, $8, now() - $9::interval, now() - $10::interval)`,
      [ref, alias, key, sats, status, txid, age, missing, missing && since, missing && looked],
    );
    return ref;
  };
  /** As the server calls it. `agreed`: an earlier refusal, or parts of one. */
  const del = async (key, { alias = null, agreed = null, on = a } = {}) => {
    const list = (l) => (l ? `{${l.join(',')}}` : null);
    return (
      await on.unsafe('select bwallet_delete_paymail($1, $2, $3::text[], $4::text[], $5::bigint) as r', [
        ...[key, alias, list(agreed?.references), list(agreed?.arriving_references), agreed?.satoshis ?? null],
      ])
    )[0].r;
  };
  const left = async (key) => {
    const count = async (t) =>
      (await a.unsafe(`select count(*)::int as n from ${t} where identity_key = $1`, [key]))[0].n;
    return [
      await count('bwallet_paymail_aliases'),
      await count('bwallet_paymail_payments'),
      await count('bwallet_paymail_forwards'),
    ];
  };
  const closing = async (alias) =>
    (await a.unsafe('select closing_at from bwallet_paymail_aliases where alias = $1', [alias]))[0].closing_at;

  beforeEach(async () => {
    await a.unsafe('delete from bwallet_paymail_payments; delete from bwallet_paymail_aliases;');
    await a.unsafe('delete from bwallet_paymail_forwards;');
    for (const [alias, k] of [
      ['ann', ANN],
      ['ann-2', ANN],
      ['bob', BOB],
    ])
      await a.unsafe('insert into bwallet_paymail_aliases (alias, identity_key) values ($1, $2)', [alias, k]);
    await a.unsafe("insert into bwallet_paymail_forwards values ('old-ann', 'ann', $1)", [ANN]);
    await pay(BOB, 'bob', 'received', { txid: TX });
  });

  test('nothing waiting: every name, record and forward of this wallet goes, nobody else’s', async () => {
    await pay(ANN, 'ann', 'collected', { txid: TX });
    await pay(ANN, 'ann', 'pending');
    await pay(ANN, 'ann-2', 'expired');
    expect(await del(ANN.toUpperCase())).toMatchObject({ deleted: true, aliases: 2, payments: 3 });
    expect(await left(ANN)).toEqual([0, 0, 0]);
    expect(await left(BOB)).toEqual([1, 1, 0]);
  });

  test('unlinking one name takes that name and its records only', async () => {
    await pay(ANN, 'ann', 'received', { txid: TX });
    await pay(ANN, 'ann-2', 'collected', { txid: TX });
    expect(await del(ANN, { alias: 'Ann-2' })).toMatchObject({ deleted: true, aliases: 1, payments: 1 });
    expect(await left(ANN)).toEqual([1, 1, 1]);
    const agreed = await del(ANN, { alias: 'ann' });
    expect(agreed).toMatchObject({ deleted: false, reason: 'waiting', waiting: 1 });
    expect(await del(ANN, { alias: 'bob' })).toEqual({ deleted: false, reason: 'gone' });
    expect(await del(ANN, { alias: 'ann', agreed })).toMatchObject({ deleted: true });
    expect(await left(BOB)).toEqual([1, 1, 0]);
  });

  test('received or unconfirmed payments refuse, all of them counted, on every name', async () => {
    await Promise.all(Array.from({ length: 60 }, () => pay(ANN, 'ann', 'received', { txid: TX, missing: TX })));
    await pay(ANN, 'ann-2', 'pending', { txid: TX, sats: 5, age: '60 days' });
    const before = await left(ANN);
    const counts = { waiting: 61, unconfirmed: 1, satoshis: 60005, arriving: 0 };
    const r = await del(ANN);
    expect(r).toMatchObject({ deleted: false, reason: 'waiting', ...counts, arriving_references: [] });
    expect(r.references.length).toBe(61);
    expect(await left(ANN)).toEqual(before);
  });

  test('a delivery stops counting a full day after it was first found missing, while it still is', async () => {
    const held = (o) => pay(ANN, 'ann', 'pending', { txid: TX, age: '60 days', missing: TX, ...o });
    const counts = async (o) => {
      const ref = await held(o);
      const r = await del(ANN, { alias: 'ann' });
      if (r.deleted)
        await a.unsafe("insert into bwallet_paymail_aliases (alias, identity_key) values ('ann', $1)", [ANN]);
      else await a.unsafe('delete from bwallet_paymail_payments where reference = $1', [ref]);
      return !r.deleted;
    };
    expect(await counts({ since: '1 day' })).toBe(false);
    expect(await counts({ since: '23 hours 59 minutes' })).toBe(true);
    expect(await counts({ since: null })).toBe(true);
    expect(await counts({ looked: '6 minutes' })).toBe(true);
    expect(await counts({ looked: null })).toBe(true);
    expect(await counts({ missing: null })).toBe(true);
    expect(await counts({ missing: TX2, age: '1 minute' })).toBe(true); // another transaction took its place
    // Beside one that counts, it is in none of the figures; a received one always counts.
    await held({ since: '1 day' });
    const ref = await pay(ANN, 'ann', 'received', { txid: TX, sats: 7, missing: TX });
    const rest = { waiting: 1, unconfirmed: 0, satoshis: 7, arriving: 0, references: [ref] };
    expect(await del(ANN)).toMatchObject({ deleted: false, ...rest });
  });

  test('an address given out in the last 15 minutes refuses; an older one does not', async () => {
    await pay(ANN, 'ann', 'pending', { age: '16 minutes' });
    const ref = await pay(ANN, 'ann', 'pending', { age: '14 minutes' });
    expect(await del(ANN)).toMatchObject({ reason: 'waiting', waiting: 0, arriving: 1 });
    await a.unsafe(
      "update bwallet_paymail_payments set created_at = now() - interval '15 minutes' where reference = $1",
      [ref],
    );
    expect((await del(ANN)).deleted).toBe(true);
  });

  test('only something unsettled closes the names, once per half hour, and only the names asked about', async () => {
    const ref = await pay(ANN, 'ann', 'received', { txid: TX });
    await del(ANN);
    expect(await closing('ann')).toBeNull();
    await a.unsafe("update bwallet_paymail_payments set status = 'pending' where reference = $1", [ref]);
    await del(ANN, { alias: 'ann' });
    const first = await closing('ann');
    expect(first).not.toBeNull();
    expect(await closing('ann-2')).toBeNull();
    await a.unsafe("update bwallet_paymail_aliases set closing_at = now() - interval '10 minutes' where alias = 'ann'");
    const kept = await closing('ann');
    await del(ANN);
    expect(await closing('ann')).toEqual(kept);
    await a.unsafe("update bwallet_paymail_aliases set closing_at = now() - interval '31 minutes'");
    await del(ANN);
    expect(Date.now() - (await closing('ann')).getTime()).toBeLessThan(60_000);
    expect(await closing('ann-2')).toEqual(await closing('ann'));
    expect(Date.now() - (await closing('bob')).getTime()).toBeGreaterThan(30 * 60_000);
  });

  test('delete anyway covers exactly what was shown: those payments, up to that total', async () => {
    const one = await pay(ANN, 'ann', 'received', { txid: TX, sats: 10 });
    const two = await pay(ANN, 'ann', 'pending', { txid: TX, sats: 20 });
    const three = await pay(ANN, 'ann', 'pending', { age: '1 minute', sats: 5000 });
    const shown = await del(ANN);
    expect(shown).toMatchObject({ satoshis: 30, references: [one, two], arriving_references: [three] });
    for (const part of [
      { references: [one] },
      { references: [one, three] },
      { arriving_references: [] },
      { satoshis: 29 },
      { satoshis: null },
      { references: null },
    ])
      expect((await del(ANN, { agreed: { ...shown, ...part } })).deleted).toBe(false);
    expect(await left(ANN)).toEqual([2, 3, 1]);
    expect(await del(ANN, { agreed: shown })).toMatchObject({ deleted: true, waiting: 2, arriving: 1, payments: 3 });
  });

  test('a new payment in the place of an agreed one is a fresh question; fewer than agreed is not', async () => {
    const small = await pay(ANN, 'ann', 'received', { txid: TX, sats: 10 });
    const agreed = await del(ANN);
    await a.unsafe("update bwallet_paymail_payments set status = 'collected' where reference = $1", [small]);
    const big = await pay(ANN, 'ann', 'received', { txid: TX, sats: 9 });
    expect(await del(ANN, { agreed })).toMatchObject({ deleted: false, waiting: 1, satoshis: 9, references: [big] });
    await a.unsafe("update bwallet_paymail_payments set status = 'collected' where reference = $1", [big]);
    expect((await del(ANN, { agreed })).deleted).toBe(true);
  });

  test('an agreed address that has been paid since is not covered; an agreed payment that was let go is', async () => {
    const ref = await pay(ANN, 'ann', 'pending', { age: '1 minute' });
    const agreed = await del(ANN, { alias: 'ann' });
    for (const status of ['pending', 'received']) {
      await a.unsafe('update bwallet_paymail_payments set txid = $2, status = $3 where reference = $1', [
        ref,
        TX,
        status,
      ]);
      expect((await del(ANN, { alias: 'ann', agreed })).deleted).toBe(false);
      expect((await del(ANN, { agreed })).deleted).toBe(false);
    }
    const paid = await del(ANN);
    await a.unsafe("update bwallet_paymail_payments set txid = null, status = 'pending' where reference = $1", [ref]);
    expect((await del(ANN, { agreed: paid })).deleted).toBe(true);
  });

  test('not even when the total is the same', async () => {
    const seen = await pay(ANN, 'ann', 'received', { txid: TX });
    const ref = await pay(ANN, 'ann', 'pending', { age: '1 minute' });
    const agreed = await del(ANN);
    await a.unsafe("update bwallet_paymail_payments set status = 'collected' where reference = $1", [seen]);
    await a.unsafe("update bwallet_paymail_payments set status = 'received', txid = $2 where reference = $1", [
      ref,
      TX,
    ]);
    expect(await del(ANN, { agreed })).toMatchObject({ deleted: false, waiting: 1, satoshis: agreed.satoshis });
  });

  test('with more than 500 there is no list, so nothing to agree to', async () => {
    await a.unsafe(
      `insert into bwallet_paymail_payments (reference, alias, identity_key, satoshis, outputs, status, txid)
       select md5(i::text), 'ann', $1, 1, '[]', 'received', $2 from generate_series(1, 500) i`,
      [ANN, TX],
    );
    expect((await del(ANN)).references.length).toBe(500);
    await pay(ANN, 'ann', 'pending', { age: '1 minute' });
    expect(await del(ANN)).toMatchObject({ waiting: 500, arriving: 1, references: null, arriving_references: null });
  });

  test('another wallet’s records on one of these names: refused, nothing deleted', async () => {
    await pay(BOB, 'ann', 'collected', { txid: TX });
    await pay(ANN, 'ann', 'collected', { txid: TX });
    expect(await del(ANN)).toEqual({ deleted: false, reason: 'blocked' });
    expect(await del(ANN, { alias: 'ann' })).toEqual({ deleted: false, reason: 'blocked' });
    expect(await left(ANN)).toEqual([2, 1, 1]);
    expect((await del(ANN, { alias: 'ann-2' })).deleted).toBe(true);
  });

  test('claimed reservations are released once that table exists, only with the whole wallet', async () => {
    await a.unsafe(
      'create table bwallet_paymail_reservations (id int, claimed_key text, released_at timestamptz, updated_at timestamptz)',
    );
    try {
      await a.unsafe('insert into bwallet_paymail_reservations values (1, $1, null, null), (2, $2, null, null)', [
        ANN,
        BOB,
      ]);
      const released = async () =>
        (await a.unsafe('select id from bwallet_paymail_reservations where released_at is not null')).map((r) => r.id);
      await del(ANN, { alias: 'ann-2' });
      expect(await released()).toEqual([]);
      await del(ANN);
      expect(await released()).toEqual([1]);
    } finally {
      await a.unsafe('alter table bwallet_paymail_reservations rename to seen_reservations');
    }
  });

  test('a bad key is an error; the server role may call it, others may not', async () => {
    await expect(del('nope')).rejects.toThrow('bad key');
    await a.unsafe('set role service_role');
    const mine = await del(ANN).finally(() => a.unsafe('reset role'));
    expect(mine.deleted).toBe(true);
    await a.unsafe('set role anon');
    await expect(del(BOB).finally(() => a.unsafe('reset role'))).rejects.toThrow('permission denied');
  });

  // ---- two connections at once ----
  /** `first` runs on one session and stays open; `second` starts on the other and must wait; then `first` commits. */
  const race = async (first, second) => {
    await a.unsafe('begin');
    let one;
    let two;
    try {
      one = await first(a);
      two = second(b).then(
        (v) => ({ v }),
        (e) => ({ e }),
      );
      for (let i = 0; ; i++) {
        const [w] = await look.unsafe("select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'");
        if (w.n) break;
        if (i > 200) throw new Error('the second session did not wait');
        await Bun.sleep(5);
      }
    } finally {
      await a.unsafe('commit');
    }
    const { v, e } = await two;
    if (e) throw e;
    return [one, v];
  };
  const address = (key, alias) => async (on) => {
    const ref = (++n).toString(16).padStart(32, '0');
    await on.unsafe(
      "insert into bwallet_paymail_payments (reference, alias, identity_key, satoshis, outputs) values ($1, $2, $3, 1, '[]')",
      [ref, alias, key],
    );
  };
  /** What `receive` writes, by reference alone. */
  const delivery = (ref, status) => async (on) =>
    (
      await on.unsafe(
        'update bwallet_paymail_payments set txid = $2, status = $3 where reference = $1 returning reference',
        [ref, TX, status],
      )
    ).length;

  for (const [what, alias] of [
    ['deleting', null],
    ['unlinking', 'ann'],
  ]) {
    const go = (on) => del(ANN, { alias, on });
    for (const status of ['received', 'pending']) {
      test(`a delivery being written (${status}), then ${what}: it is seen, and nothing goes`, async () => {
        const ref = await pay(ANN, 'ann', 'pending');
        const [, r] = await race(delivery(ref, status), go);
        expect(r).toMatchObject({ deleted: false, waiting: 1 });
      });
      test(`${what}, then a delivery being written (${status}): it finds no payment to write to`, async () => {
        const ref = await pay(ANN, 'ann', 'pending');
        const [r, rows] = await race(go, delivery(ref, status));
        expect([r.deleted, rows]).toEqual([true, 0]);
      });
    }
    test(`${what} anyway while an agreed address is being paid: that payment is not covered`, async () => {
      const ref = await pay(ANN, 'ann', 'pending', { age: '1 minute' });
      const agreed = await go(a);
      const [, r] = await race(delivery(ref, 'received'), (on) => del(ANN, { alias, on, agreed }));
      expect(r).toMatchObject({ deleted: false, waiting: 1, references: [ref] });
    });
    test(`an address being given out, then ${what}: it is seen, and nothing goes`, async () => {
      const [, r] = await race(address(ANN, 'ann'), go);
      expect(r).toMatchObject({ deleted: false, arriving: 1 });
    });
    test(`${what}, then an address being given out: the payer gets an error, not an address`, async () => {
      await expect(race(go, address(ANN, 'ann'))).rejects.toThrow('foreign key');
    });
    test(`a rename, then ${what}`, async () => {
      await pay(ANN, 'ann', 'collected', { txid: TX });
      const rename = (on) => on.unsafe("update bwallet_paymail_aliases set alias = 'ann-new' where alias = 'ann'");
      const [, r] = await race(rename, go);
      if (alias) expect(r).toEqual({ deleted: false, reason: 'gone' });
      else expect(r).toMatchObject({ deleted: true, aliases: 2, payments: 1 });
    });
    test(`${what}, then a rename: there is nothing left to rename`, async () => {
      const rename = (on) =>
        on.unsafe("update bwallet_paymail_aliases set alias = 'ann-new' where alias = 'ann' returning alias");
      const [r, rows] = await race(go, rename);
      expect([r.deleted, rows.length]).toEqual([true, 0]);
    });
  }

  test('a note that a delivery is missing never lands on the one that replaced it', async () => {
    const ref = await pay(ANN, 'ann', 'pending', { txid: TX2 });
    const note = async (on) =>
      (
        await on.unsafe(
          `update bwallet_paymail_payments set missing_txid = $2
            where reference = $1 and status = 'pending' and txid = $2 returning reference`,
          [ref, TX2],
        )
      ).length;
    const [, rows] = await race(delivery(ref, 'pending'), note);
    expect(rows).toBe(0);
  });

  test('a delete waits for a rename of every name its payments are on, before it locks a payment', async () => {
    await a.unsafe("insert into bwallet_paymail_aliases (alias, identity_key) values ('moved', $1)", [BOB]);
    const ref = await pay(ANN, 'moved', 'collected', { txid: TX });
    // The rename has its name row; the delete is waiting for it, and must not hold the payment the rename needs next.
    await a.unsafe('begin');
    await a.unsafe("select 1 from bwallet_paymail_aliases where alias = 'moved' for update");
    const deleting = del(ANN, { on: b }).catch((e) => e);
    await Bun.sleep(100);
    const got = await a
      .unsafe('select reference from bwallet_paymail_payments where reference = $1 for update nowait', [ref])
      .finally(() => a.unsafe('commit'));
    expect(got.length).toBe(1);
    expect((await deleting).deleted).toBe(true);
  });

  test('renames and deletes at full speed never deadlock, also over a name that moved to another wallet', async () => {
    for (let round = 0; round < 40; round++) {
      await a.unsafe('delete from bwallet_paymail_payments; delete from bwallet_paymail_aliases;');
      for (const [alias, k] of [
        ['ann', ANN],
        ['zed', ANN],
        ['moved', BOB],
      ])
        await a.unsafe('insert into bwallet_paymail_aliases (alias, identity_key) values ($1, $2)', [alias, k]);
      // Payments in one order on the disk and the other by reference.
      for (let i = 30; i > 0; i--)
        await a.unsafe(
          `insert into bwallet_paymail_payments (reference, alias, identity_key, satoshis, outputs, status, txid)
           values ($1, $2, $3, 1, '[]', 'collected', $4)`,
          [i.toString(16).padStart(32, '0'), ['moved', 'ann', 'zed'][i % 3], ANN, TX],
        );
      const target = ['moved', 'ann', 'zed'][round % 3];
      const both = [
        () => b.unsafe(`update bwallet_paymail_aliases set alias = 'renamed' where alias = '${target}'`),
        () => del(ANN),
      ];
      if (round % 2) both.reverse();
      await Promise.all(both.map((f) => f())); // a deadlock would throw
    }
  }, 60_000);
});
