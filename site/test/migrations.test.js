// Shape checks for SQL migrations the owner runs by hand (b-Aware #F-237 re-review, 8 Nov 2026): a scripted edit once
// mangled 20261108_paymail_alias_key_guard.sql (a key check cut short, junk after the final notify). These read the
// files only; nothing touches a database.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = path.join(import.meta.dir, '..', '..', 'migrations');
const read = (name) => fs.readFileSync(path.join(MIGRATIONS, name), 'utf8');
// SQL without `--` comment lines (none of these files put `--` inside a string).
const code = (sql) =>
  sql
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n');

describe('migrations/20261108_paymail_alias_key_guard.sql', () => {
  const sql = read('20261108_paymail_alias_key_guard.sql');
  const body = code(sql);

  test('one transaction, and nothing after the final notify', () => {
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(body.match(/notify pgrst/g)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
  });

  test('quotes and dollar quotes are balanced', () => {
    expect((body.match(/'/g) || []).length % 2).toBe(0);
    expect((body.match(/\$\$/g) || []).length % 2).toBe(0);
    expect((body.match(/\$\$/g) || []).length).toBe(4); // two functions, each `as $$ ... end $$;`
  });

  test('bwallet_move_alias checks both keys and refuses from = to, before it moves anything', () => {
    const fn = body.slice(body.indexOf('create or replace function public.bwallet_move_alias'));
    const fnBody = fn.slice(0, fn.indexOf('end $$;'));
    const update = fnBody.indexOf('update public.bwallet_paymail_aliases');
    expect(update).toBeGreaterThan(0);
    for (const check of [
      "if p_from !~ '^0[23][0-9a-f]{64}$' then",
      "if p_to !~ '^0[23][0-9a-f]{64}$' then",
      'if p_from = p_to then',
    ]) {
      const at = fnBody.indexOf(check);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(update);
      expect(fnBody.slice(at).split('\n')[1]).toMatch(/^\s*raise exception/);
    }
    expect(fnBody).toContain('p_from := lower(p_from);');
    expect(fnBody).toContain('p_to := lower(p_to);');
    expect(fnBody).toContain('where alias = p_alias::citext and identity_key = p_from;');
  });

  test('the guard trigger and the grants are there', () => {
    expect(body).toContain('create trigger bwallet_alias_key_guard before update on public.bwallet_paymail_aliases');
    expect(body).toContain("coalesce(current_setting('bwallet.allow_key_change', true), '') <> 'on'");
    expect(body).toContain('grant execute on function public.bwallet_move_alias(text, text, text) to service_role;');
    expect(body).toContain(
      'revoke all on function public.bwallet_move_alias(text, text, text) from public, anon, authenticated;',
    );
  });
});

describe('migrations/20261111_paymail_x_holds.sql', () => {
  const sql = read('20261111_paymail_x_holds.sql');
  const body = code(sql);

  test('one transaction, idempotent, RLS on, nothing for anon / authenticated', () => {
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
    expect(body).toContain('create table if not exists public.bwallet_paymail_x_holds (');
    expect(body).toContain('alter table public.bwallet_paymail_x_holds enable row level security;');
    expect(body).toContain('revoke all on public.bwallet_paymail_x_holds from anon, authenticated;');
  });

  test('bound by the numeric X id; the @name is words only', () => {
    expect(body).toContain("x_user_id text not null check (x_user_id ~ '^[0-9]{1,25}$')");
    expect(body).toContain("x_handle text not null default '' check (x_handle ~ '^[a-z0-9_]{0,15}$')");
    expect(body).toContain('near boolean not null default true,');
  });
});

describe('migrations/20261216_store_surplus.sql', () => {
  const sql = read('20261216_store_surplus.sql');
  const body = code(sql);

  test('not run yet, one transaction, idempotent, RLS on, nothing for anon / authenticated', () => {
    expect(sql.split('\n')[0]).toContain('NOT RUN YET: the owner runs it, before the site deploy');
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
    expect(body).toContain('create table if not exists public.store_surplus (');
    expect(body).toContain('alter table public.store_surplus enable row level security;');
    expect(body).toContain('revoke all on public.store_surplus from anon, authenticated;');
    expect(body).not.toMatch(/create policy/i);
  });

  test('one row per txid; the columns site/lib/storeSurplus.js writes and reads', () => {
    expect(body).toContain("txid text primary key check (txid ~ '^[0-9a-f]{64}$')");
    expect(body).toContain("kind text not null check (kind in ('order', 'buy', 'deposit'))");
    expect(body).toContain("status text not null default 'open' check (status in ('open', 'refunded', 'kept'))");
    for (const col of [
      'ref_id text',
      'quote_id text',
      'identity_key text',
      'sats bigint',
      'reason text',
      'refund_txid text',
    ])
      expect(body).toContain(col);
    for (const col of ['note text', 'created_at timestamptz', 'resolved_at timestamptz']) expect(body).toContain(col);
  });
});

describe('migrations/20261216_theme_orders_one_paid.sql', () => {
  const sql = read('20261216_theme_orders_one_paid.sql');
  const body = code(sql);

  test('lists the duplicates before it builds the indexes, in one transaction', () => {
    expect(sql.split('\n')[0]).toContain('NOT RUN YET: the owner runs it');
    const select = body.indexOf('select ');
    const begin = body.indexOf('begin;');
    expect(select).toBeGreaterThan(-1);
    expect(select).toBeLessThan(begin);
    expect(body.match(/having count\(\*\) > 1/g)?.length).toBe(2);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
  });

  test('one paid edition per slug; one paid renewal per slug and period; renewals never hit the edition index', () => {
    expect(body).toContain(
      "create unique index if not exists theme_orders_one_paid_edition on public.theme_orders (slug)\n  where renews is null and status in ('paid', 'building', 'live');",
    );
    expect(body).toContain(
      "create unique index if not exists theme_orders_one_paid_renewal on public.theme_orders (slug, expires_at)\n  where renews is not null and status in ('paid', 'building', 'live');",
    );
  });
});

describe('migrations/20261219_paymail_reservations.sql', () => {
  const sql = read('20261219_paymail_reservations.sql');
  const body = code(sql);

  test('one transaction, not run yet, ends with the schema reload', () => {
    expect(sql.split('\n')[0]).toContain('NOT RUN YET: the owner runs it');
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
  });

  test('a keyless table: RLS on, no anon access, no policy, no email or display-name column', () => {
    expect(body).toContain('create table if not exists public.bwallet_paymail_reservations (');
    expect(body).toContain('alter table public.bwallet_paymail_reservations enable row level security;');
    expect(body).toContain('revoke all on public.bwallet_paymail_reservations from anon, authenticated;');
    expect(body).not.toMatch(/create policy/i);
    expect(body).not.toMatch(/\bemail\b/i);
    const table = body.slice(body.indexOf('create table'), body.indexOf(');\n', body.indexOf('create table')));
    expect(table).not.toMatch(/display|email|wif|priv|seed/i);
    expect(body).toContain("google_sub_hash text not null check (google_sub_hash ~ '^[0-9a-f]{64}$')");
    for (const col of ['claimed_at timestamptz', 'released_at timestamptz', 'last_activity_at timestamptz not null'])
      expect(body).toContain(col);
  });

  test('the database decides races: one live reservation per account and per name, guarded against aliases', () => {
    expect(body).toContain(
      'create unique index if not exists bwallet_paymail_reservations_live_sub\n  on public.bwallet_paymail_reservations (google_sub_hash) where released_at is null;',
    );
    expect(body).toContain(
      'create unique index if not exists bwallet_paymail_reservations_live_name\n  on public.bwallet_paymail_reservations (name) where claimed_at is null and released_at is null;',
    );
    // Both guards take the same per-name lock and refuse with a unique violation.
    expect(body.match(/pg_advisory_xact_lock\(hashtextextended\('bwallet-name\|'/g)?.length).toBe(2);
    expect(body.match(/errcode = '23505'/g)?.length).toBe(2);
    expect(body).toContain("detail = format('Key (alias)=(%s) is held by a reservation.', new.alias)");
    expect(body).toContain('before insert or update of alias on public.bwallet_paymail_aliases');
  });

  test('the claim and the sweep are service_role only', () => {
    for (const fn of [
      'bwallet_claim_reservation(uuid, text, text, text, boolean, text, boolean)',
      'bwallet_release_stale_reservations(timestamptz)',
    ]) {
      expect(body).toContain(`revoke all on function public.${fn}`);
      expect(body).toContain(`grant execute on function public.${fn}`);
    }
    expect(body).not.toMatch(/security definer/i);
    expect(body.match(/set search_path = public, extensions, pg_temp/g)?.length).toBe(4);
  });
});

describe('migrations/20261224_account_sync.sql', () => {
  const sql = read('20261224_account_sync.sql');
  const body = code(sql);

  test('one transaction, not run yet, additive, ends with the schema reload', () => {
    expect(sql.split('\n')[0]).toContain('NOT RUN YET: the owner runs it');
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.match(/^commit;$/gm)?.length).toBe(1);
    expect(sql.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    expect((body.match(/'/g) || []).length % 2).toBe(0);
    expect((body.match(/\$\$/g) || []).length).toBe(6);
    expect(body).not.toMatch(/\b(drop|alter column)\b/i);
  });

  test('both tables are closed to everyone but the server, and hold only what the server needs', () => {
    for (const t of ['bwallet_account_sync', 'bwallet_account_sync_nonces']) {
      expect(body).toContain(`create table if not exists public.${t} (`);
      expect(body).toContain(`alter table public.${t} enable row level security;`);
      expect(body).toContain(`revoke all on public.${t} from anon, authenticated;`);
    }
    expect(body).not.toMatch(/create policy|security definer/i);
    expect(body).toContain('octet_length(bundle) between 1 and 262144');
    expect(body).not.toMatch(/\b(ip|email|user_agent|device)\b/i);
  });

  test('the save compares the number it read, and the functions are service_role only', () => {
    expect(body).toContain('where s.identity_key = p_key and s.version = p_expect');
    expect(body).toContain('on conflict (identity_key) do nothing');
    for (const fn of [
      'bwallet_account_sync_use(text, text, timestamptz, integer)',
      'bwallet_account_sync_put(text, bigint, text)',
      'bwallet_account_sync_delete(text)',
    ]) {
      expect(body).toMatch(
        new RegExp(
          `revoke all on function public\\.${fn.replace(/[()]/g, '\\$&')}\\s+from public, anon, authenticated;`,
        ),
      );
      expect(body).toContain(`grant execute on function public.${fn} to service_role;`);
    }
  });
});

describe('migrations/20270101_name_seq_bigint.sql', () => {
  const body = code(read('20270101_name_seq_bigint.sql'));
  test('one transaction, and the table a later migration makes is skipped when it is not there', () => {
    expect(body.match(/^begin;$/gm)?.length).toBe(1);
    expect(body.trimEnd().endsWith("commit;\nnotify pgrst, 'reload schema';")).toBe(true);
    const alters = body.split('\n').filter((l) => l.includes('alter table'));
    expect(alters).toHaveLength(4);
    const guard = body.indexOf("if to_regclass('public.name_token_origins') is not null then");
    expect(guard).toBeGreaterThan(body.indexOf('begin;'));
    expect(body.indexOf('alter table public.name_token_origins')).toBeGreaterThan(guard);
    expect(body.indexOf('alter table public.name_token_origins')).toBeLessThan(body.indexOf('end if;'));
  });
  test('and that later migration makes its column big enough by itself', () => {
    expect(code(read('20261028_name_token_locations.sql'))).toContain('binding_seq bigint,');
  });
});
