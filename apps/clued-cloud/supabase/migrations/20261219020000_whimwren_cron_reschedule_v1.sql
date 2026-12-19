-- whimwren rename, B8-R (task 7548e255): put the scheduled jobs back on the scheduler's books so the
-- launcher stops running the command text it loaded before the rename.
--
-- 20261217000000_whimwren_db_rename_expand_v1 step 7 moved every pg_cron job command to the whimwren_*
-- names with cron.alter_job. cron.job holds the new text, but the launcher keeps the job list it
-- loaded in memory: the production check of 2026-12-19 still reads `select clued_private.*` in
-- cron.job_run_details. cron.schedule under the job's own name is an upsert by name: it rewrites the
-- row and makes the launcher reload that job, and it touches no other object.
--
-- What this does, and nothing else:
--   * a job whose command names a whimwren_ object and that has a job name is re-registered with
--     cron.schedule(jobname, schedule, command). Job name, schedule and command stay byte for byte;
--     the active flag is put back through cron.alter_job only when the upsert changed it;
--   * a job of that kind with no job name (jobname is null) cannot be upserted by name, so it is
--     removed with cron.unschedule(jobid) and scheduled again with cron.schedule(schedule, command),
--     which leaves it unnamed as it was.
-- A job whose command does not name a whimwren_ object is left alone. A database without pg_cron is
-- left alone (to_regclass('cron.job') is null).
--
-- Re-runnable: the named upsert is idempotent, and the unnamed path ends in the same state (one
-- unnamed job with the same schedule and command). The active flag is compared before it is changed,
-- so a second run changes nothing.
do $wr_cron_reschedule$
declare
  r record;
  v_jobid bigint;
  v_named integer := 0;
  v_unnamed integer := 0;
begin
  if to_regclass('cron.job') is null then
    raise notice 'whimwren_cron_reschedule: cron.job is absent, nothing to do';
    return;
  end if;
  if to_regprocedure('cron.schedule(text,text,text)') is null
     or to_regprocedure('cron.schedule(text,text)') is null
     or to_regprocedure('cron.unschedule(bigint)') is null then
    raise exception 'whimwren_cron_reschedule_cron_api_missing';
  end if;
  if not has_function_privilege(current_user, 'cron.schedule(text,text,text)'::regprocedure, 'EXECUTE')
     or not has_function_privilege(current_user, 'cron.schedule(text,text)'::regprocedure, 'EXECUTE')
     or not has_function_privilege(current_user, 'cron.unschedule(bigint)'::regprocedure, 'EXECUTE') then
    raise exception 'whimwren_cron_reschedule_cron_privilege_missing:%', current_user;
  end if;

  for r in select j.jobid, j.jobname, j.schedule, j.command, j.active
             from cron.job j
            where j.command ~ '\mwhimwren_'
            order by j.jobid
  loop
    if r.jobname is not null then
      -- upsert by name: the job keeps its name, its schedule and its command
      perform cron.schedule(r.jobname, r.schedule, r.command);
      select j.jobid into v_jobid from cron.job j where j.jobname = r.jobname order by j.jobid desc limit 1;
      if v_jobid is not null
         and (select j.active from cron.job j where j.jobid = v_jobid) is distinct from r.active then
        if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                        where n.nspname = 'cron' and p.proname = 'alter_job') then
          raise exception 'whimwren_cron_reschedule_alter_job_missing:%', r.jobname;
        end if;
        perform cron.alter_job(v_jobid, active := r.active);
      end if;
      v_named := v_named + 1;
    else
      -- no name to upsert on: take it out and schedule it again without a name
      perform cron.unschedule(r.jobid);
      perform cron.schedule(r.schedule, r.command);
      v_unnamed := v_unnamed + 1;
    end if;
  end loop;

  raise notice 'whimwren_cron_reschedule: % named job(s) re-registered, % unnamed job(s) rescheduled',
    v_named, v_unnamed;
end
$wr_cron_reschedule$;
