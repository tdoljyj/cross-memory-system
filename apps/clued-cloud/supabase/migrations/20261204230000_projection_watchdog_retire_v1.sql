-- clued-release: breaking 退役投影 watchdog（任务 0acec439，PLAN-projection-watchdog-20261204 第 3 节）：删 clued_watchdog 的 tick、evaluate、evaluate_snapshot(_v2)、status_v1 与 state、events 两表，删心跳 RPC public.clued_mcp_projection_refresh_heartbeat 与表 clued_private.projection_refresh_heartbeat；Worker 自 20261118 起不再调心跳 RPC，其余对象只有本库 cron 与旧发布门（读取包在 savepoint 里，读不到只记录）在用，Worker 与任何 API 角色都不调
--
-- The watchdog alerted nobody and judged a system that has moved on: the
-- Builder heartbeat lost its writer on 2026-11-18 and builder_served follows the
-- tenant's grants since 20261118090000_worker_due_v1. The release gate checks
-- the served projections live from the snapshot, which stays. Everything else
-- of the watchdog goes in one step: the hourly cron job, its functions and
-- tables (history-only 20260924014938, 20260924015654, 20260924015924; the
-- status window of 20261204190000), the heartbeat RPC and table, and the
-- snapshot's heartbeat field. The schema clued_watchdog stays for the snapshot.

do $cron$
begin
  if to_regclass('cron.job') is not null then
    if exists (select from cron.job where jobname = 'clued-projection-watchdog-hourly') then
      perform cron.unschedule('clued-projection-watchdog-hourly');
    end if;
  end if;
end $cron$;

drop function if exists clued_watchdog.projection_watchdog_status_v1();
drop function if exists clued_watchdog.projection_watchdog_tick();
drop function if exists clued_watchdog.projection_watchdog_evaluate();
drop function if exists clued_watchdog.projection_watchdog_evaluate_snapshot_v2(jsonb,timestamptz,text[]);
drop function if exists clued_watchdog.projection_watchdog_evaluate_snapshot(jsonb,timestamptz);
-- state references events (last_event_id).
drop table if exists clued_watchdog.projection_watchdog_state;
drop table if exists clued_watchdog.projection_watchdog_events;

-- The snapshot keeps production's definition (20260929190000 with the
-- builder_served edit of 20261118090000) and loses only its heartbeat field.
-- Edited in place like 20261118090000: the exact field text must occur once,
-- or nothing changes. CREATE OR REPLACE keeps the owner, the attributes and the
-- grants (clued_release_turing reads it for the release gate).
do $migration$
declare
  signature constant regprocedure := 'clued_watchdog.projection_watchdog_snapshot()'::regprocedure;
  field constant text := $field$    'heartbeat',(select jsonb_build_object(
      'last_started_at',b.last_started_at,'last_finished_at',b.last_finished_at,
      'last_result',b.last_result)
      from clued_private.projection_refresh_heartbeat b where b.id),
$field$;
  definition text := pg_catalog.pg_get_functiondef(signature);
begin
  if pg_catalog.array_length(pg_catalog.string_to_array(definition, field), 1) <> 2 then
    raise exception 'projection_watchdog_snapshot changed: the heartbeat field is not there exactly once';
  end if;
  execute pg_catalog.replace(definition, field, '');
end $migration$;

drop function if exists public.clued_mcp_projection_refresh_heartbeat(text,jsonb);
drop table if exists clued_private.projection_refresh_heartbeat;

-- The watchdog role read only the snapshot. Its two grants go, then the role:
-- production's only member is postgres, the creator's administrative edge.
-- Dropping it is cleanup, not a release precondition: if anything still
-- depends on it, or this login may not drop it, it stays without privileges.
do $role$
begin
  if exists (select from pg_catalog.pg_roles where rolname = 'clued_projection_watchdog') then
    revoke all on function clued_watchdog.projection_watchdog_snapshot() from clued_projection_watchdog;
    revoke all on schema clued_watchdog from clued_projection_watchdog;
    begin
      drop role clued_projection_watchdog;
    exception when dependent_objects_still_exist or insufficient_privilege then
      raise warning 'clued_projection_watchdog kept without privileges: %', sqlerrm;
    end;
  end if;
end $role$;
