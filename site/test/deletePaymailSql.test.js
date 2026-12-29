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

test(`${NAME}: run on live, one transaction, only our server may call it, and no existing table is changed`, () => {
  const code = sql
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n');
  expect(sql.split('\n')[0]).toContain('RUN on live 28 Dec 2026');
  expect(code.match(/^begin;$/gm)?.length).toBe(1);
  expect(code.match(/^commit;$/gm)?.length).toBe(1);
  expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
  const fn = 'public.bwallet_delete_paymail(text, text, text[], bigint)';
  expect(code).toContain(`revoke all on function ${fn} from public, anon, authenticated;`);
  expect(code).toContain(`grant execute on function ${fn} to service_role;`);
  expect(code).not.toContain('security definer');
  expect(code.match(/^alter table .*$/gm)).toEqual([
    'alter table public.bwallet_paymail_set_aside enable row level security;',
  ]);
  expect(code).not.toContain('cron.schedule'); // a step of its own
});

const CLOCK = '20261229_paymail_set_aside_clock.sql';
test(`${CLOCK}: not run yet, one transaction, one function that only the owner may run, and no job in the database`, () => {
  const file = read(CLOCK);
  const code = file.replace(/^--.*$/gm, '');
  expect(file.split('\n').slice(0, 3).join()).toContain('NOT RUN YET');
  expect(code.trim().startsWith('begin;')).toBe(true);
  expect(code.match(/^create .*$/gm)).toEqual([
    'create or replace function public.bwallet_set_aside_cleanup() returns integer',
  ]);
  expect(code).toContain('cleanup() from public, anon, authenticated, service_role;');
  expect(code).not.toMatch(/cron|alter |security definer/);
});

const ANN = '02' + 'aa'.repeat(32);
const BOB = '03' + 'bb'.repeat(32);
const TX = 'cc'.repeat(32);
const OUTPUTS = JSON.stringify([{ script: '76a9', satoshis: 1000, derivationPrefix: 'p', derivationSuffix: 's' }]);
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
    await a.unsafe('create role anon; create role authenticated; create role service_role bypassrls;'); // as Supabase's
    await a.unsafe(read('20261001_bwallet_paymail.sql'));
    // As on live: a wallet may have several names, and a forward per old one.
    await a.unsafe(`alter table bwallet_paymail_aliases drop constraint bwallet_paymail_aliases_identity_key_key;
      create table bwallet_paymail_forwards (from_alias citext primary key, to_alias citext, identity_key text);
      grant select, insert, update, delete on bwallet_paymail_forwards to service_role;`);
    await a.unsafe(sql);
    await a.unsafe(sql); // safe to run twice
    for (let i = 0; i < 2; i++) await a.unsafe(read(CLOCK));
  }, 60_000);
  afterAll(() => pg?.stop());

  const pay = async (key, alias, status, { txid = null, sats = 1000 } = {}) => {
    const ref = (++n).toString(16).padStart(32, '0');
    await a.unsafe(
      `insert into bwallet_paymail_payments
         (reference, alias, identity_key, satoshis, outputs, status, txid, beef, raw_tx, sender_handle, note, created_at, received_at)
       values ($1, $2, $3, $4, $5::text::jsonb, $6, $7, $8, $9, 'bob@x', 'hi', now() - interval '9 days',
         case when $6 in ('received', 'collected') then now() - interval '8 days' end)`,
      [ref, alias, key, sats, OUTPUTS, status, txid, txid && 'beef', txid && 'raw'],
    );
    return ref;
  };
  /** As the server calls it. `agreed`: an earlier refusal, or parts of one. */
  const del = async (key, { alias = null, agreed = null, on = a } = {}) =>
    (
      await on.unsafe('select bwallet_delete_paymail($1, $2, $3::text[], $4::bigint) as r', [
        ...[key, alias, agreed?.references ? `{${agreed.references.join(',')}}` : null, agreed?.satoshis ?? null],
      ])
    )[0].r;
  const as = async (role, run) => {
    await a.unsafe(`set role ${role}`);
    return run().finally(() => a.unsafe('reset role'));
  };
  const aside = async (key = ANN) =>
    a.unsafe('select * from bwallet_paymail_set_aside where identity_key = $1 order by reference', [key]);
  const left = async (key) => {
    const count = async (t) =>
      (await a.unsafe(`select count(*)::int as n from ${t} where identity_key = $1`, [key]))[0].n;
    return [
      await count('bwallet_paymail_aliases'),
      await count('bwallet_paymail_payments'),
      await count('bwallet_paymail_forwards'),
    ];
  };
  beforeEach(async () => {
    await a.unsafe('delete from bwallet_paymail_payments; delete from bwallet_paymail_aliases;');
    await a.unsafe('delete from bwallet_paymail_forwards; delete from bwallet_paymail_set_aside;');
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
    expect(await del(ANN.toUpperCase())).toEqual({ deleted: true, aliases: 2, payments: 1, set_aside: 1 });
    expect(await left(ANN)).toEqual([0, 0, 0]);
    expect(await left(BOB)).toEqual([1, 1, 0]);
  });

  test('the record of every payment collected is kept, with the whole wallet or one name: it finds the money again', async () => {
    for (const alias of ['ann', null]) {
      const ref = await pay(ANN, 'ann-2', 'collected', { txid: TX });
      if (alias) await a.unsafe("update bwallet_paymail_payments set alias = 'ann' where reference = $1", [ref]);
      const [before] = await a.unsafe('select * from bwallet_paymail_payments where reference = $1', [ref]);
      expect(await del(ANN, { alias })).toMatchObject({ deleted: true, set_aside: 1 });
      const row = (await aside()).find((r) => r.reference === ref);
      for (const k of ['txid', 'beef', 'raw_tx', 'outputs', 'status', 'created_at', 'received_at'])
        expect(row[k]).toEqual(before[k]);
      expect([row.status, row.received_at]).toEqual(['collected', expect.any(Date)]);
    }
  });

  test('what isn’t settled doesn’t stop it, and is set aside with only what is needed to claim it', async () => {
    const open = await pay(ANN, 'ann', 'pending');
    const held = await pay(ANN, 'ann-2', 'pending', { txid: TX });
    const old = await pay(ANN, 'ann-2', 'expired', { txid: TX });
    const taken = await pay(ANN, 'ann', 'collected', { txid: TX });
    expect(await del(ANN)).toEqual({ deleted: true, aliases: 2, payments: 4, set_aside: 4 });
    const rows = await aside();
    expect(rows.map((r) => [r.reference, r.txid, r.beef, r.raw_tx])).toEqual([
      [open, null, null, null],
      [held, TX, 'beef', 'raw'],
      [old, TX, 'beef', 'raw'],
      [taken, TX, 'beef', 'raw'],
    ]);
    expect(rows.map((r) => r.status)).toEqual(['pending', 'pending', 'expired', 'collected']);
    expect(rows[0].outputs).toEqual(JSON.parse(OUTPUTS));
    expect(Date.now() - rows[0].created_at.getTime()).toBeGreaterThan(8 * 86_400_000);
    expect(Date.now() - rows[0].set_aside_at.getTime()).toBeLessThan(60_000);
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        ...['beef', 'created_at', 'identity_key', 'outputs', 'raw_tx', 'received_at', 'reference', 'set_aside_at'],
        ...['status', 'txid'],
      ].sort(),
    );
  });

  test('unlinking one name takes that name and its records only', async () => {
    const waiting = await pay(ANN, 'ann', 'received', { txid: TX });
    const held = await pay(ANN, 'ann-2', 'pending', { txid: TX });
    await pay(ANN, 'ann', 'pending');
    expect(await del(ANN, { alias: 'Ann-2' })).toEqual({ deleted: true, aliases: 1, payments: 1, set_aside: 1 });
    expect((await aside()).map((r) => r.reference)).toEqual([held]);
    expect(await left(ANN)).toEqual([1, 2, 1]);
    const agreed = await del(ANN, { alias: 'ann' });
    expect(agreed).toEqual({
      ...{ deleted: false, reason: 'waiting', waiting: 1, satoshis: 1000, references: [waiting] },
    });
    expect(await del(ANN, { alias: 'bob' })).toEqual({ deleted: false, reason: 'gone' });
    expect(await del(ANN, { alias: 'ann', agreed })).toMatchObject({ deleted: true, set_aside: 2 });
    expect(await left(BOB)).toEqual([1, 1, 0]);
  });

  test('payments that wait to be collected refuse, all of them counted, on every name; nothing moves', async () => {
    await Promise.all(Array.from({ length: 60 }, () => pay(ANN, 'ann', 'received', { txid: TX })));
    await pay(ANN, 'ann-2', 'received', { txid: TX, sats: 5 });
    await pay(ANN, 'ann', 'pending');
    const before = await left(ANN);
    const r = await del(ANN);
    expect(r).toMatchObject({ deleted: false, reason: 'waiting', waiting: 61, satoshis: 60005 });
    expect(r.references.length).toBe(61);
    expect(await left(ANN)).toEqual(before);
    expect((await aside()).length).toBe(0);
  });

  test('delete anyway covers exactly what was shown, up to that total; those are set aside too', async () => {
    const one = await pay(ANN, 'ann', 'received', { txid: TX, sats: 10 });
    const two = await pay(ANN, 'ann', 'received', { txid: TX, sats: 20 });
    const shown = await del(ANN);
    expect(shown).toMatchObject({ satoshis: 30, references: [one, two] });
    for (const part of [{ references: [one] }, { satoshis: 29 }, { satoshis: null }, { references: null }])
      expect((await del(ANN, { agreed: { ...shown, ...part } })).deleted).toBe(false);
    expect(await left(ANN)).toEqual([2, 2, 1]);
    expect(await del(ANN, { agreed: shown })).toMatchObject({ deleted: true, set_aside: 2 });
    expect((await aside()).map((r) => r.reference)).toEqual([one, two]);
  });

  test('a new payment in the place of an agreed one is a fresh question; fewer than agreed is not', async () => {
    const small = await pay(ANN, 'ann', 'received', { txid: TX, sats: 10 });
    const agreed = await del(ANN);
    await a.unsafe("update bwallet_paymail_payments set status = 'collected' where reference = $1", [small]);
    const next = await pay(ANN, 'ann', 'received', { txid: TX, sats: 9 });
    expect(await del(ANN, { agreed })).toMatchObject({ deleted: false, waiting: 1, satoshis: 9, references: [next] });
    await a.unsafe("update bwallet_paymail_payments set status = 'collected' where reference = $1", [next]);
    expect((await del(ANN, { agreed })).deleted).toBe(true);
  });

  test('with more than 500 there is no list, so nothing to agree to', async () => {
    await a.unsafe(
      `insert into bwallet_paymail_payments (reference, alias, identity_key, satoshis, outputs, status, txid)
       select md5(i::text), 'ann', $1, 1, '[]', 'received', $2 from generate_series(1, 500) i`,
      [ANN, TX],
    );
    expect((await del(ANN)).references.length).toBe(500);
    await pay(ANN, 'ann', 'received', { txid: TX });
    expect(await del(ANN)).toMatchObject({ waiting: 501, references: null });
  });

  test('the clean-up removes them after 12 months, or 90 days with no transaction; our server can’t run it', async () => {
    const put = (ref, txid, age) =>
      a.unsafe(
        `insert into bwallet_paymail_set_aside (reference, identity_key, outputs, status, txid, created_at, set_aside_at)
         values ($1, $2, '[]', 'collected', $3, now(), now() - $4::interval)`,
        [ref, ANN, txid, age],
      );
    // A wallet that still has a name keeps its history, as it keeps the rest of it.
    await put('z', TX, '13 months');
    expect((await a.unsafe('select bwallet_set_aside_cleanup() as n'))[0].n).toBe(0);
    // Its 12 months start when the last name goes, also for what an earlier unlink set aside.
    expect((await as('service_role', () => del(ANN))).deleted).toBe(true);
    expect((await a.unsafe('select bwallet_set_aside_cleanup() as n'))[0].n).toBe(0);
    expect((await aside()).map((r) => r.reference)).toEqual(['z']);
    await a.unsafe('delete from bwallet_paymail_set_aside');
    await put('a', TX, '13 months');
    await put('b', TX, '11 months');
    await put('c', null, '91 days');
    await put('d', null, '89 days');
    await a.unsafe('set role service_role');
    await expect(a.unsafe('select bwallet_set_aside_cleanup()').finally(() => a.unsafe('reset role'))).rejects.toThrow(
      'permission denied',
    );
    expect((await a.unsafe('select bwallet_set_aside_cleanup() as n'))[0].n).toBe(2);
    expect((await aside()).map((r) => r.reference)).toEqual(['b', 'd']);
  });

  test('a wallet’s last name handed to another wallet: its 12 months start then', async () => {
    const put = (ref, txid) =>
      a.unsafe(
        `insert into bwallet_paymail_set_aside (reference, identity_key, outputs, status, txid, created_at, set_aside_at)
         values ($1, $2, '[]', 'collected', $3, now(), now() - interval '13 months')`,
        [ref, ANN, txid],
      );
    const clean = async () => (await a.unsafe('select bwallet_set_aside_cleanup() as n'))[0].n;
    await put('paid', TX);
    await put('open', null);
    expect(await clean()).toBe(1); // the address nobody paid; the other one's clock starts again
    await a.unsafe('update bwallet_paymail_aliases set identity_key = $1 where identity_key = $2', [BOB, ANN]);
    expect(await clean()).toBe(0);
    await a.unsafe("update bwallet_paymail_set_aside set set_aside_at = set_aside_at - interval '11 months'");
    expect(await clean()).toBe(0);
    await a.unsafe("update bwallet_paymail_set_aside set set_aside_at = set_aside_at - interval '40 days'");
    expect(await clean()).toBe(1);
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

  test('a bad key is an error; only the server role may delete, and only it can read what was set aside', async () => {
    await expect(del('nope')).rejects.toThrow('bad key');
    await pay(ANN, 'ann', 'pending');
    const read = () => a.unsafe('select count(*)::int as n from bwallet_paymail_set_aside');
    expect(await as('service_role', () => del(ANN))).toMatchObject({ deleted: true, set_aside: 1 });
    expect((await as('service_role', read))[0].n).toBe(1);
    for (const change of ['delete from bwallet_paymail_set_aside', "update bwallet_paymail_set_aside set txid = 'x'"])
      await expect(as('service_role', () => a.unsafe(change))).rejects.toThrow('denied');
    for (const role of ['anon', 'authenticated']) {
      await expect(as(role, () => del(BOB))).rejects.toThrow('permission denied');
      await expect(as(role, read)).rejects.toThrow('permission denied');
    }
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
    test(`a delivery being received, then ${what}: it is seen, and nothing goes`, async () => {
      const ref = await pay(ANN, 'ann', 'pending');
      const [, r] = await race(delivery(ref, 'received'), go);
      expect(r).toMatchObject({ deleted: false, waiting: 1, references: [ref] });
      expect((await aside()).length).toBe(0);
    });
    test(`a delivery being held, then ${what}: it is set aside with its transaction`, async () => {
      const ref = await pay(ANN, 'ann', 'pending');
      const [, r] = await race(delivery(ref, 'pending'), go);
      expect(r).toMatchObject({ deleted: true, set_aside: 1 });
      expect((await aside()).map((x) => [x.reference, x.txid])).toEqual([[ref, TX]]);
    });
    for (const status of ['received', 'pending'])
      test(`${what}, then a delivery being written (${status}): no row to write to, and what claims it is kept`, async () => {
        const ref = await pay(ANN, 'ann', 'pending');
        const [r, rows] = await race(go, delivery(ref, status));
        expect([r.deleted, rows]).toEqual([true, 0]);
        expect((await aside()).map((x) => [x.reference, x.outputs])).toEqual([[ref, JSON.parse(OUTPUTS)]]);
      });
    test(`an address being given out, then ${what}: it is set aside`, async () => {
      const [, r] = await race(address(ANN, 'ann'), go);
      expect(r).toMatchObject({ deleted: true, set_aside: 1 });
      expect((await aside()).length).toBe(1);
    });
    test(`${what}, then an address being given out: the payer gets an error, not an address`, async () => {
      await expect(race(go, address(ANN, 'ann'))).rejects.toThrow('foreign key');
    });
    test(`${what} twice at once: the second finds nothing, and nothing is set aside twice`, async () => {
      await pay(ANN, 'ann', 'pending');
      const [one, two] = await race(go, go);
      expect(one).toMatchObject({ deleted: true, set_aside: 1 });
      expect(two).toEqual(
        alias ? { deleted: false, reason: 'gone' } : { deleted: true, aliases: 0, payments: 0, set_aside: 0 },
      );
      expect((await aside()).length).toBe(1);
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

  test('a held delivery found on the network, against the delete: received and kept, or set aside, never neither', async () => {
    const found = (ref) => async (on) =>
      (
        await on.unsafe(
          `update bwallet_paymail_payments set status = 'received'
            where reference = $1 and status = 'pending' and txid = $2 returning reference`,
          [ref, TX],
        )
      ).length;
    const one = await pay(ANN, 'ann', 'pending', { txid: TX });
    const [, r] = await race(found(one), (on) => del(ANN, { on }));
    expect(r).toMatchObject({ deleted: false, waiting: 1 });
    await a.unsafe("update bwallet_paymail_payments set status = 'pending' where reference = $1", [one]);
    const [gone, rows] = await race((on) => del(ANN, { on }), found(one));
    expect([gone.set_aside, rows]).toEqual([1, 0]);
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
      await a.unsafe('delete from bwallet_paymail_set_aside');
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
