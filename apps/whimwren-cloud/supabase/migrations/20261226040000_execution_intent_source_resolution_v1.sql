-- af85e3f7: a Task's execution intent is resolved through its source by id, so retitling, rewording, moving or
-- superseding the source no longer makes the Task, and with it the whole project, STALE. Writes that would really
-- change the intent are refused when they are made, and a STALE reconcile names the records that cause it.
-- currentness_vector, its schema and all record data are unchanged.
set local lock_timeout='5s';

-- The record a pointer's source_id stands for today: the row itself, or the end of its supersede chain. The
-- lifecycle of that row is left for the caller to judge.
create function whimwren_private.execution_intent_source_v1(p_user_id uuid,p_source_id text)
returns public.whimwren_memories language plpgsql stable security definer set search_path='' as $$
declare result public.whimwren_memories%rowtype;
begin
  with recursive chain(id) as (
    select m.id from public.whimwren_memories m where m.user_id=p_user_id
      and m.id=case when p_source_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then p_source_id::uuid end
    union
    select s.id from chain c
      join public.whimwren_memories o on o.user_id=p_user_id and o.id=c.id and o.lifecycle_status='superseded'
      join public.whimwren_memories s on s.user_id=p_user_id and s.record_type='decision'
        and exists(select 1 from jsonb_array_elements_text(case when jsonb_typeof(s.relations->'supersedes')='array'
          then s.relations->'supersedes' else '[]'::jsonb end) e(id) where lower(e.id)=c.id::text)
  )
  -- "= any(array)" keeps this a primary key lookup; a join against the chain walks every record.
  select m.* into result from public.whimwren_memories m
    where m.user_id=p_user_id and m.id=any(array(select c.id from chain c))
      and m.lifecycle_status is distinct from 'superseded' order by m.id limit 1;
  return result;
end $$;
revoke all on function whimwren_private.execution_intent_source_v1(uuid,text)
  from public,anon,authenticated,service_role;

-- Whether changing p_record to p_type_fields would break a Task that resolves to it. p_protect_ended: a changed
-- criteria also counts for ended Tasks (restoring one would pick the change up). p_retires: the source stops
-- serving as one, which any active dependent forbids.
create function whimwren_private.execution_intent_source_in_use_v1(
  p_record public.whimwren_memories,p_type_fields jsonb,p_protect_ended boolean,p_retires boolean
) returns boolean language plpgsql volatile security definer set search_path='' as $$
begin
  if jsonb_typeof(p_record.type_fields->'execution_intents') is distinct from 'array' then return false; end if;
  -- Reentrant. Every statement below sees the Tasks committed before the lock was granted.
  perform whimwren_private.currentness_user_lock(p_record.user_id);
  return exists(
    select 1 from jsonb_array_elements(p_record.type_fields->'execution_intents') i
    join public.whimwren_memories t on t.user_id=p_record.user_id and t.record_type='task'
      and t.record_schema_version is not null and t.type_fields->'execution_intent'->>'id'=i->>'id'
    where nullif(btrim(i->>'completion_criteria'),'') is not null
      and (whimwren_private.execution_intent_source_v1(p_record.user_id,
        t.type_fields->'execution_intent'->>'source_id')).id=p_record.id
      and ((p_retires and t.lifecycle_status='active')
        or ((p_protect_ended or t.lifecycle_status='active') and
          (select array_agg(distinct e->>'completion_criteria' order by e->>'completion_criteria')
             from jsonb_array_elements(p_record.type_fields->'execution_intents') e where e->>'id'=i->>'id')
          is distinct from
          (select array_agg(distinct e->>'completion_criteria' order by e->>'completion_criteria')
             from jsonb_array_elements(case when jsonb_typeof(p_type_fields->'execution_intents')='array'
               then p_type_fields->'execution_intents' else '[]'::jsonb end) e where e->>'id'=i->>'id'))));
end $$;
revoke all on function whimwren_private.execution_intent_source_in_use_v1(public.whimwren_memories,jsonb,boolean,boolean)
  from public,anon,authenticated,service_role;

-- A write refused as execution_intent_source_in_use names the Tasks the caller can read. The names are worked out
-- on every call and are not stored in the receipt.
create function whimwren_private.execution_intent_rejection_v1(
  p_user_id uuid,p_binding_id uuid,p_input jsonb,p_result jsonb
) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_ids uuid[]; v_active_only boolean; v_names jsonb; v_hidden boolean;
  v_scopes text[];
begin
  if p_result->>'error_code' is distinct from 'execution_intent_source_in_use' then return p_result; end if;
  if p_input ? 'source_decisions' then
    select array_agg((x->>'id')::uuid) into v_ids from jsonb_array_elements(p_input->'source_decisions') x;
    v_active_only:=true;
  else
    v_ids:=array[(p_input->>'id')::uuid];
    v_active_only:=p_input->>'operation'='close' and not coalesce((p_input->'mutation') ? 'type_fields',false);
  end if;
  -- Null means everything is readable: the owner's own session, or a Binding without any restriction.
  if p_binding_id is not null then
    v_scopes:=whimwren_private.binding_read_scopes_v2(p_user_id,p_binding_id);
  end if;
  with dependents as (
    select distinct t.id,t.title,t.canonical_scope,t.lifecycle_status
      from public.whimwren_memories s
      cross join lateral jsonb_array_elements(case when jsonb_typeof(s.type_fields->'execution_intents')='array'
        then s.type_fields->'execution_intents' else '[]'::jsonb end) i
      join public.whimwren_memories t on t.user_id=p_user_id and t.record_type='task'
        and t.record_schema_version is not null and t.type_fields->'execution_intent'->>'id'=i->>'id'
     where s.user_id=p_user_id and s.id=any(v_ids)
       and (not v_active_only or t.lifecycle_status='active')
       and (whimwren_private.execution_intent_source_v1(p_user_id,
         t.type_fields->'execution_intent'->>'source_id')).id=s.id
  ), judged as (
    select d.*,coalesce(v_scopes is null or d.canonical_scope=any(v_scopes),false) readable
      from dependents d
  )
  select coalesce(jsonb_agg(jsonb_build_object('record_type','task','record_id',id,'title',title,
      'scope',canonical_scope,'lifecycle_status',lifecycle_status) order by id) filter (where readable),'[]'::jsonb),
    coalesce(bool_or(not readable),false)
    into v_names,v_hidden from judged;
  return p_result||jsonb_build_object('execution_intent_dependents',v_names)
    ||case when v_hidden then jsonb_build_object('other_dependents_not_readable',true) else '{}'::jsonb end;
end $$;
revoke all on function whimwren_private.execution_intent_rejection_v1(uuid,uuid,jsonb,jsonb)
  from public,anon,authenticated,service_role;

-- Why a context is not eligible. Only records of that context are named; it follows the conditions of
-- currentness_vector and takes the flags and projection heads from the vector itself. A dependency outside the
-- Binding's read scopes is also reported as unavailable.
create function whimwren_private.currentness_reasons_v1(
  p_user_id uuid,p_context_key text,p_binding_id uuid,p_vector jsonb
) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_reasons jsonb; v_count bigint; b public.whimwren_agent_bindings%rowtype; v_itemized boolean;
  v_scopes text[];
begin
  select * into b from public.whimwren_agent_bindings where user_id=p_user_id and id=p_binding_id;
  v_itemized:=exists(select 1 from whimwren_private.authorizations_v12 where binding_id=p_binding_id);
  v_scopes:=whimwren_private.binding_read_scopes_v2(p_user_id,p_binding_id);
  with tasks as (
    select t.* from public.whimwren_memories t where t.user_id=p_user_id and t.canonical_scope=p_context_key
      and t.record_type='task' and t.lifecycle_status='active'
  ), found(code,record_type,record_id) as (
    select e.code,'task',t.id::text from tasks t cross join lateral (select
        whimwren_private.execution_intent_error_v2(p_user_id,p_binding_id,t.id,t.type_fields) code) e
      where t.type_fields ? 'execution_intent' and e.code is not null
    union
    select 'dependency_unavailable','task',t.id::text from tasks t
      where p_context_key like 'project:%' and t.relations ? 'depends_on'
        and jsonb_typeof(t.relations->'depends_on')<>'array'
    union
    select 'dependency_unavailable','task',t.id::text from tasks t
      cross join lateral jsonb_array_elements_text(case when jsonb_typeof(t.relations->'depends_on')='array'
        then t.relations->'depends_on' else '[]'::jsonb end) d(target_id)
      left join public.whimwren_memories x on x.user_id=p_user_id and x.record_type='task'
        and x.id=case when d.target_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then d.target_id::uuid end
      where p_context_key like 'project:%' and (x.id is null or (x.canonical_scope<>p_context_key and (
        not coalesce('*'=any(b.context_keys) or x.canonical_scope=any(b.context_keys),false)
        or not coalesce(v_scopes is null or x.canonical_scope=any(v_scopes),false)
        or (v_itemized and not 'read'=any(whimwren_private.authorization_effective_actions_v13(
          p_binding_id,'scope',x.canonical_scope,'canonical')))
        or not exists(select 1 from whimwren_private.visible_scope_currentness_heads h
          where h.user_id=p_user_id and h.canonical_scope=x.canonical_scope))))
    union
    select 'projection_required','projection',p->>'key'
      from jsonb_array_elements(coalesce(p_vector->'projection','[]'::jsonb)) p
      where (p->>'invalidation_revision')::bigint>(p->>'resolved_through_revision')::bigint
    union
    select f.code,null,null from unnest(array['authority_unknown','legacy_unbound','legacy_alias_unknown']) f(code)
      where coalesce((p_vector->>f.code)::boolean,false)
  ), numbered as (
    select f.*,row_number() over (order by f.code,f.record_id) n,count(*) over () total from found f
  )
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('code',code,'record_type',record_type,
      'record_id',record_id)) order by n) filter (where n<=100),'[]'::jsonb),coalesce(max(total),0)
    into v_reasons,v_count from numbered;
  return jsonb_build_object('stale_reasons',v_reasons,'stale_reason_count',v_count);
exception when others then
  -- Explaining must never change the outcome of the reconcile.
  return jsonb_build_object('stale_reasons',jsonb_build_array(jsonb_build_object('code','reasons_unavailable')),
    'stale_reason_count',1);
end $$;
revoke all on function whimwren_private.currentness_reasons_v1(uuid,text,uuid,jsonb)
  from public,anon,authenticated,service_role;

-- The two functions below are replaced whole, so their current bodies must be exactly the expected ones
-- (some production bodies carry CRLF line breaks).
do $migration$
begin
  if (select md5(replace(prosrc,E'\r\n',E'\n')) from pg_proc
      where oid='whimwren_private.execution_intent_error_v2(uuid,uuid,uuid,jsonb)'::regprocedure)
    is distinct from '35a6ae5d36cf3b9f2d289c07b7423d4a' then
    raise exception 'execution_intent_error_definition_mismatch';
  end if;
  if (select md5(replace(prosrc,E'\r\n',E'\n')) from pg_proc
      where oid='whimwren_private.record_currentness_fence(uuid,uuid,text[])'::regprocedure)
    is distinct from 'e258876d00e042cdb6ef3d30f6fe58ca' then
    raise exception 'execution_intent_fence_definition_mismatch';
  end if;
end $migration$;

create or replace function whimwren_private.execution_intent_error_v2(
  p_user_id uuid,p_binding_id uuid,p_record_id uuid,p_fields jsonb
) returns text language plpgsql stable security definer set search_path='' as $$
declare intent jsonb:=p_fields->'execution_intent'; source public.whimwren_memories%rowtype;
  b public.whimwren_agent_bindings%rowtype; old_pointer jsonb;
begin
  select type_fields->'execution_intent' into old_pointer
    from public.whimwren_memories where user_id=p_user_id and id=p_record_id;
  if old_pointer->>'id' is not null and old_pointer->>'id' is distinct from intent->>'id'
    then return 'execution_intent_identity_immutable'; end if;
  if intent is null then return null; end if;
  if jsonb_typeof(intent) is distinct from 'object'
    or coalesce(intent->>'id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or coalesce(intent->>'source_version','') !~ '^[1-9][0-9]*$'
    then return 'execution_intent_contract_required'; end if;
  if old_pointer is distinct from intent then
    -- A new or changed pointer names the version and scope the writer has just read.
    select * into source from public.whimwren_memories where user_id=p_user_id
      and id::text=intent->>'source_id' and version::text=intent->>'source_version'
      and canonical_scope=intent->>'source_scope' and lifecycle_status='active';
  else
    -- A stored pointer follows its source; version and scope only record what was registered.
    source:=whimwren_private.execution_intent_source_v1(p_user_id,intent->>'source_id');
  end if;
  if source.id is null or source.lifecycle_status is distinct from 'active'
    then return 'execution_intent_source_unavailable'; end if;
  if p_binding_id is not null then
    select * into b from public.whimwren_agent_bindings where user_id=p_user_id and id=p_binding_id;
    if not found or not ('*'=any(b.context_keys) or source.canonical_scope=any(b.context_keys))
      or (exists(select 1 from whimwren_private.authorizations_v12 where binding_id=b.id)
        and not 'read'=any(whimwren_private.authorization_effective_actions_v13(
          b.id,'scope',source.canonical_scope,'canonical')))
      then return 'execution_intent_source_unavailable'; end if;
  end if;
  if source.record_type='task' then return 'execution_intent_reuse_existing_task'; end if;
  if whimwren_private.record_currentness_fence(p_user_id,source.id,array[source.canonical_scope])<>'CURRENT'
    then return 'execution_intent_source_unavailable'; end if;
  if source.authority<>'user_explicit'
    or jsonb_typeof(source.type_fields->'execution_intents') is distinct from 'array'
    or not exists(select 1 from jsonb_array_elements(source.type_fields->'execution_intents') i
      where i->>'id'=intent->>'id' and nullif(btrim(i->>'completion_criteria'),'') is not null
        -- A successor carries the intent with the criteria of the registered source, verbatim.
        and (source.id::text=intent->>'source_id' or exists(
          select 1 from public.whimwren_memories o cross join lateral jsonb_array_elements(
              case when jsonb_typeof(o.type_fields->'execution_intents')='array'
                then o.type_fields->'execution_intents' else '[]'::jsonb end) r
            where o.user_id=p_user_id and o.id=case
                when intent->>'source_id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then (intent->>'source_id')::uuid end
              and r->>'id'=i->>'id'
              and r->>'completion_criteria'=i->>'completion_criteria')))
    then return 'execution_intent_not_registered'; end if;
  if exists(select 1 from public.whimwren_memories where user_id=p_user_id and id<>p_record_id
    and record_type='task' and record_schema_version is not null
    and type_fields->'execution_intent'->>'id'=intent->>'id')
    then return 'execution_intent_identity_conflict'; end if;
  return null;
end $$;

create or replace function whimwren_private.record_currentness_fence(
  p_user_id uuid,p_record_id uuid,p_authorized_scopes text[])
returns text language plpgsql stable security definer set search_path='' as $$
declare status text; t public.whimwren_memories%rowtype;
begin
  status:=whimwren_private.record_currentness_fence_before_intent_v2(p_user_id,p_record_id,p_authorized_scopes);
  if status<>'CURRENT' then return status; end if;
  select * into t from public.whimwren_memories where user_id=p_user_id and id=p_record_id and record_type='task';
  if found and t.type_fields ? 'execution_intent' then
    -- The scope that must be readable is the one the source is in now.
    if p_authorized_scopes is not null and not coalesce((whimwren_private.execution_intent_source_v1(
        p_user_id,t.type_fields->'execution_intent'->>'source_id')).canonical_scope=any(p_authorized_scopes),false)
      then return 'UNKNOWN'; end if;
    if whimwren_private.execution_intent_error_v2(p_user_id,null,t.id,t.type_fields) is not null
      then return 'UNKNOWN'; end if;
  end if;
  return status;
end $$;

-- The remaining functions are patched at exact anchors in their current bodies, so a drifted body stops the
-- migration.
do $migration$
declare body text; patch record;
begin
  for patch in select * from (values
    -- record writes: update, reclassify_scope, close and restore of a source
    ('whimwren_private.record_mutation_core(uuid,uuid,jsonb,text)',
     $a$      update public.whimwren_memories set
        title=case when v_mutation ? 'title'$a$,
     $r$      if whimwren_private.execution_intent_source_in_use_v1(v_record,v_type_fields,true,v_operation='close') then
        raise exception 'execution_intent_source_in_use' using errcode='22023';
      end if;
      update public.whimwren_memories set
        title=case when v_mutation ? 'title'$r$),
    -- supersede: the writer lock comes before the receipt and the source row locks
    ('whimwren_private.decision_supersede_core(uuid,uuid,jsonb,text)',
     $a$  v_receipt:=whimwren_private.m1_begin_receipt($a$,
     $r$  perform whimwren_private.currentness_user_lock(p_user_id);
  v_receipt:=whimwren_private.m1_begin_receipt($r$),
    ('whimwren_private.decision_supersede_core(uuid,uuid,jsonb,text)',
     $a$    update public.whimwren_memories set lifecycle_status='superseded'$a$,
     $r$    if exists(select 1 from public.whimwren_memories m where m.user_id=p_user_id and m.id=any(v_ids)
        and whimwren_private.execution_intent_source_in_use_v1(m,v_type_fields,false,v_authority<>'user_explicit')) then
      raise exception 'execution_intent_source_in_use' using errcode='22023';
    end if;
    update public.whimwren_memories set lifecycle_status='superseded'$r$),
    ('public.whimwren_decision_supersede(text,jsonb)',
     $a$ perform 1 from public.whimwren_memories where id=any(ids)$a$,
     $r$ perform whimwren_private.currentness_user_lock(b.user_id);
 perform 1 from public.whimwren_memories where id=any(ids)$r$),
    ('public.whimwren_decision_supersede(text,jsonb)',
     $a$ return whimwren_private.decision_supersede_core(b.user_id,b.id,p_input,
  whimwren_private.m1_sha256(jsonb_build_object('operation','decision_supersede','payload',p_input)));$a$,
     $r$ return whimwren_private.execution_intent_rejection_v1(b.user_id,b.id,p_input,
  whimwren_private.decision_supersede_core(b.user_id,b.id,p_input,
  whimwren_private.m1_sha256(jsonb_build_object('operation','decision_supersede','payload',p_input))));$r$),
    ('public.whimwren_user_decision_supersede(jsonb,text)',
     $a$  return v_result;$a$,
     $r$  return whimwren_private.execution_intent_rejection_v1(v_owner,null,p_input,v_result);$r$),
    ('whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
     $a$  return v_result;$a$,
     $r$  return whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result);$r$),
    ('whimwren_private.whimwren_mcp_session_reconcile_explicit_context(text,jsonb)',
     $a$'currentness_vector_digest',v_digest,'evaluation_digest',v_evaluation_digest);$a$,
     $r$'currentness_vector_digest',v_digest,'evaluation_digest',v_evaluation_digest)
    ||case when v_eligible then '{}'::jsonb else whimwren_private.currentness_reasons_v1(
      v_binding.user_id,v_context_key,v_binding.id,v_vector) end;$r$)
  ) p(target,anchor,replacement) loop
    body:=replace(pg_get_functiondef(patch.target::regprocedure),E'\r\n',E'\n');
    -- The anchors of this file may carry CRLF line breaks too.
    patch.anchor:=replace(patch.anchor,E'\r\n',E'\n');
    if length(body)-length(replace(body,patch.anchor,''))<>length(patch.anchor) then
      raise exception 'execution_intent_source_anchor_mismatch: %',patch.target;
    end if;
    execute replace(body,patch.anchor,replace(patch.replacement,E'\r\n',E'\n'));
  end loop;
end $migration$;
