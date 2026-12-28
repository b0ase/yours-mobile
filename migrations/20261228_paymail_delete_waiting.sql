-- Deleting a wallet's paymail, or one of its names, in one step (28 Dec 2026). NOT RUN YET: the owner runs it.
-- Additive and idempotent: safe to run twice. It creates one table and two functions and touches no existing table.
-- site/lib/paymailStore.js deleteNames, site/lib/paymail.js `delete` and `unlink`.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261228_paymail_delete_waiting.sql
--
-- bwallet_delete_paymail(p_key, p_alias, p_agreed, p_agreed_satoshis) deletes one name of an identity key with its payment
-- records, or, with p_alias null, every name, forward and payment record of that key. Or nothing. It answers jsonb:
--   { deleted: false, reason: 'waiting', waiting, satoshis, references }   payments have arrived and wait to be collected
--                                           (references is null when there are over 500)
--   { deleted: false, reason: 'blocked' }   another wallet's payment records use one of these names
--   { deleted: false, reason: 'gone' }      p_alias is not this wallet's
--   { deleted: true, aliases, payments, set_aside }
-- p_agreed, p_agreed_satoshis   the list and the total an earlier refusal gave, which the owner was shown and agreed to
--           give up. It deletes only if every payment waiting is in that list and their total is no higher. Fewer is fine.
--
-- bwallet_paymail_set_aside: every payment record is moved here when its name goes, in the same step, with only what is
-- needed to find the money again: no name, note or sender. A wallet restored from its 12 words alone needs these records
-- for payments it has collected too, and somebody who deletes their account may keep their words. Those received or
-- collected are part of the wallet's history (paymailStore.js listHistory). Only our server (service_role) can read it.
-- bwallet_set_aside_cleanup() removes them after 12 months, and after 90 days when no transaction ever came. A wallet that
-- still has a name keeps the first kind, as it keeps the rest of its history; its 12 months start when the last name goes.
-- 20261228_paymail_set_aside_cleanup_on.sql switches the clean-up on, every night.
--
-- Locks, in this order everywhere: names (by alias), then payments. A rename updates its name row and then, through
-- the foreign key, that name's payments; so the names of every payment touched here are locked first too, also one that
-- has moved to another wallet. A new payment row needs a share lock on its name: it waits, then fails, and the payer
-- gets an error before paying. A write to a payment row waits, then finds no row, and the server says so. Everything is
-- one transaction.
--
-- Order: run this BEFORE the site deploys (a merge to bwallet deploys it). Until then deletion and unlinking answer
-- 503 delete_unavailable and delete nothing; paying and receiving work as before.
--
-- Rollback (first, if the clean-up is on: select cron.unschedule('bwallet-set-aside-cleanup'); deletion and unlinking then answer 503; keep the table, it may hold what somebody needs to claim a payment):
--   begin;
--   drop function if exists public.bwallet_delete_paymail(text, text, text[], bigint);
--   drop function if exists public.bwallet_set_aside_cleanup();
--   commit;
--   notify pgrst, 'reload schema';
begin;

create table if not exists public.bwallet_paymail_set_aside (
  reference text primary key,
  identity_key text not null,
  -- [{script, satoshis, derivationPrefix, derivationSuffix, vout?}], as in bwallet_paymail_payments
  outputs jsonb not null,
  status text not null,  -- as it was
  txid text,
  beef text,
  raw_tx text,
  created_at timestamptz not null,
  received_at timestamptz,
  set_aside_at timestamptz not null default now()
);
create index if not exists bwallet_paymail_set_aside_key on public.bwallet_paymail_set_aside (identity_key);
alter table public.bwallet_paymail_set_aside enable row level security;
revoke all on public.bwallet_paymail_set_aside from public, anon, authenticated, service_role;
grant select, insert on public.bwallet_paymail_set_aside to service_role;
grant update (set_aside_at) on public.bwallet_paymail_set_aside to service_role;

create or replace function public.bwallet_delete_paymail(
  p_key text,
  p_alias text default null,
  p_agreed text[] default null,
  p_agreed_satoshis bigint default null
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_names text[];
  v_waiting text[];
  n_waiting integer;
  n_sats bigint;
  n_aside integer;
  n_payments integer;
  n_aliases integer;
begin
  p_key := lower(p_key);
  p_alias := lower(p_alias);
  if p_key is null or p_key !~ '^0[23][0-9a-f]{64}$' then
    raise exception 'bwallet_delete_paymail: bad key' using errcode = '22023';
  end if;

  perform 1 from public.bwallet_paymail_aliases a
    where (a.identity_key = p_key and (p_alias is null or a.alias::text = p_alias))
       or (p_alias is null
           and a.alias in (select p.alias from public.bwallet_paymail_payments p where p.identity_key = p_key))
    order by a.alias for update;
  select coalesce(array_agg(a.alias::text), '{}') into v_names
    from public.bwallet_paymail_aliases a
   where a.identity_key = p_key and (p_alias is null or a.alias::text = p_alias);
  if p_alias is not null and v_names = '{}' then
    return jsonb_build_object('deleted', false, 'reason', 'gone');
  end if;

  perform 1 from public.bwallet_paymail_payments p
    where p.identity_key = p_key and (p_alias is null or p.alias::text = p_alias) order by p.reference for update;
  select count(*), coalesce(sum(p.satoshis), 0), coalesce(array_agg(p.reference order by p.reference), '{}')
    into n_waiting, n_sats, v_waiting
    from public.bwallet_paymail_payments p
   where p.identity_key = p_key and (p_alias is null or p.alias::text = p_alias) and p.status = 'received';
  if not (v_waiting <@ coalesce(p_agreed, '{}') and n_sats <= coalesce(p_agreed_satoshis, 0)) then
    return jsonb_build_object('deleted', false, 'reason', 'waiting', 'waiting', n_waiting, 'satoshis', n_sats,
                              'references', case when n_waiting <= 500 then to_jsonb(v_waiting) end);
  end if;

  if exists (
    select 1 from public.bwallet_paymail_payments p
      join public.bwallet_paymail_aliases a on a.alias = p.alias
     where a.identity_key = p_key and a.alias::text = any(v_names) and p.identity_key <> p_key
  ) then
    return jsonb_build_object('deleted', false, 'reason', 'blocked');
  end if;

  -- Reservations this wallet claimed are released, so a service never resolves them to a name that may later go to
  -- someone else (migrations/20261219_paymail_reservations.sql, which may not have run yet).
  if p_alias is null and to_regclass('public.bwallet_paymail_reservations') is not null then
    update public.bwallet_paymail_reservations
       set released_at = now(), updated_at = now()
     where claimed_key = p_key and released_at is null;
  end if;

  -- What an earlier unlink set aside: its 12 months count from the last name to go.
  update public.bwallet_paymail_set_aside set set_aside_at = now() where identity_key = p_key and txid is not null;
  insert into public.bwallet_paymail_set_aside
      (reference, identity_key, outputs, status, txid, beef, raw_tx, created_at, received_at)
    select p.reference, p.identity_key, p.outputs, p.status, p.txid, p.beef, p.raw_tx, p.created_at, p.received_at
      from public.bwallet_paymail_payments p
     where p.identity_key = p_key and (p_alias is null or p.alias::text = p_alias);
  get diagnostics n_aside = row_count;
  delete from public.bwallet_paymail_payments
   where identity_key = p_key and (p_alias is null or alias::text = p_alias);
  get diagnostics n_payments = row_count;
  delete from public.bwallet_paymail_aliases where identity_key = p_key and alias::text = any(v_names);
  get diagnostics n_aliases = row_count;
  if p_alias is null then
    delete from public.bwallet_paymail_forwards where identity_key = p_key;
  end if;
  return jsonb_build_object('deleted', true, 'aliases', n_aliases, 'payments', n_payments, 'set_aside', n_aside);
end $$;

revoke all on function public.bwallet_delete_paymail(text, text, text[], bigint) from public, anon, authenticated;
grant execute on function public.bwallet_delete_paymail(text, text, text[], bigint) to service_role;

create or replace function public.bwallet_set_aside_cleanup() returns integer
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  n integer;
begin
  delete from public.bwallet_paymail_set_aside s
   where (s.set_aside_at < now() - interval '12 months'
          and not exists (select 1 from public.bwallet_paymail_aliases a where a.identity_key = s.identity_key))
      or (s.txid is null and s.set_aside_at < now() - interval '90 days');
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.bwallet_set_aside_cleanup() from public, anon, authenticated, service_role;

commit;
notify pgrst, 'reload schema';
