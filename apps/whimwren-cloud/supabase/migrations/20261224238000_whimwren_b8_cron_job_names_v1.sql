-- Whimwren rename B8, pg_cron job names. Five scheduled jobs still carry the old brand in their names:
--   clued-ci-lease-sweep, clued-ci-admission-failover, clued-binding-expiry-sweep, clued-storage-i9-conflict,
--   clued-credential-backup-purge  ->  the same names with whimwren- in place of clued-.
-- Only the name changes: schedule, command, owner and active flag stay the same. The publishing role may only read
-- cron.job, so the row cannot be updated in place. Each old name is unscheduled and its new name scheduled in this
-- one transaction, so no job is ever missing or scheduled twice. The jobid changes; earlier run history stays in
-- cron.job_run_details under the old jobid. A job whose old name is absent is left alone, so the file can run again.
--
-- clued-retention-sweep keeps its name here: the production release workflow reads that job by name for its
-- retention warning, and the workflow is a registered publisher source; it is renamed together with that workflow.
--
-- storage_conflict_require_scheduler_v1 checks the storage conflict job by name, so it changes in the same
-- transaction (from the exact body production held on 2026-12-24, md5 of prosrc; a body that already has the result
-- md5 is skipped, so the file can run again). Rollback: a migration that sets the old names back and restores the
-- old body, which is the from-body below with the new name swapped back.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rename$
begin
  if to_regclass('cron.job') is null then return; end if;
  if exists (select 1 from cron.job where jobname = 'clued-ci-lease-sweep') then
    perform cron.unschedule('clued-ci-lease-sweep');
    perform cron.schedule('whimwren-ci-lease-sweep', '1-59/10 * * * *', 'select whimwren_private.ci_job_lease_sweep_v1()');
  end if;
  if exists (select 1 from cron.job where jobname = 'clued-ci-admission-failover') then
    perform cron.unschedule('clued-ci-admission-failover');
    perform cron.schedule('whimwren-ci-admission-failover', '2-59/10 * * * *', 'select whimwren_private.ci_admission_failover_tick_v1()');
  end if;
  if exists (select 1 from cron.job where jobname = 'clued-binding-expiry-sweep') then
    perform cron.unschedule('clued-binding-expiry-sweep');
    perform cron.schedule('whimwren-binding-expiry-sweep', '3-59/10 * * * *', 'select whimwren_private.binding_expiry_sweep_v1()');
  end if;
  if exists (select 1 from cron.job where jobname = 'clued-storage-i9-conflict') then
    perform cron.unschedule('clued-storage-i9-conflict');
    perform cron.schedule('whimwren-storage-i9-conflict', '4-59/10 * * * *', 'select whimwren_private.storage_conflict_sweep_v1()');
  end if;
  if exists (select 1 from cron.job where jobname = 'clued-credential-backup-purge') then
    perform cron.unschedule('clued-credential-backup-purge');
    perform cron.schedule('whimwren-credential-backup-purge', '17 3 * * *', 'select whimwren_private.credential_backup_purge_v1()');
  end if;
end $rename$;

create or replace function pg_temp.b8c_patch(sig text, from_md5 text, to_md5 text, old_text text, new_text text)
returns void language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text;
  -- Under the old names (a test database before the rename expand) the production md5 cannot match; there only the
  -- exact anchor count guards the edit.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if position(old_text in body) = 0 and position(new_text in body) > 0 then return; end if;
  if not legacy and cur <> from_md5 then raise exception 'whimwren_b8c_body_changed: % %', sig, cur; end if;
  if (length(body) - length(replace(body, old_text, ''))) <> length(old_text) then
    raise exception 'whimwren_b8c_anchor_mismatch: %', sig;
  end if;
  execute replace(body, old_text, new_text);
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8c_result_mismatch: % %', sig, cur; end if;
end $fn$;

select pg_temp.b8c_patch($p$whimwren_private.storage_conflict_require_scheduler_v1()$p$,
  'fbc7d3f6d39546cfdedf533c17e9085c', '5bbaf36a58811853f3c803db443355cd',
  $p$where jobname='clued-storage-i9-conflict' and active$p$, $p$where jobname='whimwren-storage-i9-conflict' and active$p$);

-- The scheduler check passes under the new name, and no job keeps one of the five old names.
do $check$
begin
  if to_regclass('cron.job') is null then return; end if;
  perform whimwren_private.storage_conflict_require_scheduler_v1();
  if exists (select 1 from cron.job where jobname in ('clued-ci-lease-sweep', 'clued-ci-admission-failover',
      'clued-binding-expiry-sweep', 'clued-storage-i9-conflict', 'clued-credential-backup-purge')) then
    raise exception 'whimwren_b8c_old_job_name_left';
  end if;
end $check$;
