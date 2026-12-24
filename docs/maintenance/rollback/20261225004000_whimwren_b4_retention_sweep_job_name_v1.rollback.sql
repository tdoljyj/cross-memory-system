-- Rollback for 20261225004000_whimwren_b4_retention_sweep_job_name_v1.sql: whimwren-retention-sweep -> clued-retention-sweep.
-- Same way as the migration (the login cannot update cron.job): schedule the old name with the current row's exact
-- schedule, command and active flag, then unschedule the new name, in one transaction. The jobid changes again;
-- run history stays under the jobids it was recorded with.
-- Safe while the production release workflow still reads either name. Once the follow-up that reads only
-- whimwren-retention-sweep is on main, rolling back makes its retention warning read 'absent' (it warns, never fails).
-- Run as one transaction with the migration login; it is not a migration file and is not recorded in schema_migrations.
-- 不是迁移文件，发布流程不会自己跑它；要退回时由 Owner 批准后单独执行一次（整份一个事务）。
begin;
set local lock_timeout = '5s';
do $rollback$
declare
  cur record;
  old_id bigint;
begin
  if to_regclass('cron.job') is null then return; end if;
  if exists (select 1 from cron.job where jobname = 'clued-retention-sweep')
     and exists (select 1 from cron.job where jobname = 'whimwren-retention-sweep') then
    raise exception 'whimwren_b4r_rollback_both_names_present';
  end if;
  select jobid, schedule, command, active into cur from cron.job where jobname = 'whimwren-retention-sweep';
  if not found then return; end if;
  perform cron.unschedule('whimwren-retention-sweep');
  old_id := cron.schedule('clued-retention-sweep', cur.schedule, cur.command);
  if not cur.active then perform cron.alter_job(old_id, active := false); end if;
end $rollback$;
-- Expect one row: clued-retention-sweep, '37 20 * * *', command md5 d59afaf919c176c48a77583cd2723127, active true.
select jobid, jobname, schedule, md5(command) as command_md5, active from cron.job
 where jobname in ('clued-retention-sweep', 'whimwren-retention-sweep');
commit;
