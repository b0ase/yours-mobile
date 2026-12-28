-- Deleting a wallet's paymail, or one of its names, in one step (28 Dec 2026). NOT RUN YET: the owner runs it.
-- Additive and idempotent: safe to run twice. site/lib/paymailStore.js deleteNames, site/lib/paymail.js `delete` and
-- `unlink`.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261228_paymail_delete_waiting.sql
--
-- bwallet_delete_paymail(p_key, p_alias, p_agreed, p_agreed_arriving, p_agreed_satoshis) deletes one name of an identity key with its payment records, or,
-- with p_alias null, every name, forward and payment record of that key. Or nothing. It answers jsonb:
--   { deleted: false, reason: 'waiting', waiting, unconfirmed, satoshis, arriving, references, arriving_references }
--                                           payments are waiting (the two lists are null when there are over 500 in all)
--   { deleted: false, reason: 'blocked' }   another wallet's payment records use one of these names
--   { deleted: false, reason: 'gone' }      p_alias is not this wallet's
--   { deleted: true, aliases, payments, waiting, satoshis, arriving }
-- waiting   payments not collected yet, every one of them: received, and delivered but not confirmed by the network
--           (`unconfirmed`: pending with a txid). One of those stops counting only when the network was first found not to
--           have it a full day ago (missing_since), for the same transaction (missing_txid = txid), and it was clearly
--           not there just now either (missing_checked_at, in the last 5 minutes).
-- arriving  payment addresses given out in the last 15 minutes and not used yet: a payment may be on its way.
-- p_agreed, p_agreed_arriving, p_agreed_satoshis   the lists and the total an earlier refusal gave, which the owner was
--           shown and agreed to give up. It deletes only what is within that: every waiting payment is in p_agreed and
--           their total is no higher, and every arriving one was arriving then (or waiting). A payment delivered since to
--           an address in p_agreed_arriving is not covered. Fewer than agreed is fine. Null or empty = nothing agreed.
--
-- bwallet_paymail_aliases.closing_at: a refusal for something not settled yet (unconfirmed or arriving) sets it on
-- those names. For 30 minutes the server gives out no new payment address for them, so new requests can't hold a delete
-- up beyond one 15 minute window, and nobody pays a name about to go. If the owner leaves it, the name receives again
-- by itself.
-- bwallet_paymail_payments.missing_*: what the server found when the owner asked to delete: the transaction the network
-- doesn't have, when that was first seen, and when it was last seen clearly. Only a note: the payment keeps its record and
-- can still be received. For another transaction the clock starts again.
--
-- Locks, in this order everywhere: names (by alias), then payments. A rename updates its name row and then, through
-- the foreign key, that name's payments; so the names of every payment touched here are locked first too, also one that
-- has moved to another wallet. A new payment row needs a share lock on its name: it waits, then fails, and the payer
-- gets an error before paying. A write to a payment row waits, then finds no row. Everything is one transaction.
--
-- Order: run this BEFORE the site deploys (a merge to bwallet deploys it). Until then deletion and unlinking answer
-- 503 delete_unavailable and delete nothing; paying and receiving work as before.
--
-- It gives up after 3 seconds if it can't get a table (`canceling statement due to lock timeout`), rather than hold up
-- live payments behind it. Nothing has changed then: run it again.
--
-- Rollback (deletion and unlinking then answer 503; the two columns can stay):
--   begin;
--   drop function if exists public.bwallet_delete_paymail(text, text, text[], text[], bigint);
--   commit;
--   notify pgrst, 'reload schema';
begin;
set local lock_timeout = '3s';

alter table public.bwallet_paymail_aliases add column if not exists closing_at timestamptz;
alter table public.bwallet_paymail_payments
  add column if not exists missing_txid text,
  add column if not exists missing_since timestamptz,
  add column if not exists missing_checked_at timestamptz;

create or replace function public.bwallet_delete_paymail(
  p_key text,
  p_alias text default null,
  p_agreed text[] default null,
  p_agreed_arriving text[] default null,
  p_agreed_satoshis bigint default null
) returns jsonb
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  v_names text[];
  v_closing timestamptz;
  n_waiting integer;
  n_unconfirmed integer;
  n_sats bigint;
  n_arriving integer;
  v_waiting text[];
  v_arriving text[];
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
  select coalesce(array_agg(a.alias::text), '{}'), max(a.closing_at)
    into v_names, v_closing
    from public.bwallet_paymail_aliases a
   where a.identity_key = p_key and (p_alias is null or a.alias::text = p_alias);
  if p_alias is not null and v_names = '{}' then
    return jsonb_build_object('deleted', false, 'reason', 'gone');
  end if;

  perform 1 from public.bwallet_paymail_payments p
    where p.identity_key = p_key and (p_alias is null or p.alias::text = p_alias) order by p.reference for update;
  select count(*), count(*) filter (where w.status = 'pending'), coalesce(sum(w.satoshis), 0),
         coalesce(array_agg(w.reference order by w.reference), '{}')
    into n_waiting, n_unconfirmed, n_sats, v_waiting
    from public.bwallet_paymail_payments w
   where w.identity_key = p_key and (p_alias is null or w.alias::text = p_alias)
     and (w.status = 'received'
          or (w.status = 'pending' and w.txid is not null
              and not coalesce(w.missing_txid = w.txid
                               and w.missing_since <= now() - interval '1 day'
                               and w.missing_checked_at > now() - interval '5 minutes', false)));
  select count(*), coalesce(array_agg(p.reference order by p.reference), '{}') into n_arriving, v_arriving
    from public.bwallet_paymail_payments p
   where p.identity_key = p_key and (p_alias is null or p.alias::text = p_alias)
     and p.status = 'pending' and p.txid is null and p.created_at > now() - interval '15 minutes';

  if not (v_waiting <@ coalesce(p_agreed, '{}')
          and n_sats <= coalesce(p_agreed_satoshis, 0)
          and v_arriving <@ (coalesce(p_agreed_arriving, '{}') || coalesce(p_agreed, '{}'))) then
    if (n_unconfirmed > 0 or n_arriving > 0) and (v_closing is null or v_closing < now() - interval '30 minutes') then
      update public.bwallet_paymail_aliases set closing_at = now()
       where identity_key = p_key and alias::text = any(v_names);
    end if;
    return jsonb_build_object('deleted', false, 'reason', 'waiting', 'waiting', n_waiting,
                              'unconfirmed', n_unconfirmed, 'satoshis', n_sats, 'arriving', n_arriving,
                              'references', case when n_waiting + n_arriving <= 500 then to_jsonb(v_waiting) end,
                              'arriving_references',
                              case when n_waiting + n_arriving <= 500 then to_jsonb(v_arriving) end);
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

  delete from public.bwallet_paymail_payments
   where identity_key = p_key and (p_alias is null or alias::text = p_alias);
  get diagnostics n_payments = row_count;
  delete from public.bwallet_paymail_aliases where identity_key = p_key and alias::text = any(v_names);
  get diagnostics n_aliases = row_count;
  if p_alias is null then
    delete from public.bwallet_paymail_forwards where identity_key = p_key;
  end if;
  return jsonb_build_object('deleted', true, 'aliases', n_aliases, 'payments', n_payments, 'waiting', n_waiting,
                            'satoshis', n_sats, 'arriving', n_arriving);
end $$;

revoke all on function public.bwallet_delete_paymail(text, text, text[], text[], bigint) from public, anon, authenticated;
grant execute on function public.bwallet_delete_paymail(text, text, text[], text[], bigint) to service_role;

commit;
notify pgrst, 'reload schema';
