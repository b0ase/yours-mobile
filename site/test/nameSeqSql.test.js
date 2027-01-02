// Runs the two drafts of January 2027 (a name's version number as bigint, and the price when a name fee was first seen)
// on a throwaway Postgres with made-up rows. Without Postgres on the machine only the shape checks run, except in CI.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { findPostgres, startPostgres } from './fixtures/throwawayPostgres.js';

const read = (name) => fs.readFileSync(path.join(import.meta.dir, '..', '..', 'migrations', name), 'utf8');
const SEQ = read('20270101_name_seq_bigint.sql');
const SEEN = read('20270102_name_fee_seen.sql');
/** What a file's commented section (VERIFY, ROLLBACK) says to run. */
const section = (sql, title) =>
  sql
    .split(`-- ${title}`)[1]
    .split('\n\n')[0]
    .split('\n')
    .slice(1)
    .map((l) => l.replace(/^--\s*/, ''))
    .join('\n');

test('both are drafts, in one transaction', () => {
  for (const sql of [SEQ, SEEN]) {
    expect(sql).toContain('NOT RUN');
    expect(sql.match(/^begin;$/gm)?.length).toBe(1);
    expect(sql.match(/^commit;$/gm)?.length).toBe(1);
  }
});

const ANN = '02' + 'aa'.repeat(32);
const BOB = '03' + 'bb'.repeat(32);
const SIG = '30'.repeat(35);
const MAX = 2147483647;
const BIG = MAX + 1;
const bin = findPostgres();
test.skipIf(!process.env.CI)('CI has a Postgres to run them on', () => expect(bin).not.toBeNull());

describe.skipIf(!bin).each([true, false])('the version number, name_token_origins there: %p', (origins) => {
  let pg;
  let a;
  let b;
  const types = async () =>
    Object.fromEntries(
      (
        await a.unsafe(`select table_name || '.' || column_name as c, data_type from information_schema.columns
          where table_schema = 'public' and column_name in ('seq', 'binding_seq') order by 1`)
      ).map((r) => [r.c, r.data_type]),
    );
  const rows = async () =>
    JSON.stringify([
      await a.unsafe(
        'select alias::text, identity_key, seq::text, signature, release_sig from bwallet_name_bindings order by 1',
      ),
      await a.unsafe('select alias::text, from_key, to_key, seq::text, release_sig from bwallet_name_handovers'),
      await a.unsafe(
        'select id::text, alias::text, seq::text, prev_hash, entry_hash from bwallet_name_log order by id',
      ),
      origins ? await a.unsafe('select name::text, binding_seq::text from name_token_origins') : [],
    ]);
  const log = (sql, seq) =>
    sql.unsafe(
      `insert into bwallet_name_log (alias, identity_key, action, actor, seq, signature, prev_hash, entry_hash)
         values ('log-test', $1, 'bind', 'owner', $2::text::bigint, $3, '', '')`,
      [ANN, String(seq), SIG],
    );
  const bind = (alias, seq) =>
    a.unsafe(
      `insert into bwallet_name_bindings (alias, identity_key, seq, signature, signed_at) values ($1, $2, $3::text::bigint, $4, now())`,
      [alias, ANN, String(seq), SIG],
    );
  beforeAll(async () => {
    pg = startPostgres(bin);
    [a, b] = [pg.connect(), pg.connect()];
    await a.unsafe('create role anon; create role authenticated; create role service_role bypassrls;');
    await a.unsafe(read('20261001_bwallet_paymail.sql'));
    await a.unsafe(read('20261017_name_bindings.sql'));
    await a.unsafe(read('20261017_name_handovers.sql'));
    if (origins) {
      await a.unsafe(read('20261028_name_token_locations.sql'));
      await a.unsafe('alter table name_token_origins alter column binding_seq type integer'); // as first made
      await a.unsafe(
        `insert into name_token_origins (name, kind, origin, binding_seq) values ('ann-test', 'paymail', $1, 3)`,
        [`${'cd'.repeat(32)}_0`],
      );
    }
    await bind('ann-test', 3);
    await bind('top-test', MAX);
    await a.unsafe(
      `insert into bwallet_name_handovers (alias, from_key, to_key, seq, release_sig, release_ts) values ('ann-test', $1, $2, 4, $3, 1)`,
      [ANN, BOB, SIG],
    );
    await log(a, MAX);
    await log(b, 5); // both connections have used the log before it runs, as the server's have
  }, 60_000);
  afterAll(() => pg?.stop());

  test('before it, a number above the old limit is refused', async () => {
    await expect(bind('big-test', BIG)).rejects.toThrow(/out of range/);
  });

  test('a busy table: it gives up after a few seconds and nothing has changed', async () => {
    const before = [await types(), await rows()];
    await b.unsafe('begin; lock table bwallet_name_log in access share mode;'); // the third one it changes
    await expect(a.unsafe(SEQ)).rejects.toThrow(/lock timeout/);
    await a.unsafe('rollback');
    await b.unsafe('rollback');
    expect([await types(), await rows()]).toEqual(before);
    expect(before[0]['bwallet_name_bindings.seq']).toBe('integer');
  }, 20_000);

  test('run: every row is as it was, and the limit is gone; running it twice is safe', async () => {
    const before = await rows();
    await a.unsafe(SEQ);
    await a.unsafe(SEQ);
    expect(await rows()).toBe(before);
    expect(await types()).toEqual({
      'bwallet_name_bindings.seq': 'bigint',
      'bwallet_name_handovers.seq': 'bigint',
      'bwallet_name_log.seq': 'bigint',
      ...(origins && { 'name_token_origins.binding_seq': 'bigint' }),
    });
    await bind('big-test', BIG);
    await log(a, BIG);
    await log(b, BIG + 1); // a connection opened before it goes on working
    // The log's chain still adds up, old and new entries.
    const [{ bad, all }] =
      await a.unsafe(`select count(*)::int as all, count(*) filter (where entry_hash is distinct from
      encode(sha256(convert_to(concat_ws('|', prev_hash, alias, coalesce(identity_key, ''), coalesce(prev_identity_key, ''),
        action, actor, coalesce(seq::text, ''), coalesce(signature, ''), coalesce(note, ''),
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')), 'UTF8')), 'hex'))::int as bad from bwallet_name_log`);
    expect(bad).toBe(0);
    expect(all).toBeGreaterThan(1);
    await expect(bind('zero-test', 0)).rejects.toThrow(/check constraint/);
  });
});

describe.skipIf(!bin)('the price when a fee was first seen', () => {
  let pg;
  let a;
  beforeAll(async () => {
    pg = startPostgres(bin);
    a = pg.connect();
    await a.unsafe('create role anon; create role authenticated; create role service_role bypassrls;');
    await a.unsafe(SEEN);
    await a.unsafe(SEEN); // safe to run twice
  }, 60_000);
  afterAll(() => pg?.stop());
  const T = 'bwallet_paymail_name_fee_seen';
  const as = async (role, sql) => {
    await a.unsafe(`set role ${role}`);
    try {
      return await a.unsafe(sql);
    } finally {
      await a.unsafe('reset role');
    }
  };
  const add = (tx, rate) => `insert into ${T} (txid, rate) values ('${tx}', ${rate})`;

  test('VERIFY says what it should', async () => {
    const [cols, rls, grants] = section(SEEN, 'VERIFY').split(';').slice(0, 3);
    expect((await a.unsafe(cols)).length).toBe(3);
    expect((await a.unsafe(rls))[0].relrowsecurity).toBe(true);
    expect((await a.unsafe(grants)).map((g) => `${g.grantee} ${g.privilege_type}`).sort()).toEqual([
      'service_role INSERT',
      'service_role SELECT',
    ]);
  });

  test('only the server writes it, and a first price stays', async () => {
    const tx = 'ab'.repeat(32);
    await as('service_role', add(tx, '17.25'));
    await expect(as('service_role', add(tx, '99'))).rejects.toThrow(/duplicate key/);
    await expect(as('service_role', `update ${T} set rate = 99`)).rejects.toThrow(/permission denied/);
    await expect(as('anon', `select * from ${T}`)).rejects.toThrow(/permission denied/);
    await expect(as('service_role', add('cd'.repeat(32), '0'))).rejects.toThrow(/check constraint/);
    await expect(as('service_role', add('not-a-txid', '1'))).rejects.toThrow(/check constraint/);
    expect(Number((await as('service_role', `select rate from ${T}`))[0].rate)).toBe(17.25);
  });

  test('ROLLBACK takes the access away and keeps the rows', async () => {
    await a.unsafe(section(SEEN, 'ROLLBACK'));
    await expect(as('service_role', `select * from ${T}`)).rejects.toThrow(/permission denied/);
    expect((await a.unsafe(`select * from ${T}`)).length).toBe(1);
  });
});
