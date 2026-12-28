-- Deleting a wallet's paymail, in one step (28 Dec 2026). NOT RUN YET: the owner runs it. Additive and idempotent:
-- safe to run twice. site/lib/paymailStore.js deleteByKey, site/lib/paymail.js `delete`.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261228_paymail_delete_waiting.sql
--
-- bwallet_delete_paymail(p_key, p_accept) deletes every name, forward and payment record of one identity key, or
-- nothing. It answers jsonb:
--   { deleted: false, reason: 'waiting', waiting, satoshis, arriving }  payments are waiting: nothing changed
--   { deleted: false, reason: 'blocked' }   another wallet's payment records use one of these names: nothing changed
--   { deleted: true, aliases, payments, waiting, satoshis }
-- waiting   payments not collected yet: received ones, and delivered ones the network hasn't confirmed (pending with a
--           txid). Every one counts; the inbox lists only the oldest 50.
-- arriving  payment addresses given out in the last 5 minutes and not paid yet: the payer may be paying now (half of
--           all payments arrive within 3 seconds of that, 95% within 40).
-- p_accept  the number of waiting payments the owner was shown and agreed to give up; null = none. More than that
--           waiting refuses. With a number, `arriving` doesn't refuse.
--
-- Races: the wallet's name rows are locked first (a new payment row needs a share lock on its name, so it waits, then
-- fails: the payer gets an error before paying), then its payment rows (a delivery being written is seen, or waits
-- and finds the row gone, which the server answers with an error). Everything is one transaction.
--
-- Order: run this BEFORE the site deploys (a merge to bwallet deploys it). Until it exists, account deletion answers
-- 503 delete-unavailable and deletes nothing; everything else works.
--
-- Rollback (deletion then answers 503 until it is put back):
--   begin;
--   drop function if exists public.bwallet_delete_paymail(text, integer);
--   commit;
--   notify pgrst, 'reload schema';
begin;

create or replace function public.bwallet_delete_paymail(p_key text, p_accept integer default null) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  n_waiting integer;
  n_sats bigint;
  n_arriving integer;
  n_payments integer;
  n_aliases integer;
begin
  p_key := lower(p_key);
  if p_key is null or p_key !~ '^0[23][0-9a-f]{64}$' then
    raise exception 'bwallet_delete_paymail: bad key' using errcode = '22023';
  end if;
  if p_accept < 0 then
    raise exception 'bwallet_delete_paymail: bad count' using errcode = '22023';
  end if;
  perform 1 from public.bwallet_paymail_aliases where identity_key = p_key order by alias for update;
  perform 1 from public.bwallet_paymail_payments where identity_key = p_key order by reference for update;

  select count(*) filter (where status = 'received' or txid is not null),
         coalesce(sum(satoshis) filter (where status = 'received' or txid is not null), 0),
         count(*) filter (where status = 'pending' and txid is null and created_at > now() - interval '5 minutes')
    into n_waiting, n_sats, n_arriving
    from public.bwallet_paymail_payments
   where identity_key = p_key and status in ('pending', 'received');

  if n_waiting > coalesce(p_accept, 0) or (p_accept is null and n_arriving > 0) then
    return jsonb_build_object('deleted', false, 'reason', 'waiting', 'waiting', n_waiting, 'satoshis', n_sats,
                              'arriving', n_arriving);
  end if;

  if exists (
    select 1 from public.bwallet_paymail_payments p
      join public.bwallet_paymail_aliases a on a.alias = p.alias
     where a.identity_key = p_key and p.identity_key <> p_key
  ) then
    return jsonb_build_object('deleted', false, 'reason', 'blocked');
  end if;

  -- Reservations this wallet claimed are released, so a service never resolves them to a name that may later go to
  -- someone else (migrations/20261219_paymail_reservations.sql, which may not have run yet).
  if to_regclass('public.bwallet_paymail_reservations') is not null then
    update public.bwallet_paymail_reservations
       set released_at = now(), updated_at = now()
     where claimed_key = p_key and released_at is null;
  end if;

  delete from public.bwallet_paymail_payments where identity_key = p_key;
  get diagnostics n_payments = row_count;
  delete from public.bwallet_paymail_aliases where identity_key = p_key;
  get diagnostics n_aliases = row_count;
  delete from public.bwallet_paymail_forwards where identity_key = p_key;
  return jsonb_build_object('deleted', true, 'aliases', n_aliases, 'payments', n_payments, 'waiting', n_waiting,
                            'satoshis', n_sats);
end $$;

revoke all on function public.bwallet_delete_paymail(text, integer) from public, anon, authenticated;
grant execute on function public.bwallet_delete_paymail(text, integer) to service_role;

commit;
notify pgrst, 'reload schema';
