-- PROPOSED, NOT RUN. Names reserved for an X account, claimed with Continue with X (owner, 3 Dec 2026:
-- "build Hooligan@bwalletX.com claim for @fthooligan so only @fthooligan can claim it"). Owner approval needed first.
-- Additive and idempotent: safe to run twice, and safe whether or not migrations/20261111_paymail_x_holds.sql ran.
--
-- The reservation IS the existing X hold (bwallet_paymail_x_holds, site/lib/xHolds.js): one plain alias kept for ONE
-- X account, by X's numeric user id (never the @name). While it is live and unclaimed nobody else can register the
-- alias. This adds the one field the hold lacked, `reserved_by` (who made it), and re-states the table exactly as
-- 20261111 made it so this file also works on its own. Column ↔ reservation field:
--
--   alias          the reserved name
--   x_user_id      the X account's numeric id (decides everything)
--   x_handle       the @name when it was reserved (words on the claim page only)
--   reserved_by    who reserved it (an operator label, e.g. 'rb'); NEW
--   created_at     when
--   claimed_key    the identity key that claimed it (set once, never overwritten)
--   claimed_at     when it was claimed
--
-- The claim proof is Continue with X (site/lib/xFront.js): the current bwallet_x_links row for that X id names the
-- wallet's key, or the register request carries the signed x-link attestation. bwallet_x_links comes from
-- site/migrations-proposed/20261202_x_links.sql, which must run too (until it does, only the older proofs work).
begin;

create table if not exists public.bwallet_paymail_x_holds (
  alias citext primary key check (alias ~ '^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$'),
  x_user_id text not null check (x_user_id ~ '^[0-9]{1,25}$'),
  x_handle text not null default '' check (x_handle ~ '^[a-z0-9_]{0,15}$'),
  note text not null default '' check (char_length(note) <= 200),
  near boolean not null default true,
  expires_at timestamptz,
  released_at timestamptz,
  claimed_at timestamptz,
  claimed_key text check (claimed_key is null or claimed_key ~ '^0[23][0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
create index if not exists bwallet_paymail_x_holds_x_user on public.bwallet_paymail_x_holds (x_user_id);

alter table public.bwallet_paymail_x_holds
  add column if not exists reserved_by text not null default ''
  check (reserved_by ~ '^[A-Za-z0-9_.@$-]{0,64}$');

alter table public.bwallet_paymail_x_holds enable row level security;
revoke all on public.bwallet_paymail_x_holds from anon, authenticated;

commit;
notify pgrst, 'reload schema';
