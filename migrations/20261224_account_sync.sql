-- Account syncing (24 Dec 2026). NOT RUN YET: the owner runs it. Additive and idempotent: safe to run twice.
-- site/lib/accountSync.js, site/api/account-sync.js, docs/ACCOUNT-SYNC.md.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261224_account_sync.sql
--
-- bwallet_account_sync         one row per main identity key: the latest sealed copy of that user's accounts.
--   bundle      ciphertext only (AES-256-GCM; the key never leaves the wallet). NULL once deleted.
--   version     goes up by one on every save and delete, and never back. A save names the version it read, so two
--               devices can't overwrite each other. The row (key + number, no copy) stays after a delete, so another
--               device sees "deleted" and doesn't put the copy back, and a number is never used twice.
-- bwallet_account_sync_nonces  one-time numbers of signed requests, until their timestamp is too old to be accepted.
--               It is also the per-key rate limit.
--
-- To switch the feature off, unset ACCOUNT_SYNC_ENABLED on the site: nothing else uses these tables, so they can
-- stay where they are.
begin;

create table if not exists public.bwallet_account_sync (
  identity_key text primary key check (identity_key ~ '^0[23][0-9a-f]{64}$'),
  version bigint not null check (version > 0),
  bundle text check (bundle is null or octet_length(bundle) between 1 and 262144),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.bwallet_account_sync_nonces (
  identity_key text not null check (identity_key ~ '^0[23][0-9a-f]{64}$'),
  nonce text not null check (nonce ~ '^[0-9a-f]{32}$'),
  expires_at timestamptz not null,
  primary key (identity_key, nonce)
);
create index if not exists bwallet_account_sync_nonces_expires
  on public.bwallet_account_sync_nonces (expires_at);

alter table public.bwallet_account_sync enable row level security;
alter table public.bwallet_account_sync_nonces enable row level security;
revoke all on public.bwallet_account_sync from anon, authenticated;
revoke all on public.bwallet_account_sync_nonces from anon, authenticated;
grant select, insert, update on public.bwallet_account_sync to service_role;
grant select, insert, update, delete on public.bwallet_account_sync_nonces to service_role;

-- Use a request's nonce once: 'ok' | 'replay' | 'rate'. One at a time per key, so two copies of the same request
-- can't both be 'ok'. Clears a few expired rows as it goes, so the table stays small.
create or replace function public.bwallet_account_sync_use(
  p_key text,
  p_nonce text,
  p_expires timestamptz,
  p_max integer
) returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('bwallet-account-sync|' || p_key, 0));
  delete from public.bwallet_account_sync_nonces n
   where n.ctid = any (array(
     select x.ctid from public.bwallet_account_sync_nonces x
      where x.expires_at < now() limit 200 for update skip locked
   ));
  if exists (
    select 1 from public.bwallet_account_sync_nonces n where n.identity_key = p_key and n.nonce = p_nonce
  ) then
    return 'replay';
  end if;
  if (
    select count(*) from public.bwallet_account_sync_nonces n where n.identity_key = p_key and n.expires_at >= now()
  ) >= p_max then
    return 'rate';
  end if;
  insert into public.bwallet_account_sync_nonces (identity_key, nonce, expires_at)
  values (p_key, p_nonce, p_expires);
  return 'ok';
end $$;

-- Save copy p_expect + 1, only if the row is still at p_expect (0 = no row yet). Otherwise nothing changes and the
-- current version comes back.
create or replace function public.bwallet_account_sync_put(
  p_key text,
  p_expect bigint,
  p_bundle text
) returns table (saved boolean, version bigint)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v bigint;
begin
  if p_expect = 0 then
    insert into public.bwallet_account_sync as s (identity_key, version, bundle)
    values (p_key, 1, p_bundle)
    on conflict (identity_key) do nothing
    returning s.version into v;
  else
    update public.bwallet_account_sync s
       set bundle = p_bundle, version = s.version + 1, updated_at = now()
     where s.identity_key = p_key and s.version = p_expect
    returning s.version into v;
  end if;
  if v is not null then
    return query select true, v;
    return;
  end if;
  return query
    select false, coalesce((select s.version from public.bwallet_account_sync s where s.identity_key = p_key), 0::bigint);
end $$;

-- Delete the copy, keeping the numbered empty row. Returns the version (0 = there was never a copy).
create or replace function public.bwallet_account_sync_delete(p_key text) returns bigint
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  update public.bwallet_account_sync s
     set bundle = null, version = s.version + 1, updated_at = now()
   where s.identity_key = p_key and s.bundle is not null;
  return coalesce((select s.version from public.bwallet_account_sync s where s.identity_key = p_key), 0::bigint);
end $$;

revoke all on function public.bwallet_account_sync_use(text, text, timestamptz, integer)
  from public, anon, authenticated;
grant execute on function public.bwallet_account_sync_use(text, text, timestamptz, integer) to service_role;
revoke all on function public.bwallet_account_sync_put(text, bigint, text) from public, anon, authenticated;
grant execute on function public.bwallet_account_sync_put(text, bigint, text) to service_role;
revoke all on function public.bwallet_account_sync_delete(text) from public, anon, authenticated;
grant execute on function public.bwallet_account_sync_delete(text) to service_role;

commit;
notify pgrst, 'reload schema';
