-- Read-only projection watchdog status for the production release gate (Task 0acec439).
--
-- The hourly tick (clued_watchdog.projection_watchdog_tick, history-only
-- 20260924015924) keeps its verdict in clued_watchdog.projection_watchdog_state
-- and queues model notifications in clued_watchdog.projection_watchdog_events.
-- Nothing outside the database could read either table, so whether the
-- watchdog stands at ANOMALY was unknown. This function returns the stored
-- verdict, nothing else: status, incident start, the open incident keys, when
-- the tick last ran, and how many notifications are still unprocessed (the
-- rows projection_watchdog_events_pending_idx covers). It writes nothing and
-- runs no evaluation.
--
-- Only the release gate's dedicated login (clued_release_turing, history-only
-- 20261019144310; it already has USAGE on clued_watchdog) may execute it. The
-- gate records the result in its evidence and never blocks a release on it.
-- Isolated fixtures without that login get the function without the grant.

create or replace function clued_watchdog.projection_watchdog_status_v1()
returns jsonb
language plpgsql
stable
security definer
set search_path=''
as $function$
begin
  return (
    select pg_catalog.jsonb_build_object(
      'schema','clued.projection-watchdog-status/v1',
      'observed_at',pg_catalog.clock_timestamp(),
      'status',coalesce(s.status,'UNKNOWN'),
      'incident_started_at',s.incident_started_at,
      'active_keys',pg_catalog.to_jsonb(coalesce(s.active_keys,'{}'::text[])),
      'last_seen_at',s.last_seen_at,
      'pending_event_count',(
        select pg_catalog.count(*)
        from clued_watchdog.projection_watchdog_events e
        where e.notify_model and e.processed_at is null))
    from (select true as singleton) k
    left join clued_watchdog.projection_watchdog_state s on s.singleton=k.singleton
  );
end
$function$;

revoke all on function clued_watchdog.projection_watchdog_status_v1()
  from public,anon,authenticated,service_role;

do $grant$
begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_release_turing') then
    grant execute on function clued_watchdog.projection_watchdog_status_v1()
      to clued_release_turing;
  end if;
end
$grant$;
