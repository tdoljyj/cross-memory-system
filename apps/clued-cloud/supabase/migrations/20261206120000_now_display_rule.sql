-- One Now per scope becomes a display rule instead of a write constraint
-- (ADR docs/clued-two-level-views/01-ADR, section 11).
-- Rule: for one user and one canonical_scope, among Tasks whose
-- execution_bucket is 'now' and whose currentness is CURRENT, the first one
-- ordered by updated_at desc, id asc is the current now. Writing a second
-- now Task is no longer rejected with NOW_CONFLICT; the read surface reports
-- it with a multiple_now notice.
-- clued-release: breaking only the two unique indexes clued_now_global_uidx and clued_now_project_uidx are dropped; no Worker addresses an index by name, and dropping them only stops rejecting a second now Task

drop index if exists public.clued_now_global_uidx;
drop index if exists public.clued_now_project_uidx;

create function clued_private.now_ranking_v1(p_user_id uuid,p_scope text)
returns uuid[] language sql stable set search_path='' as $$
  select coalesce(array_agg(m.id order by m.updated_at desc,m.id),'{}'::uuid[])
  from public.clued_memories m
  where m.user_id=p_user_id and m.canonical_scope=p_scope
    and m.record_type='task' and m.type_fields->>'execution_bucket'='now'
    and clued_private.record_currentness_fence(p_user_id,m.id,null::text[])='CURRENT'
$$;
revoke all on function clued_private.now_ranking_v1(uuid,text) from public,anon,authenticated,service_role;

-- p_steps holds triples: start anchor, stop anchor, replacement. Each step
-- replaces the text from the start anchor through the first stop anchor after
-- it. The start anchor must occur exactly once before, and not at all after.
create function pg_temp.now_rule_patch(p_function text,p_steps text[]) returns void
language plpgsql set search_path='' as $$
declare body text:=pg_catalog.pg_get_functiondef(p_function::regprocedure);
  i integer; s integer; e integer; v_start text; v_stop text;
begin
  if mod(cardinality(p_steps),3)<>0 then
    raise exception 'now_display_rule_steps_malformed: %',p_function;
  end if;
  for i in 0..cardinality(p_steps)/3-1 loop
    v_start:=p_steps[i*3+1]; v_stop:=p_steps[i*3+2];
    if (length(body)-length(replace(body,v_start,'')))/length(v_start)<>1 then
      raise exception 'now_display_rule_anchor_mismatch: % step % (%)',p_function,i+1,left(v_start,80);
    end if;
    s:=strpos(body,v_start);
    e:=strpos(substr(body,s),v_stop);
    if e=0 then
      raise exception 'now_display_rule_stop_missing: % step % (%)',p_function,i+1,left(v_stop,80);
    end if;
    body:=substr(body,1,s-1)||p_steps[i*3+3]||substr(body,s+e-1+length(v_stop));
    if strpos(body,v_start)>0 then
      raise exception 'now_display_rule_anchor_remains: % step % (%)',p_function,i+1,left(v_start,80);
    end if;
  end loop;
  execute body;
end $$;

select pg_temp.now_rule_patch('clued_private.record_mutation_core(uuid,uuid,jsonb,text)',array[
  $a$if v_record_type='task' and v_type_fields->>'execution_bucket'='now' then$a$,
  $a$insert into public.clued_memories($a$,
  $a$insert into public.clued_memories($a$,

  $a$if v_record_type='task' and v_lifecycle='active' and v_type_fields->>'execution_bucket'='now' then$a$,
  $a$if v_record_type='task' and v_operation='close' and v_lifecycle='completed'$a$,
  $a$if v_record_type='task' and v_operation='close' and v_lifecycle='completed'$a$,

  $a$ v_now_count bigint;$a$,
  $a$ v_now_count bigint;$a$,
  $a$$a$,

  $a$'record_version_conflict','NOW_CONFLICT',$a$,
  $a$'record_version_conflict','NOW_CONFLICT',$a$,
  $a$'record_version_conflict',$a$,

  $a$('RECORD_VERSION_CONFLICT','NOW_CONFLICT')$a$,
  $a$('RECORD_VERSION_CONFLICT','NOW_CONFLICT')$a$,
  $a$('RECORD_VERSION_CONFLICT')$a$
]);

select pg_temp.now_rule_patch('clued_private.authoritative_current_action_before_v2(uuid,text)',array[
  $a$select count(*)::integer into v_count from public.clued_memories m$a$,
  $a$elsif v_count=0 then v_status:='NONE';$a$,
  $a$v_now:=clued_private.now_ranking_v1(p_user_id,p_context_key);
      v_count:=cardinality(v_now);
      if v_count=0 then v_status:='NONE';$a$,

  $a$select m.* into v_record from public.clued_memories m$a$,
  $a$order by m.id limit 1;$a$,
  $a$select * into v_record from public.clued_memories where id=v_now[1];$a$,

  $a$case when v_status='AMBIGUOUS' then v_refs$a$,
  $a$case when v_status='AMBIGUOUS' then v_refs$a$,
  $a$case$a$,

  $a$v_refs jsonb:='[]'::jsonb;$a$,
  $a$v_refs jsonb:='[]'::jsonb;$a$,
  $a$v_now uuid[];$a$,

  $a$'resolver',v_resolver,'source_vector_digest',v_digest);$a$,
  $a$'resolver',v_resolver,'source_vector_digest',v_digest);$a$,
  $a$'resolver',v_resolver,'source_vector_digest',v_digest)
    ||case when v_count>1 then jsonb_build_object('notices',jsonb_build_array(jsonb_build_object(
      'code','multiple_now','message','This scope has more than one active now Task. The action shown is the most recently updated one (ties: lowest id). Move the others to next or later, or close them.',
      'count',v_count,'record_ids',to_jsonb(v_now)))) else '{}'::jsonb end;$a$
]);

select pg_temp.now_rule_patch('clued_private.frontier_task_source_v2(uuid,jsonb)',array[
  $a$or (select count(*) from public.clued_memories m where m.user_id=p_user_id$a$,
  $a$and clued_private.record_currentness_fence(p_user_id,m.id,null::text[])='CURRENT')<>1$a$,
  $a$or t.id is distinct from (clued_private.now_ranking_v1(p_user_id,t.canonical_scope))[1]$a$
]);

drop function pg_temp.now_rule_patch(text,text[]);

do $$
declare
  v_core text:=pg_catalog.pg_get_functiondef('clued_private.record_mutation_core(uuid,uuid,jsonb,text)'::regprocedure);
  v_read text:=pg_catalog.pg_get_functiondef('clued_private.authoritative_current_action_before_v2(uuid,text)'::regprocedure);
  v_frontier text:=pg_catalog.pg_get_functiondef('clued_private.frontier_task_source_v2(uuid,jsonb)'::regprocedure);
begin
  if strpos(v_core,'NOW_CONFLICT')>0 or strpos(v_core,'v_now_count')>0 then
    raise exception 'now_display_rule_incomplete: record_mutation_core';
  end if;
  if strpos(v_read,'AMBIGUOUS')>0 or strpos(v_read,'v_refs')>0 or strpos(v_read,'now_ranking_v1')=0 then
    raise exception 'now_display_rule_incomplete: authoritative_current_action_before_v2';
  end if;
  if strpos(v_frontier,'now_ranking_v1')=0 then
    raise exception 'now_display_rule_incomplete: frontier_task_source_v2';
  end if;
  if exists(select 1 from pg_catalog.pg_indexes where schemaname='public'
      and indexname in ('clued_now_global_uidx','clued_now_project_uidx')) then
    raise exception 'now_display_rule_incomplete: unique now index still present';
  end if;
end $$;
