-- Roll back 20270101150000_retention_trace_7d_v1: 35 days again. Rows already deleted come back only from the
-- backup taken by that release.
set local lock_timeout='5s';
create or replace function whimwren_private.retention_receipt_expired_v1(r public.whimwren_audit_receipts, p_at timestamptz)
returns boolean language sql stable set search_path='' as $$
  select r.created_at < p_at - interval '35 days'
    and r.operation = any(whimwren_private.retention_receipt_trace_operations_v1())
    and (
      (r.operation = any(array['restore','session_renew','currentness_reconcile'])
        and r.object_type in ('session','currentness')
        and not exists (select 1 from public.whimwren_continuity_sessions s
          where s.id = case when r.object_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                            then r.object_id::uuid end
            and coalesce(s.ended_at, s.expires_at) >= p_at - interval '35 days'))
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

drop function if exists whimwren_private.retention_rule_expired_sessions_v1(timestamptz);
-- NOT VALID: events and checkpoints may already name sessions that were deleted.
alter table public.whimwren_context_events add constraint whimwren_context_events_session_id_fkey
  foreign key (session_id) references public.whimwren_continuity_sessions(id) on delete set null not valid;
alter table public.whimwren_context_checkpoints add constraint whimwren_context_checkpoints_session_id_fkey
  foreign key (session_id) references public.whimwren_continuity_sessions(id) on delete set null not valid;
