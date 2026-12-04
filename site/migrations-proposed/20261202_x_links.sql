-- PROPOSED, NOT RUN. Continue with X (site/lib/xFront.js, docs/CONTINUE-WITH-X.md). Owner approval needed first.
--
-- bwallet_x_links: the CURRENT link for each X account. One X account → one bWalletX identity key at a time
-- (primary key x_id). Moving it to another key needs a fresh X login plus the wallet's signed "Replaces: <old key>".
-- `statement` + `signature` are the wallet's own signed words (BRC-100 createSignature, protocol
-- [2, 'bwalletx x link'], key id '1', counterparty 'anyone'), so anyone can re-check the row without trusting us.
-- Never an X token. Off chain only: on-chain anchoring will use salted hashes, never the X id in clear.
begin;

create table if not exists public.bwallet_x_links (
  x_id text primary key check (x_id ~ '^[0-9]{1,20}$'),
  x_username text not null check (x_username ~ '^[A-Za-z0-9_]{1,15}$'),
  identity_key text not null check (identity_key ~ '^0[23][0-9a-f]{64}$'),
  statement text not null,
  signature text not null check (signature ~ '^[0-9a-f]{16,200}$'),
  signed_at timestamptz not null,
  replaced_key text check (replaced_key is null or replaced_key ~ '^0[23][0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists bwallet_x_links_key on public.bwallet_x_links (identity_key);
alter table public.bwallet_x_links enable row level security;

-- bwallet_x_link_events: one row per completed link. `flow` (the server's one-time id for the X login it witnessed) is
-- the primary key, so a witnessed login links once. Also the abuse counters: new wallets per IP per hour (`new_key`,
-- a key never seen before) and key changes per X account per day (`changed`). `ip_hash` is a keyed hash, never the IP.
create table if not exists public.bwallet_x_link_events (
  flow text primary key check (flow ~ '^[A-Za-z0-9_-]{22}$'),
  x_id text not null,
  identity_key text not null check (identity_key ~ '^0[23][0-9a-f]{64}$'),
  new_key boolean not null,
  changed boolean not null,
  ip_hash text not null,
  created_at timestamptz not null default now()
);
create index if not exists bwallet_x_link_events_ip on public.bwallet_x_link_events (ip_hash, created_at);
create index if not exists bwallet_x_link_events_x on public.bwallet_x_link_events (x_id, created_at);
create index if not exists bwallet_x_link_events_key on public.bwallet_x_link_events (identity_key);
alter table public.bwallet_x_link_events enable row level security;
-- No policies: service role only (the site's API).

commit;
notify pgrst, 'reload schema';
