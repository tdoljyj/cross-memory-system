-- Whimwren rename B8, pg_cron job names. Five scheduled jobs still carry the old brand in their names:
--   clued-ci-lease-sweep, clued-ci-admission-failover, clued-binding-expiry-sweep, clued-storage-i9-conflict,
--   clued-credential-backup-purge  ->  the same names with whimwren- in place of clued-.
-- Only the name changes. The job row is updated in place, so its jobid, schedule, command, owner, active flag and run
-- history (cron.job_run_details, keyed by jobid) stay as they are, and no job is scheduled twice: there is never a
-- second copy that could run alongside the first.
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
declare
  pair text[];
  pairs text[][] := array[
    array['clued-ci-lease-sweep', 'whimwren-ci-lease-sweep'],
    array['clued-ci-admission-failover', 'whimwren-ci-admission-failover'],
    array['clued-binding-expiry-sweep', 'whimwren-binding-expiry-sweep'],
    array['clued-storage-i9-conflict', 'whimwren-storage-i9-conflict'],
    array['clued-credential-backup-purge', 'whimwren-credential-backup-purge']];
  n integer;
begin
  if to_regclass('cron.job') is null then return; end if;
  foreach pair slice 1 in array pairs loop
    execute 'update cron.job set jobname = $2 where jobname = $1' using pair[1], pair[2];
    get diagnostics n = row_count;
    if n > 1 then raise exception 'whimwren_b8c_job_ambiguous: %', pair[1]; end if;
  end loop;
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
