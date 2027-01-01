set local lock_timeout='5s';
-- Owner 2027-01-01 (Decision 8f6935ae): machine trace receipts and expired session registrations are kept 7 days.
-- Which receipts count as trace, the delete guard and the daily job are unchanged.

create or replace function whimwren_private.retention_receipt_expired_v1(r public.whimwren_audit_receipts, p_at timestamptz)
returns boolean language sql stable set search_path='' as $$
  select r.created_at < p_at - interval '7 days'
    and r.operation = any(whimwren_private.retention_receipt_trace_operations_v1())
    and (
      (r.operation = any(array['restore','session_renew','currentness_reconcile'])
        and r.object_type in ('session','currentness')
        and not exists (select 1 from public.whimwren_continuity_sessions s
          where s.id = case when r.object_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                            then r.object_id::uuid end
            and coalesce(s.ended_at, s.expires_at) >= p_at - interval '7 days'))
      or
      (r.operation = any(array['work_claim_renew','work_claim_lease_extend_by_ci','work_claim_queue_keepalive','work_claim_merge_queue_join_by_ci'])
        and not exists (select 1 from whimwren_private.work_claims_v1 c
          where c.claim_id = case when r.object_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                  then r.object_id::uuid end
            and c.status in ('ACTIVE','DRAINING')))
      or
      (r.operation like 'ci_train_%')
      or
      (r.operation = 'projection_refresh'
        and exists (select 1 from public.whimwren_audit_receipts newer
          where newer.operation = 'projection_refresh'
            and newer.user_id = r.user_id and newer.context_key = r.context_key
            and newer.object_id = r.object_id and newer.id <> r.id
            and newer.created_at > r.created_at))
    )
$$;

-- Deleting a session clears the reference on its events and checkpoints; without these every delete scans both tables.
create index if not exists whimwren_context_events_session_idx
  on public.whimwren_context_events (session_id) where session_id is not null;
create index if not exists whimwren_context_checkpoints_session_idx
  on public.whimwren_context_checkpoints (session_id) where session_id is not null;

create or replace function whimwren_private.retention_rule_expired_sessions_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with due as (
    select s.id from public.whimwren_continuity_sessions s
     where coalesce(s.ended_at, s.expires_at) < p_at - interval '7 days'
     limit 2000 for update skip locked),
  removed as (
    delete from public.whimwren_continuity_sessions s using due where s.id = due.id returning 1)
  select count(*)::integer from removed
$$;

revoke all on function whimwren_private.retention_rule_expired_sessions_v1(timestamptz)
  from public, anon, authenticated, service_role;

-- Stock: run both rules now, until nothing is left or the time runs out. Neither may hold up the release.
do $stock$
declare v_rule text; v_count integer; v_round integer;
begin
  foreach v_rule in array array['retention_rule_expired_sessions_v1','retention_rule_audit_receipts_v1'] loop
    begin
      for v_round in 1..20 loop
        execute pg_catalog.format('select whimwren_private.%I($1)', v_rule) into v_count using clock_timestamp();
        exit when v_count = 0;
      end loop;
    exception when query_canceled or others then
      raise warning 'retention stock not cleared by %: % %', v_rule, sqlstate, sqlerrm;
    end;
  end loop;
end $stock$;
