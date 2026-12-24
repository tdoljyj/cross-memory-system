set local lock_timeout='5s';
-- Retention sweep, one rule per run. The nightly job ran every rule in one transaction, so one slow rule ran into
-- the statement timeout and rolled the whole night back. The job now runs every minute of one hour and each run
-- takes the next rule in its own transaction: a run that is cancelled loses only itself. Retention periods,
-- predicates and the delete guard are unchanged; the receipt rule takes 500 rows a run instead of 2000.

-- The rule list is written once: every whimwren_private.retention_rule_<name>_v<n>(timestamptz) returns integer.
create function whimwren_private.retention_rules_v1()
returns text[] language sql stable set search_path='' as $$
  select coalesce(pg_catalog.array_agg(p.proname::text order by p.proname::text collate "C"), '{}'::text[])
    from pg_catalog.pg_proc p
   where p.pronamespace = 'whimwren_private'::regnamespace and p.prokind = 'f' and not p.proretset
     and p.proname ~ '^retention_rule_[a-z0-9_]+_v[0-9]+$'
     and p.pronargs = 1 and p.proargtypes[0] = 'timestamptz'::regtype and p.prorettype = 'integer'::regtype
$$;

-- One rule a call, chosen by the minute of p_at; there is no state to keep.
create function whimwren_private.retention_sweep_step_v1(p_at timestamptz default clock_timestamp())
returns jsonb language plpgsql set search_path='' set lock_timeout='3s' as $$
declare v_rules text[] := whimwren_private.retention_rules_v1(); v_rule text; v_count integer;
begin
  v_rule := v_rules[1 + (pg_catalog.floor(extract(epoch from p_at) / 60)::bigint
                          % pg_catalog.cardinality(v_rules))::integer];
  execute pg_catalog.format('select whimwren_private.%I($1)', v_rule) into v_count using p_at;
  return pg_catalog.jsonb_build_object(v_rule, v_count);
end $$;

-- Every rule in one call, for tests and manual use; only where it reads the rule list from changes.
create or replace function whimwren_private.retention_sweep_v1(p_at timestamptz default clock_timestamp())
returns jsonb language plpgsql set search_path='' set lock_timeout='3s' as $$
declare v_rule text; v_count integer; v_result jsonb := '{}'::jsonb;
begin
  foreach v_rule in array whimwren_private.retention_rules_v1()
  loop
    begin
      execute pg_catalog.format('select whimwren_private.%I($1)', v_rule) into v_count using p_at;
      v_result := v_result || pg_catalog.jsonb_build_object(v_rule, v_count);
    exception when lock_not_available then
      v_result := v_result || pg_catalog.jsonb_build_object(v_rule, 'lock_not_available');
    end;
  end loop;
  return v_result;
end $$;

-- The body of 20261205190000 under the current names; the only edit is the batch size.
create or replace function whimwren_private.retention_rule_audit_receipts_v1(p_at timestamptz)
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
  where con.contype = 'f' and con.confrelid = 'public.whimwren_audit_receipts'::regclass;

  v_sql := 'with due as ('
    || ' select c.id from public.whimwren_audit_receipts c'
    || '  where whimwren_private.retention_receipt_expired_v1(c, $1)'
    || v_anti
    || '  limit 500 for update skip locked),'
    || ' removed as ('
    || '  delete from public.whimwren_audit_receipts r using due where r.id = due.id returning 1)'
    || ' select count(*)::integer from removed';
  execute v_sql into v_count using p_at;
  return v_count;
end $$;

revoke all on function
  whimwren_private.retention_rules_v1(),
  whimwren_private.retention_sweep_step_v1(timestamptz)
  from public, anon, authenticated, service_role;

-- The same job name, so it stays one job: every minute of 20:00-20:59 UTC. The statement timeout stays in the
-- command text: a function-level setting is not armed for the call that carries it.
do $cron$
begin
  if to_regclass('cron.job') is not null then
    perform cron.schedule('clued-retention-sweep', '* 20 * * *',
      $command$set local statement_timeout='60s'; select whimwren_private.retention_sweep_step_v1()$command$);
  end if;
end $cron$;
