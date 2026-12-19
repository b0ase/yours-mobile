-- Quiet-wallet paymail reservations (RB, 19 Dec 2026). NOT RUN YET: the owner runs it. Additive and idempotent:
-- safe to run twice. site/lib/paymailReserve.js, site/lib/paymail.js, site/lib/paymailStore.js.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261219_paymail_reservations.sql
--
-- A service of ours (bAds, bDriveX, bVideoX) that signs someone in with Google reserves name@bwalletx.com for them
-- before they have a wallet. The name is built from the Google display name (never the email). Until the person
-- opens bWalletX and proves the same Google account, the name has NO key: pki, p2p destinations, profile, verify
-- and lookup answer "not set up yet" (404 not-active) and nothing payable. The server never makes or holds a key.
--
-- bwallet_paymail_reservations
--   google_sub_hash  sha256('google:' || sub) hex, the same hash bwallet_social_links uses. No email, no display name.
--   name             the reserved name. Unique among live reservations (partial index) and, by the two guard
--                    triggers below, never the same as a name in bwallet_paymail_aliases or a live forward.
--   service          which service reserved it (the per-service daily cap counts these).
--   last_activity_at bumped on each purchase (reserve-touch). An unclaimed reservation is held 12 months after it,
--                    then released (bwallet_release_stale_reservations / the reserve-sweep op; both idempotent).
--   claimed_*        set once, by bwallet_claim_reservation, when the wallet proves the Google account and signs with
--                    its identity key. claimed_alias is the name it kept or picked (it may differ from `name`).
--   released_at      ran out unclaimed, or (claimed) its wallet deleted its account (paymailStore deleteByKey). A
--                    released reservation frees its name and its Google account and resolves to no wallet.
--   A claimed reservation's name is read at request time, never from claimed_alias alone: the server answers
--   claimed_alias only while that name still belongs to claimed_key, else the key's current main name, else none.
--
-- Races: one live reservation per Google account (partial unique index on google_sub_hash), one live reservation
-- per name (partial unique index on name), and a name is in only one of aliases / reservations: both guard triggers
-- take the same per-name transaction lock (pg_advisory_xact_lock) and then look in the other table. 23505 either
-- way, so the server answers "taken" and moves on.
--
-- Optional, if pg_cron is installed (not run here):
--   select cron.schedule('bwallet-release-reservations', '17 3 * * *',
--     $$select public.bwallet_release_stale_reservations()$$);
--
-- Rollback (the site keeps working: with no table, no name is reserved and the reserve ops answer 503):
--   begin;
--   drop trigger if exists bwallet_alias_reservation_guard on public.bwallet_paymail_aliases;
--   drop function if exists public.bwallet_alias_reservation_guard();
--   drop function if exists public.bwallet_claim_reservation(uuid, text, text, text, boolean, text, boolean);
--   drop function if exists public.bwallet_release_stale_reservations(timestamptz);
--   drop table if exists public.bwallet_paymail_reservations;
--   drop function if exists public.bwallet_reservation_name_guard();
--   commit;
--   notify pgrst, 'reload schema';
begin;

create table if not exists public.bwallet_paymail_reservations (
  id uuid primary key default gen_random_uuid(),
  google_sub_hash text not null check (google_sub_hash ~ '^[0-9a-f]{64}$'),
  name citext not null check (name::text ~ '^[a-z0-9]([a-z0-9_-]{0,30}[a-z0-9])?$'),
  service text not null check (service ~ '^[a-z0-9-]{1,32}$'),
  last_activity_at timestamptz not null default now(),
  claimed_at timestamptz,
  claimed_key text check (claimed_key is null or claimed_key ~ '^0[23][0-9a-f]{64}$'),
  claimed_alias citext check (claimed_alias is null or claimed_alias::text ~ '^[a-z0-9]([a-z0-9_-]{0,30}[a-z0-9])?$'),
  released_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((claimed_at is null) = (claimed_key is null) and (claimed_at is null) = (claimed_alias is null))
);

-- One live (claimed or unclaimed, not released) reservation per Google account.
create unique index if not exists bwallet_paymail_reservations_live_sub
  on public.bwallet_paymail_reservations (google_sub_hash) where released_at is null;
-- One live, unclaimed reservation per name.
create unique index if not exists bwallet_paymail_reservations_live_name
  on public.bwallet_paymail_reservations (name) where claimed_at is null and released_at is null;
-- The per-service daily cap and the sweep.
create index if not exists bwallet_paymail_reservations_service_created
  on public.bwallet_paymail_reservations (service, created_at);
create index if not exists bwallet_paymail_reservations_unclaimed_activity
  on public.bwallet_paymail_reservations (last_activity_at) where claimed_at is null and released_at is null;

alter table public.bwallet_paymail_reservations enable row level security;
revoke all on public.bwallet_paymail_reservations from anon, authenticated;
grant select, insert, update on public.bwallet_paymail_reservations to service_role;

-- A live reservation may not take a name that is a registered name or a live forward.
create or replace function public.bwallet_reservation_name_guard() returns trigger
language plpgsql
set search_path = public, extensions, pg_temp
as $$
begin
  if new.claimed_at is not null or new.released_at is not null then
    return new;
  end if;
  if tg_op = 'UPDATE' and new.name = old.name and old.claimed_at is null and old.released_at is null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bwallet-name|' || lower(new.name::text), 0));
  if exists (select 1 from public.bwallet_paymail_aliases a where a.alias = new.name)
     or exists (
       select 1 from public.bwallet_paymail_forwards f
        where f.from_alias = new.name and (f.expires_at is null or f.expires_at > now())
     ) then
    raise exception 'name % is taken', new.name
      using errcode = '23505', detail = format('Key (name)=(%s) is a registered name.', new.name);
  end if;
  return new;
end $$;

drop trigger if exists bwallet_reservation_name_guard on public.bwallet_paymail_reservations;
create trigger bwallet_reservation_name_guard
  before insert or update of name, claimed_at, released_at on public.bwallet_paymail_reservations
  for each row execute function public.bwallet_reservation_name_guard();

-- A name may not be registered (or renamed to) while a live, unclaimed reservation holds it. The detail names the
-- alias key so the server's existing "taken" check (paymailStore aliasTaken) reads it as taken.
create or replace function public.bwallet_alias_reservation_guard() returns trigger
language plpgsql
set search_path = public, extensions, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and new.alias = old.alias then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bwallet-name|' || lower(new.alias::text), 0));
  if exists (
    select 1 from public.bwallet_paymail_reservations r
     where r.name = new.alias
       and r.claimed_at is null
       and r.released_at is null
       and r.last_activity_at > now() - interval '365 days'
  ) then
    raise exception 'name % is reserved', new.alias
      using errcode = '23505', detail = format('Key (alias)=(%s) is held by a reservation.', new.alias);
  end if;
  return new;
end $$;

drop trigger if exists bwallet_alias_reservation_guard on public.bwallet_paymail_aliases;
create trigger bwallet_alias_reservation_guard
  before insert or update of alias on public.bwallet_paymail_aliases
  for each row execute function public.bwallet_alias_reservation_guard();

-- The claim, in one transaction: the reservation is marked claimed by p_key and the name written, or neither.
-- Returns 'ok' | 'already' (claimed by this key before) | 'claimed' (by another key) | 'wrong-account' (another
-- Google account's reservation) | 'gone' (none, released, or ran out: released here) | 'taken' (p_new is false and
-- the name is not p_key's). A name that went to someone else meanwhile raises 23505 and rolls the whole call back.
create or replace function public.bwallet_claim_reservation(
  p_id uuid,
  p_sub_hash text,
  p_key text,
  p_alias text,
  p_primary boolean,
  p_display_name text,
  p_new boolean
) returns text
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  r public.bwallet_paymail_reservations%rowtype;
begin
  p_key := lower(p_key);
  p_alias := lower(p_alias);
  if p_key !~ '^0[23][0-9a-f]{64}$' then
    raise exception 'bwallet_claim_reservation: bad key' using errcode = '22023';
  end if;
  if p_sub_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'bwallet_claim_reservation: bad account' using errcode = '22023';
  end if;
  if p_alias !~ '^[a-z0-9]([a-z0-9_-]{0,30}[a-z0-9])?$' then
    raise exception 'bwallet_claim_reservation: bad name' using errcode = '22023';
  end if;
  select * into r from public.bwallet_paymail_reservations where id = p_id for update;
  if not found or r.released_at is not null then
    return 'gone';
  end if;
  if r.google_sub_hash <> p_sub_hash then
    return 'wrong-account';
  end if;
  if r.claimed_at is not null then
    return case when r.claimed_key = p_key then 'already' else 'claimed' end;
  end if;
  if r.last_activity_at <= now() - interval '365 days' then
    update public.bwallet_paymail_reservations
       set released_at = now(), updated_at = now()
     where id = p_id;
    return 'gone';
  end if;
  if not p_new and not exists (
    select 1 from public.bwallet_paymail_aliases a
     where a.alias = p_alias::citext and a.identity_key = p_key and a.kind = 'plain'
  ) then
    return 'taken';
  end if;
  update public.bwallet_paymail_reservations
     set claimed_at = now(), claimed_key = p_key, claimed_alias = p_alias::citext, updated_at = now()
   where id = p_id;
  if p_new then
    insert into public.bwallet_paymail_aliases (alias, identity_key, kind, is_primary, display_name, updated_at)
    values (p_alias::citext, p_key, 'plain', coalesce(p_primary, false), left(p_display_name, 64), now());
  end if;
  return 'ok';
end $$;

-- The sweep: release every unclaimed reservation idle since p_before. Idempotent; returns how many it released.
create or replace function public.bwallet_release_stale_reservations(
  p_before timestamptz default now() - interval '365 days'
) returns integer
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  n integer;
begin
  update public.bwallet_paymail_reservations
     set released_at = now(), updated_at = now()
   where claimed_at is null and released_at is null and last_activity_at < p_before;
  get diagnostics n = row_count;
  return n;
end $$;

revoke all on function public.bwallet_claim_reservation(uuid, text, text, text, boolean, text, boolean)
  from public, anon, authenticated;
grant execute on function public.bwallet_claim_reservation(uuid, text, text, text, boolean, text, boolean)
  to service_role;
revoke all on function public.bwallet_release_stale_reservations(timestamptz) from public, anon, authenticated;
grant execute on function public.bwallet_release_stale_reservations(timestamptz) to service_role;
revoke all on function public.bwallet_reservation_name_guard() from public, anon, authenticated;
revoke all on function public.bwallet_alias_reservation_guard() from public, anon, authenticated;

commit;
notify pgrst, 'reload schema';
