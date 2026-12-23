create function clued_private.retention_receipt_trace_operations_v1()
returns text[] language sql immutable set search_path='' as $$
  select array[
    'restore', 'session_renew', 'currentness_reconcile',
    'work_claim_renew', 'work_claim_lease_extend_by_ci', 'work_claim_queue_keepalive',
    'ci_train_work_acquire', 'ci_train_claim_lease_extend', 'ci_train_work_renew',
    'ci_train_work_release', 'ci_train_merge_slot_touch', 'ci_train_merge_slot_return',
    'ci_train_merge_queue_keepalive', 'ci_train_merge_queue_yield', 'ci_train_queue_action_acquire',
    'ci_train_batch_acquire', 'ci_train_executor_enqueue',
    'work_claim_merge_queue_join_by_ci', 'projection_refresh'
  ]
$$;

create function clued_private.retention_receipt_expired_v1(r public.clued_audit_receipts, p_at timestamptz)
returns boolean language sql stable set search_path='' as $$
  select r.created_at < p_at - interval '35 days'
    and r.operation = any(clued_private.retention_receipt_trace_operations_v1())
    and (
      (r.operation = any(array['restore','session_renew','currentness_reconcile'])
        and r.object_type in ('session','currentness')
        and not exists (select 1 from public.clued_continuity_sessions s
          where s.id::text = r.object_id
            and coalesce(s.ended_at, s.expires_at) >= p_at - interval '35 days'))
      or
      (r.operation = any(array['work_claim_renew','work_claim_lease_extend_by_ci','work_claim_queue_keepalive','work_claim_merge_queue_join_by_ci'])
        and not exists (select 1 from clued_private.work_claims_v1 c
          where c.claim_id::text = r.object_id and c.status in ('ACTIVE','DRAINING')))
      or
      (r.operation like 'ci_train_%')
      or
      (r.operation = 'projection_refresh'
        and exists (select 1 from public.clued_audit_receipts newer
          where newer.operation = 'projection_refresh'
            and newer.user_id = r.user_id and newer.context_key = r.context_key
            and newer.object_id = r.object_id and newer.id <> r.id
            and newer.created_at > r.created_at))
    )
$$;

create function clued_private.retention_rule_audit_receipts_v1(p_at timestamptz)
returns integer language plpgsql set search_path='' as $$
declare
  v_anti text := '';
  v_sql text;
  v_count integer;
begin
  select coalesce(string_agg(pg_catalog.format(' and not exists (select 1 from %I.%I f where f.%I = c.id)',
      n.nspname, c.relname, a.attname), '' order by n.nspname, c.relname, a.attname), '')
  into v_anti
  from pg_catalog.pg_constraint con
  join pg_catalog.pg_class c on c.oid = con.conrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  join pg_catalog.pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey)
  where con.contype = 'f' and con.confrelid = 'public.clued_audit_receipts'::regclass;

  v_sql := 'with due as ('
    || ' select c.id from public.clued_audit_receipts c'
    || '  where clued_private.retention_receipt_expired_v1(c, $1)'
    || v_anti
    || '  limit 2000 for update skip locked),'
    || ' removed as ('
    || '  delete from public.clued_audit_receipts r using due where r.id = due.id returning 1)'
    || ' select count(*)::integer from removed';
  execute v_sql into v_count using p_at;
  return v_count;
end $$;

create function clued_private.receipt_delete_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='DELETE' and not exists(select 1 from auth.users where id=old.user_id) then return old; end if;
  if clued_private.retention_receipt_expired_v1(old, clock_timestamp()) then return old; end if;
  raise exception 'audit_receipt_permanent' using errcode='55000';
end $$;
create trigger receipt_delete_guard_v1 before delete on public.clued_audit_receipts
  for each row execute function clued_private.receipt_delete_guard_v1();

revoke all on function
  clued_private.retention_receipt_trace_operations_v1(),
  clued_private.retention_receipt_expired_v1(public.clued_audit_receipts, timestamptz),
  clued_private.retention_rule_audit_receipts_v1(timestamptz),
  clued_private.receipt_delete_guard_v1()
  from public, anon, authenticated, service_role;
