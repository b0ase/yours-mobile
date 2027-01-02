-- DRAFT, NOT RUN: the owner runs it (or OKs it).
-- The BSV price when a name-fee payment was first seen, so a payment that was enough when it was made still is when the
-- name is claimed later. Until this has run nothing breaks: the server goes by today's price and the price when the
-- payment was mined. Only the server (service_role) reads or writes it. No names or keys are in it.
begin;
create table if not exists public.bwallet_paymail_name_fee_seen (
  txid text primary key check (txid ~ '^[0-9a-f]{64}$'),
  rate numeric(18, 6) not null check (rate > 0),
  seen_at timestamptz not null default now()
);
alter table public.bwallet_paymail_name_fee_seen enable row level security;
revoke all on public.bwallet_paymail_name_fee_seen from public, anon, authenticated, service_role;
grant select, insert on public.bwallet_paymail_name_fee_seen to service_role;
commit;
notify pgrst, 'reload schema';

-- VERIFY (expects: 3 columns; relrowsecurity true; only service_role, with INSERT and SELECT)
--   select column_name, data_type from information_schema.columns where table_name = 'bwallet_paymail_name_fee_seen';
--   select relrowsecurity from pg_class where oid = 'public.bwallet_paymail_name_fee_seen'::regclass;
--   select grantee, privilege_type from information_schema.role_table_grants
--     where table_name = 'bwallet_paymail_name_fee_seen' and grantee in ('anon', 'authenticated', 'service_role');

-- ROLLBACK (nothing is deleted: without access the server works as it does before this runs)
--   begin; revoke all on public.bwallet_paymail_name_fee_seen from service_role; commit;
--   notify pgrst, 'reload schema';
