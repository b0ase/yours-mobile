-- The clean-up of bwallet_paymail_set_aside counts its 12 months from the day a wallet's last name went, however it went
-- (28 Dec 2026). NOT RUN YET: the owner runs it, after 20261228_paymail_delete_waiting.sql and before the clean-up is
-- switched on. It replaces one function and touches no table. Safe to run twice.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261229_paymail_set_aside_clock.sql
--
-- A wallet can lose its last name without deleting it, by handing it to another wallet. So each night, before anything is
-- removed, the clock of every wallet that still has a name starts again. When its last name goes, by any way, the 12
-- months count from that day or the night before. Records of an address nobody paid still go 90 days after they were set
-- aside.
--
-- The clean-up runs from a daily timer on the server, not from the database (no pg_cron).
--
-- Rollback: run the bwallet_set_aside_cleanup part of 20261228_paymail_delete_waiting.sql again.
begin;

create or replace function public.bwallet_set_aside_cleanup() returns integer
language plpgsql
security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  n integer;
begin
  update public.bwallet_paymail_set_aside s
     set set_aside_at = now()
   where s.txid is not null
     and exists (select 1 from public.bwallet_paymail_aliases a where a.identity_key = s.identity_key);
  delete from public.bwallet_paymail_set_aside s
   where s.set_aside_at < now() - interval '12 months'
      or (s.txid is null and s.set_aside_at < now() - interval '90 days');
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.bwallet_set_aside_cleanup() from public, anon, authenticated, service_role;

commit;
notify pgrst, 'reload schema';
