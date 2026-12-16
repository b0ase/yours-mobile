-- One paid $99 Edition per slug, and one paid renewal per period. NOT RUN YET: the owner runs it, after reviewing the
-- duplicates the first select lists; before or after the site deploy that ships the edition conflict check in
-- site/lib/themeOrders.js (the site handles this index either way). Idempotent: safe to run twice.
--
-- The site now refuses a second payment for an edition (another device's quote, a second renewal of the same year)
-- before it is recorded; this is the database's own backstop. theme_orders rows:
--   an edition   renews is null; quoted → paid → building → review → live (or declined);
--   a renewal    renews = slug; quoted → paid; expires_at is the edition's expiry it extends while quoted, and that
--                plus a year once paid (from the old expiry while it is in the future, else from the payment).
-- So:
--   theme_orders_one_paid_edition   at most one edition row per slug in paid / building / live. 'review' is left out:
--                                   it is also where the site puts a payment that clashed with a paid edition (refund
--                                   by hand), and the site moves a clashing payment there when this index refuses it;
--   theme_orders_one_paid_renewal   at most one paid renewal per slug ending at the same moment: two renewals paid from
--                                   the same (future) expiry both end a year after it, the double-renewal case.
--                                   Renewal rows never touch the edition index (renews is not null).

-- 1. Review these first. Any row listed would make the index below fail: move the extra payments (not the first one
--    paid) to status 'review' and refund them by hand, then run the rest.
select 'edition' as what, slug, null::timestamptz as expires_at, count(*) as n,
       array_agg(id::text || ' ' || status || ' ' || coalesce(txid, '') order by paid_at) as rows
  from public.theme_orders
  where renews is null and status in ('paid', 'building', 'live')
  group by slug having count(*) > 1
union all
select 'renewal', slug, expires_at, count(*),
       array_agg(id::text || ' ' || status || ' ' || coalesce(txid, '') order by paid_at)
  from public.theme_orders
  where renews is not null and status in ('paid', 'building', 'live')
  group by slug, expires_at having count(*) > 1;

-- 2. The indexes.
begin;

create unique index if not exists theme_orders_one_paid_edition on public.theme_orders (slug)
  where renews is null and status in ('paid', 'building', 'live');
create unique index if not exists theme_orders_one_paid_renewal on public.theme_orders (slug, expires_at)
  where renews is not null and status in ('paid', 'building', 'live');

commit;
notify pgrst, 'reload schema';
