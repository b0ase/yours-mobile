-- ⚠ NOT USED. DON'T RUN THIS. We don't put repeating jobs in the live database: somebody with a stolen password could hide
-- one of their own among them. A daily timer on the server runs the clean-up instead.
-- What it was: Switches on the nightly clean-up of bwallet_paymail_set_aside (28 Dec 2026). It was to run after
-- 20261228_paymail_delete_waiting.sql and well before anything there is 90 days old. Safe to run twice.
--   ssh hetzner "docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1" < migrations/20261228_paymail_set_aside_cleanup_on.sql
-- It ends by showing the job. To see that it ran, the next day:
--   select status, return_message, start_time from cron.job_run_details order by start_time desc limit 3;
-- To switch it off: select cron.unschedule('bwallet-set-aside-cleanup');
create extension if not exists pg_cron;
-- A job of this name that is there already is replaced.
select cron.schedule('bwallet-set-aside-cleanup', '41 3 * * *', 'select public.bwallet_set_aside_cleanup()');
select jobname, schedule, command, username, active from cron.job where jobname = 'bwallet-set-aside-cleanup';
