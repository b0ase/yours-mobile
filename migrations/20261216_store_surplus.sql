-- Extra Store payments we refused but whose money arrived. NOT RUN YET: the owner runs it, before the site deploy that
-- ships site/lib/storeSurplus.js. Additive and idempotent: safe to run twice.
-- Without this table the site still refuses those payments exactly as before, and logs "STORE SURPLUS NOT RECORDED"
-- for each one (refund by hand); the buyer's mine / owned answers carry an empty `surplus` list.
--
-- A Store claim (theme order, theme buy, deposit; site/lib/storeClaim.js) can be refused after the payer broadcast:
-- the quote was already paid, another payment for it is on its way, the item is already owned, or the txid is held
-- elsewhere. The site writes the payment here only once it has checked it pays that quote (the tx parses, its id
-- matches, exact sats to our pay address with the quote's memo, its input scripts verify; or an earlier claim for the
-- same quote checked it), never for a bare txid. One row per txid (the first refusal wins).
--   kind / ref_id / quote_id   the record and quote it was refused for (ref_id = theme_orders / theme_purchases /
--                              theme_deposits id);
--   sats                       what it paid us (the quote's exact price);
--   reason                     the refusal (quote_used, payment_pending, already_owned, tx_used...);
--   status                     open (to refund) → refunded (refund_txid set by hand) or kept (honoured after all: the
--                              payment it gave way to never landed, so it paid its quote; set by the site);
--   note / resolved_at         by hand, or by the site when it marks a row kept.
-- Written only by the site server with the service role. RLS on with no policies: anon/authenticated can't read or write.
begin;

create table if not exists public.store_surplus (
  txid text primary key check (txid ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('order', 'buy', 'deposit')),
  ref_id text not null,
  quote_id text not null,
  identity_key text not null check (identity_key ~ '^0[23][0-9a-f]{64}$'),
  sats bigint not null check (sats > 0),
  reason text not null default '',
  status text not null default 'open' check (status in ('open', 'refunded', 'kept')),
  refund_txid text check (refund_txid is null or refund_txid ~ '^[0-9a-f]{64}$'),
  note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists store_surplus_identity_idx on public.store_surplus (identity_key, created_at desc);
create index if not exists store_surplus_open_idx on public.store_surplus (created_at desc) where status = 'open';
alter table public.store_surplus enable row level security;
revoke all on public.store_surplus from anon, authenticated;

commit;
notify pgrst, 'reload schema';
