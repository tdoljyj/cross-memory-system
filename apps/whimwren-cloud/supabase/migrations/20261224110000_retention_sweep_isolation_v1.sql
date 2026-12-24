set local lock_timeout='5s';
-- Each rule rolls back alone; the receipt rule runs last and deletes in small steps, so a statement timeout
-- loses only the step in flight. Retention periods, delete conditions and the delete guard are unchanged.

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

create or replace function whimwren_private.retention_rule_audit_receipts_v1(p_at timestamptz)
returns integer language plpgsql set search_path='' as $$
declare
  v_anti text := '';
  v_ids uuid[];
  v_from integer := 1;
  v_count integer;
  v_total integer := 0;
  v_limit_ms integer := (select setting::integer from pg_catalog.pg_settings where name = 'statement_timeout');
begin
  select coalesce(string_agg(pg_catalog.format(' and not exists (select 1 from %I.%I f where f.%I = c.id)',
      n.nspname, c.relname, a.attname), '' order by n.nspname, c.relname, a.attname), '')
  into v_anti
  from pg_catalog.pg_constraint con
  join pg_catalog.pg_class c on c.oid = con.conrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  join pg_catalog.pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey)
  where con.contype = 'f' and con.confrelid = 'public.whimwren_audit_receipts'::regclass;

  execute 'with due as ('
    || ' select c.id from public.whimwren_audit_receipts c'
    || '  where whimwren_private.retention_receipt_expired_v1(c, $1)' || v_anti
    || '  limit 5000 for update skip locked)'
    || ' select coalesce(array_agg(id), ''{}''::uuid[]) from due'
    into v_ids using p_at;

  while v_from <= cardinality(v_ids) loop
    begin
      delete from public.whimwren_audit_receipts where id = any(v_ids[v_from : v_from + 99]);
      get diagnostics v_count = row_count;
    exception when query_canceled or lock_not_available then
      if v_total = 0 then raise; end if;
      exit;
    end;
    v_total := v_total + v_count;
    v_from := v_from + 100;
    -- A timeout caught earlier in this statement is not armed again: stop after one step then.
    exit when v_limit_ms > 0 and extract(epoch from clock_timestamp() - statement_timestamp()) * 1000 >= v_limit_ms;
  end loop;
  return v_total;
end $$;

create or replace function whimwren_private.retention_sweep_v1(p_at timestamptz default clock_timestamp())
returns jsonb language plpgsql set search_path='' set lock_timeout='3s' as $$
declare v_rule text; v_count integer; v_result jsonb := '{}'::jsonb;
  v_removed bigint := 0; v_state text; v_message text;
begin
  for v_rule in
    select p.proname::text from pg_catalog.pg_proc p
     where p.pronamespace = 'whimwren_private'::regnamespace and p.prokind = 'f' and not p.proretset
       and p.proname ~ '^retention_rule_[a-z0-9_]+_v[0-9]+$'
       and p.pronargs = 1 and p.proargtypes[0] = 'timestamptz'::regtype and p.prorettype = 'integer'::regtype
     order by p.proname ~ '^retention_rule_audit_receipts_v[0-9]+$', p.proname collate "C"
  loop
    begin
      execute pg_catalog.format('select whimwren_private.%I($1)', v_rule) into v_count using p_at;
      v_result := v_result || pg_catalog.jsonb_build_object(v_rule, v_count);
      v_removed := v_removed + coalesce(v_count, 0);
    exception
      when lock_not_available then
        v_result := v_result || pg_catalog.jsonb_build_object(v_rule, 'lock_not_available');
      when query_canceled or others then
        v_result := v_result || pg_catalog.jsonb_build_object(v_rule, sqlstate);
        if v_state is null then v_state := sqlstate; v_message := v_rule || ': ' || sqlerrm; end if;
        raise warning 'retention rule % failed: % %', v_rule, sqlstate, sqlerrm;
    end;
  end loop;
  -- Nothing to keep: fail the run, so the job history shows it.
  if v_removed = 0 and v_state is not null then raise exception using errcode = v_state, message = v_message; end if;
  return v_result;
end $$;

-- Stock: the same rule once, now. It must not hold up the release.
do $stock$
begin
  perform whimwren_private.retention_rule_audit_receipts_v1(clock_timestamp());
exception when query_canceled or others then
  raise warning 'retention receipt stock not cleared: % %', sqlstate, sqlerrm;
end $stock$;
