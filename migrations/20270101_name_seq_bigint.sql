-- Room for a name's version number above 2147483647. NOT RUN YET: the owner runs it (or OKs it).
-- Until it has run, a name already at that number can't be signed again or sent on. Nothing else changes: every stored
-- number, signature and log entry stays as it is (the log's hash covers the number as text).
-- All of it or none of it: one transaction, which waits at most a few seconds for each table.
begin;
set local lock_timeout = '5s';
alter table public.bwallet_name_bindings alter column seq type bigint;
alter table public.bwallet_name_handovers alter column seq type bigint;
alter table public.bwallet_name_log alter column seq type bigint;
-- Made by a migration of its own, which may not have run here yet (that one then needs bigint too).
do $$
begin
  if to_regclass('public.name_token_origins') is not null then
    alter table public.name_token_origins alter column binding_seq type bigint;
  end if;
end
$$;
-- The log's trigger keeps a plan made for the old type in every open connection, and would refuse every new entry (so
-- every claim, move and release) until they reconnect. Touching the function makes them all plan it again.
alter function public.bwallet_name_log_chain() cost 100;
commit;
notify pgrst, 'reload schema';
