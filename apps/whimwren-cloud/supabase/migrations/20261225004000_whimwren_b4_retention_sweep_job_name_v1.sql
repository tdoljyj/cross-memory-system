-- Whimwren rename B4, the last pg_cron job name: clued-retention-sweep -> whimwren-retention-sweep.
-- B8's 20261224238000_whimwren_b8_cron_job_names_v1 renamed the other five jobs and left this one, because the
-- production release workflow reads the job by name for its retention warning. That workflow now reads either name,
-- so the job can be renamed before the workflow drops the old one (a later change).
-- The migration login cannot update cron.job (it holds SELECT only), and pg_cron 1.6's cron.alter_job cannot rename.
-- So, in this one transaction, the job is scheduled again under the new name with the old row's exact schedule and
-- command (copied from the row, not retyped) and its active flag, and the old name is unscheduled. Only the name and
-- the jobid change. Run history in cron.job_run_details stays under the old jobid; nothing in the repo looks a job up
-- by jobid. The job is never scheduled twice: a failure anywhere rolls both steps back.
-- A database that already has only the new name, or has neither name, is left as it is, so the file can run again.
-- Rollback: docs/maintenance/rollback/20261225004000_whimwren_b4_retention_sweep_job_name_v1.rollback.sql.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rename$
declare
  old_job record;
  new_id bigint;
begin
  if to_regclass('cron.job') is null then return; end if;
  if exists (select 1 from cron.job where jobname = 'clued-retention-sweep')
     and exists (select 1 from cron.job where jobname = 'whimwren-retention-sweep') then
    raise exception 'whimwren_b4r_both_names_present';
  end if;
  if (select count(*) from cron.job where jobname = 'clued-retention-sweep') > 1 then
    raise exception 'whimwren_b4r_job_ambiguous';
  end if;
  select jobid, schedule, command, active, username into old_job from cron.job where jobname = 'clued-retention-sweep';
  if not found then return; end if;
  if old_job.schedule <> '37 20 * * *' then raise exception 'whimwren_b4r_schedule_unexpected'; end if;
  if old_job.username <> current_user then raise exception 'whimwren_b4r_owner_unexpected'; end if;
  perform cron.unschedule('clued-retention-sweep');
  new_id := cron.schedule('whimwren-retention-sweep', '37 20 * * *', old_job.command);
  if not old_job.active then perform cron.alter_job(new_id, active := false); end if;
  if exists (select 1 from cron.job where jobname = 'clued-retention-sweep')
     or not exists (select 1 from cron.job where jobid = new_id and jobname = 'whimwren-retention-sweep'
       and schedule = old_job.schedule and command = old_job.command and active = old_job.active) then
    raise exception 'whimwren_b4r_rename_not_applied';
  end if;
end $rename$;
