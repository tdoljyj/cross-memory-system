-- Whimwren rename B4, the last pg_cron job name: clued-retention-sweep -> whimwren-retention-sweep.
-- B8's 20261224238000_whimwren_b8_cron_job_names_v1 renamed the other five jobs and left this one, because the
-- production release workflow reads the job by name for its retention warning. That workflow now reads either name,
-- so the job can be renamed before the workflow drops the old one (a later change).
-- Only the name changes. The row is updated in place, so its jobid, schedule, command, owner, active flag and run
-- history (cron.job_run_details, keyed by jobid) stay as they are, and the job is never scheduled twice.
-- A database that already has the new name, or has no such job, is left as it is, so the file can run again.
-- Rollback: docs/maintenance/rollback/20261225004000_whimwren_b4_retention_sweep_job_name_v1.rollback.sql.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rename$
declare
  n integer;
begin
  if to_regclass('cron.job') is null then return; end if;
  if exists (select 1 from cron.job where jobname = 'clued-retention-sweep')
     and exists (select 1 from cron.job where jobname = 'whimwren-retention-sweep') then
    raise exception 'whimwren_b4r_both_names_present';
  end if;
  update cron.job set jobname = 'whimwren-retention-sweep' where jobname = 'clued-retention-sweep';
  get diagnostics n = row_count;
  if n > 1 then raise exception 'whimwren_b4r_job_ambiguous'; end if;
  if exists (select 1 from cron.job where jobname = 'clued-retention-sweep') then
    raise exception 'whimwren_b4r_old_job_name_left';
  end if;
end $rename$;
