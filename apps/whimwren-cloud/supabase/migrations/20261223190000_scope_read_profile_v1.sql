-- 7d3fccaf: scope redesign step 1 (reads), ScopeModel.v0.1.md section 8.
-- The profile scope becomes readable where the design says so, and only by an explicit authorization entry:
-- context_keys='*' or a null read-scope list never grants it. No authorization entry is changed here.
-- Current bodies are patched at exact anchors, so a drifted body stops the migration.
-- Give up rather than queue behind a long statement and block every reader.
set local lock_timeout='5s';
alter table public.whimwren_memories add column content_changed_at timestamptz;
-- The backfill must not create history, receipts or version changes, so row triggers are off for it.
do $do$
declare t record; names text[]:='{}';
begin
  for t in select tgname from pg_trigger where tgrelid='public.whimwren_memories'::regclass
      and not tgisinternal and tgenabled='O' loop
    execute format('alter table public.whimwren_memories disable trigger %I',t.tgname);
    names:=names||t.tgname::text;
  end loop;
  update public.whimwren_memories set content_changed_at=updated_at;
  for t in select unnest(names) as tgname loop
    execute format('alter table public.whimwren_memories enable trigger %I',t.tgname);
  end loop;
end $do$;
alter table public.whimwren_memories alter column content_changed_at set default now();
-- The old-name view carries every column of its table; a new column goes at the end, grants stay as they are.
create or replace view public.clued_memories with (security_invoker=true) as select * from public.whimwren_memories;

create function whimwren_private.record_content_changed_at_v1() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='INSERT' then
    new.content_changed_at:=coalesce(new.updated_at,now());
  elsif (new.record_type,new.title,new.content,new.type_fields,new.relations,new.source_refs,new.lifecycle_status,
      new.status,new.archived_at,new.authority,new.merged_into_record_id,new.supersedes_id,new.closure_summary,new.closed_reason)
    is distinct from (old.record_type,old.title,old.content,old.type_fields,old.relations,old.source_refs,old.lifecycle_status,
      old.status,old.archived_at,old.authority,old.merged_into_record_id,old.supersedes_id,old.closure_summary,old.closed_reason) then
    new.content_changed_at:=case when new.updated_at is distinct from old.updated_at then new.updated_at else now() end;
  else
    -- Moving a record to another scope is not a content change.
    new.content_changed_at:=old.content_changed_at;
  end if;
  return new;
end $$;
-- Named to run after the other BEFORE triggers, which may still change the row.
create trigger zz_record_content_changed_at_v1 before insert or update on public.whimwren_memories
  for each row execute function whimwren_private.record_content_changed_at_v1();

create function whimwren_private.profile_read_allowed_v1(p_binding uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from whimwren_private.authorizations_v12 a where a.binding_id=p_binding)
    and coalesce('read'=any(whimwren_private.authorization_effective_no_lock_v2(p_binding,'scope','profile','canonical')),false)
$$;

-- Standing profile facts joined the decision-only lookup, which the decision-only partial index cannot serve.
create index whimwren_memories_active_standing_scope_idx
  on public.whimwren_memories(user_id,canonical_scope,updated_at desc)
  where record_schema_version is not null and record_type in ('decision','profile_fact') and lifecycle_status='active';

-- The record ids found in a text that are in the profile scope now; looked up by primary key.
create function whimwren_private.profile_record_ids_v1(p_user_id uuid,p_text text) returns uuid[]
language sql stable security definer set search_path='' as $$
  select coalesce(array_agg(m.id),'{}') from public.whimwren_memories m
   where m.user_id=p_user_id and coalesce(m.canonical_scope,m.scope)='profile'
     and m.id=any(array(select distinct x[1]::uuid from regexp_matches(coalesce(p_text,''),
       '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})','g') x))
$$;

-- True when the record named by the id, or any record named in the target refs, is in the profile scope now.
create function whimwren_private.references_profile_record_v1(p_user_id uuid,p_record_id text,p_target_refs jsonb)
returns boolean language sql stable security definer set search_path='' as $$
  select case when p_record_id is null and coalesce(p_target_refs,'[]'::jsonb)='[]'::jsonb then false
    else cardinality(whimwren_private.profile_record_ids_v1(p_user_id,concat_ws(' ',p_record_id,
      (select string_agg(t->>'id',' ') from jsonb_array_elements(case when jsonb_typeof(p_target_refs)='array'
        then p_target_refs else '[]'::jsonb end) t where t->>'kind'='record'))))>0 end
$$;

-- Replaces every object, list item or keyed value that names one of the ids.
create function whimwren_private.withhold_named_records_v1(p_value jsonb,p_ids uuid[]) returns jsonb
language plpgsql immutable set search_path='' as $$
declare v_mark constant jsonb:='{"withheld":"profile_not_authorized"}'; v_names text:=array_to_string(p_ids,'|');
begin
  if v_names='' or p_value::text !~* v_names then return p_value; end if;
  if jsonb_typeof(p_value)='array' then
    return (select jsonb_agg(whimwren_private.withhold_named_records_v1(x,p_ids) order by n)
      from jsonb_array_elements(p_value) with ordinality a(x,n));
  elsif jsonb_typeof(p_value)='object' then
    if exists(select 1 from jsonb_each(p_value) e where jsonb_typeof(e.value)='string' and e.value::text ~* v_names) then
      return v_mark; end if;
    return (select jsonb_object_agg(e.key,case when e.key ~* v_names then v_mark
      else whimwren_private.withhold_named_records_v1(e.value,p_ids) end) from jsonb_each(p_value) e);
  end if;
  return v_mark;
end $$;

create function whimwren_private.withhold_profile_log_rows_v1(p_user_id uuid,p_result jsonb) returns jsonb
language sql stable security definer set search_path='' as $$
  select p_result||jsonb_build_object('records',coalesce(jsonb_agg(
    case when whimwren_private.references_profile_record_v1(p_user_id,r->>'record_id',r->'target_refs')
      then r||jsonb_build_object('payload',jsonb_build_object('withheld','profile_not_authorized'),
        'change_summary',null,'result',null)
      else r end order by ord),'[]'::jsonb))
  from jsonb_array_elements(p_result->'records') with ordinality x(r,ord)
$$;

revoke all on function whimwren_private.record_content_changed_at_v1(),whimwren_private.profile_read_allowed_v1(uuid),
  whimwren_private.profile_record_ids_v1(uuid,text),whimwren_private.references_profile_record_v1(uuid,text,jsonb),
  whimwren_private.withhold_named_records_v1(jsonb,uuid[]),
  whimwren_private.withhold_profile_log_rows_v1(uuid,jsonb) from public,anon,authenticated,service_role;

create function pg_temp.scope_read_patch(sig text,anchor text,replacement text,expected integer default 1) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor)*expected then
    raise exception 'scope_read_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- A connection without an authorization never reads profile.

select pg_temp.scope_read_patch('whimwren_private.authorization_assert_entry_v12(uuid,text,text,text,text)',
  $a$'owned-project-contexts:future') then
   raise exception 'resource_action_not_authorized' using errcode='42501'; end if;$a$,
  $r$'owned-project-contexts:future') then
   raise exception 'resource_action_not_authorized' using errcode='42501'; end if;
 if p_kind='scope' and p_id='profile' and p_action='read'
   and not exists(select 1 from whimwren_private.authorizations_v12 where binding_id=p_binding) then
   raise exception 'resource_action_not_authorized' using errcode='42501'; end if;$r$);

-- Lists.

select pg_temp.scope_read_patch('public.whimwren_record_list(text,jsonb)',
  $a$then 'project:'||(p_input->>'project_id') else 'global' end);$a$,
  $r$then 'project:'||(p_input->>'project_id')
      when p_input->>'level'='profile' then 'profile' else 'global' end);$r$);

select pg_temp.scope_read_patch('public.whimwren_record_list(text,jsonb)',
  $a$authorized_scopes:=b.context_keys;$a$,
  $r$authorized_scopes:=array_remove(b.context_keys,'profile');$r$);

select pg_temp.scope_read_patch('public.whimwren_record_list(text,jsonb)',
  $a$authorized_scopes text[];
begin$a$,
  $r$authorized_scopes text[]; v_result jsonb;
begin$r$);

select pg_temp.scope_read_patch('public.whimwren_record_list(text,jsonb)',
  $a$  return whimwren_private.task_goal_delivery_enrich_agent_list_v1(b.user_id,b.id,
    whimwren_private.record_list_core(b.user_id,p_input,authorized_scopes));$a$,
  $r$  v_result:=whimwren_private.record_list_core(b.user_id,p_input,authorized_scopes);
  if v_result->>'record_type'='log' and not whimwren_private.profile_read_allowed_v1(b.id) then
    v_result:=whimwren_private.withhold_profile_log_rows_v1(b.user_id,v_result);
  end if;
  return whimwren_private.task_goal_delivery_enrich_agent_list_v1(b.user_id,b.id,v_result);$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core(uuid,jsonb,text[])',
  $a$if coalesce(p_input->>'level','global')='global' then
    v_scopes:=array['global']::text[];$a$,
  $r$if coalesce(p_input->>'level','global') in ('global','profile') then
    v_scopes:=array[coalesce(p_input->>'level','global')]::text[];$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core(uuid,jsonb,text[])',
  $a$case when m.project_id is null then 'global'$a$,
  $r$case when m.project_id is null then m.scope$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$if v_level not in ('global','project') then$a$,
  $r$if v_level not in ('global','profile','project') then$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$if v_type not in ('note','state','task','decision','archive','log') then$a$,
  $r$if v_type not in ('note','state','task','decision','profile_fact','archive','log') then$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$(v_level='global' and coalesce(e.event_scope,e.context_key)='global')$a$,
  $r$(v_level in ('global','profile') and coalesce(e.event_scope,e.context_key)=v_level)$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$(v_level='global' and r.effective_project_id is null)$a$,
  $r$(v_level in ('global','profile') and r.effective_project_id is null and exists (
             select 1 from public.whimwren_memories scope_source
              where scope_source.id=r.id and scope_source.user_id=p_user_id
                and (coalesce(scope_source.canonical_scope,scope_source.scope)='profile')=(v_level='profile')))$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$else r.record_type=v_type and (v_include_history or r.status<>'archived') end)$a$,
  $r$else r.record_type=v_type and (v_include_history or r.status<>'archived') end)
         and (v_type<>'profile_fact' or v_include_history or v_statuses is not null or exists (
           select 1 from public.whimwren_memories fact_source
            where fact_source.id=r.id and fact_source.user_id=p_user_id
              and coalesce(fact_source.lifecycle_status,'active')='active'))$r$);

select pg_temp.scope_read_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$v_type in ('state','task','decision')$a$,
  $r$v_type in ('state','task','decision','profile_fact')$r$);

-- Start of a session.

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$v_result jsonb; v_can_read_global boolean:=false;$a$,
  $r$v_result jsonb; v_can_read_global boolean:=false; v_can_read_profile boolean:=false;$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$v_binding.id,'scope','global','canonical')));
  insert into public.whimwren_context_streams(user_id,context_key) values$a$,
  $r$v_binding.id,'scope','global','canonical')));
  v_can_read_profile:=whimwren_private.profile_read_allowed_v1(v_binding.id);
  insert into public.whimwren_context_streams(user_id,context_key) values$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$'type',e.event_type,'payload',e.payload,$a$,
  $r$'type',e.event_type,'payload',case when not v_can_read_profile
        and whimwren_private.references_profile_record_v1(e.user_id,e.record_id::text,e.target_refs)
        then jsonb_build_object('withheld','profile_not_authorized') else e.payload end,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$and ('*'=any(v_binding.context_keys) or m.canonical_scope=any(v_binding.context_keys))
          and (m.canonical_scope=v_context_key$a$,
  $r$and case when m.canonical_scope='profile' then v_can_read_profile
            else '*'=any(v_binding.context_keys) or m.canonical_scope=any(v_binding.context_keys) end
          and (m.canonical_scope=v_context_key$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$and m.record_type='decision' and m.lifecycle_status='active'$a$,
  $r$and (m.record_type='decision' or (m.canonical_scope='profile' and m.record_type='profile_fact'
      and coalesce(m.type_fields->>'constraint','false')='true')) and m.lifecycle_status='active'$r$,2);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$(m.canonical_scope='global' and v_can_read_global));$a$,
  $r$(m.canonical_scope='global' and v_can_read_global)
      or (m.canonical_scope='profile' and v_can_read_profile));$r$,2);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$and m.updated_at>coalesce(v_checkpoint.created_at,'epoch'::timestamptz)$a$,
  $r$and m.content_changed_at>coalesce(v_checkpoint.created_at,'epoch'::timestamptz)$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$'active_constraints',v_constraints,'authority_conflicts',v_conflicts,$a$,
  $r$'active_constraints',v_constraints,'authority_conflicts',v_conflicts,
    'unread_scopes',case when v_can_read_profile then '[]'::jsonb else '["profile"]'::jsonb end,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$'snapshot',coalesce(v_checkpoint.snapshot,'{}'::jsonb),$a$,
  $r$'snapshot',case when v_can_read_profile then coalesce(v_checkpoint.snapshot,'{}'::jsonb) else whimwren_private.withhold_named_records_v1(coalesce(v_checkpoint.snapshot,'{}'::jsonb),
        whimwren_private.profile_record_ids_v1(v_binding.user_id,(coalesce(v_checkpoint.snapshot,'{}'::jsonb))::text)) end,$r$);

-- Renewal of a session.

select pg_temp.scope_read_patch('whimwren_private.renew_checkpoint_session(public.whimwren_agent_bindings,public.whimwren_continuity_sessions,bigint,uuid)',
  $a$v_can_read_global boolean; v_legacy_boundary$a$,
  $r$v_can_read_global boolean; v_can_read_profile boolean; v_legacy_boundary$r$);

select pg_temp.scope_read_patch('whimwren_private.renew_checkpoint_session(public.whimwren_agent_bindings,public.whimwren_continuity_sessions,bigint,uuid)',
  $a$p_binding.id,'scope','global','canonical')));
  with visible as ($a$,
  $r$p_binding.id,'scope','global','canonical')));
  v_can_read_profile:=whimwren_private.profile_read_allowed_v1(p_binding.id);
  with visible as ($r$);

select pg_temp.scope_read_patch('whimwren_private.renew_checkpoint_session(public.whimwren_agent_bindings,public.whimwren_continuity_sessions,bigint,uuid)',
  $a$and m.record_type='decision' and m.lifecycle_status='active'$a$,
  $r$and (m.record_type='decision' or (m.canonical_scope='profile' and m.record_type='profile_fact'
      and coalesce(m.type_fields->>'constraint','false')='true')) and m.lifecycle_status='active'$r$);

select pg_temp.scope_read_patch('whimwren_private.renew_checkpoint_session(public.whimwren_agent_bindings,public.whimwren_continuity_sessions,bigint,uuid)',
  $a$(m.canonical_scope='global' and v_can_read_global))$a$,
  $r$(m.canonical_scope='global' and v_can_read_global)
        or (m.canonical_scope='profile' and v_can_read_profile))$r$);

select pg_temp.scope_read_patch('whimwren_private.renew_checkpoint_session(public.whimwren_agent_bindings,public.whimwren_continuity_sessions,bigint,uuid)',
  $a$'constraint_view',coalesce(p_session.constraint_view,'full'),$a$,
  $r$'constraint_view',coalesce(p_session.constraint_view,'full'),
    'unread_scopes',case when v_can_read_profile then '[]'::jsonb else '["profile"]'::jsonb end,$r$);

-- Rendered log and target refs.

select pg_temp.scope_read_patch('whimwren_private.render_log(uuid,text,uuid)',
  $a$'payload',e.payload,$a$,
  $r$'payload',case when p_binding_id is not null
        and not (select whimwren_private.profile_read_allowed_v1(p_binding_id))
        and whimwren_private.references_profile_record_v1(e.user_id,e.record_id::text,e.target_refs)
        then jsonb_build_object('withheld','profile_not_authorized') else e.payload end,$r$);

select pg_temp.scope_read_patch('whimwren_private.render_log(uuid,text,uuid)',
  $a$and m.record_type='decision' and m.lifecycle_status='active'$a$,
  $r$and (m.record_type='decision' or (m.canonical_scope='profile' and m.record_type='profile_fact'
      and coalesce(m.type_fields->>'constraint','false')='true')) and m.lifecycle_status='active'$r$,2);

select pg_temp.scope_read_patch('whimwren_private.render_log(uuid,text,uuid)',
  $a$and m.updated_at>coalesce(v_checkpoint.created_at,'epoch'::timestamptz);$a$,
  $r$and m.content_changed_at>coalesce(v_checkpoint.created_at,'epoch'::timestamptz);$r$);

select pg_temp.scope_read_patch('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)',
  $a$and ('*'=any(b.context_keys) or m.canonical_scope=any(b.context_keys))
                and (not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id)$a$,
  $r$and (m.canonical_scope='profile' or '*'=any(b.context_keys) or m.canonical_scope=any(b.context_keys))
                and ((m.canonical_scope<>'profile' and not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id))$r$);

select pg_temp.scope_read_patch('whimwren_private.currentness_vector(uuid,text,uuid)',
  $a$elsif p_context_key<>'global' then$a$,
  $r$elsif p_context_key not in ('global','profile') then$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_import_log(text,jsonb)',
  $a$whimwren_private.render_log(v_binding.user_id,v_context_key)$a$,
  $r$whimwren_private.render_log(v_binding.user_id,v_context_key,v_binding.id)$r$);

-- Search.

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$v_read_scopes text[]; v_terms text[];$a$,
  $r$v_read_scopes text[]; v_can_read_profile boolean; v_terms text[];$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$
  v_read_scopes:=whimwren_private.binding_read_scopes_v2(v_binding.user_id,v_binding.id);
  v_query_lc:=$a$,
  $r$
  v_read_scopes:=whimwren_private.binding_read_scopes_v2(v_binding.user_id,v_binding.id);
  v_can_read_profile:=whimwren_private.profile_read_allowed_v1(v_binding.id);
  v_query_lc:=$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$case when coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) is null then false
        when v_scope_mode='context' then coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=v_canonical_scope
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes))
        else coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)<>'profile'
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes)) end$a$,
  $r$(case when coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) is null then false
        when v_scope_mode='context' then coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=v_canonical_scope
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes))
        else coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)<>'profile'
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes)) end
        or (v_scope_mode='all' and v_can_read_profile and coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)='profile'))$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$case when cs.scope is null then false
          when 'all'='context' then cs.scope=null and (v_read_scopes is null or cs.scope=any(v_read_scopes))
          else cs.scope<>'profile' and (v_read_scopes is null or cs.scope=any(v_read_scopes)) end$a$,
  $r$(case when cs.scope is null then false
          when 'all'='context' then cs.scope=null and (v_read_scopes is null or cs.scope=any(v_read_scopes))
          else cs.scope<>'profile' and (v_read_scopes is null or cs.scope=any(v_read_scopes)) end
        or (v_can_read_profile and cs.scope='profile'))$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$case when coalesce(tc.canonical_scope,cs.scope) is null then false
          when 'all'='context' then coalesce(tc.canonical_scope,cs.scope)=null
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes))
          else coalesce(tc.canonical_scope,cs.scope)<>'profile'
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes)) end$a$,
  $r$(case when coalesce(tc.canonical_scope,cs.scope) is null then false
          when 'all'='context' then coalesce(tc.canonical_scope,cs.scope)=null
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes))
          else coalesce(tc.canonical_scope,cs.scope)<>'profile'
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes)) end
        or (v_can_read_profile and coalesce(tc.canonical_scope,cs.scope)='profile'))$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$select jsonb_build_object('kind','checkpoint','id',c.id,$a$,
  $r$select jsonb_build_object('kind','checkpoint','id',c.id,'scope',case when v_scope_mode='all'
        then (select cs.scope from context_scopes cs where cs.context_key=c.context_key limit 1) else v_canonical_scope end,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$'next_action',c.next_action,'snapshot',c.snapshot,$a$,
  $r$'next_action',c.next_action,'snapshot',case when v_can_read_profile then c.snapshot else whimwren_private.withhold_named_records_v1(c.snapshot,
        whimwren_private.profile_record_ids_v1(v_binding.user_id,(c.snapshot)::text)) end,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$select jsonb_build_object('kind','event','id',e.id,$a$,
  $r$select jsonb_build_object('kind','event','id',e.id,'scope',case when v_scope_mode='all' then e.ref_scope else v_canonical_scope end,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$select e.id,e.version,e.event_type,e.payload,e.occurred_at,e.target_refs,$a$,
  $r$select e.id,e.version,e.event_type,e.payload,e.occurred_at,e.target_refs,e.record_id,$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$from (select * from event_hits order by score desc,occurred_at desc,id limit v_cap) e$a$,
  $r$from (select * from event_hits order by score desc,occurred_at desc,id limit v_cap) e
    -- Dropped, not masked: a hit alone would tell that the hidden text matches the query.
    where v_can_read_profile or not whimwren_private.references_profile_record_v1(v_binding.user_id,e.record_id::text,e.target_refs)$r$);

select pg_temp.scope_read_patch('public.whimwren_mcp_search_context(text,jsonb)',
  $a$else to_jsonb(array_remove(v_read_scopes,'profile')) end,$a$,
  $r$when v_can_read_profile then to_jsonb(v_read_scopes)
      else to_jsonb(array_remove(v_read_scopes,'profile')) end,
    'unread_scopes',case when v_can_read_profile then '[]'::jsonb else '["profile"]'::jsonb end,$r$);

-- Receipts, candidates, context pack.

select pg_temp.scope_read_patch('public.whimwren_mcp_audit_receipts(text,jsonb)',
  $a$'metadata',r.metadata,$a$,
  $r$'metadata',case when r.object_type='record'
        and not (select whimwren_private.profile_read_allowed_v1(v_binding.id))
        and whimwren_private.references_profile_record_v1(r.user_id,r.object_id::text,null)
        then r.metadata-'result' else r.metadata end,$r$);

select pg_temp.scope_read_patch('whimwren_private.intake_list_core_v1(uuid,uuid,jsonb)',
  $a$'candidate_local_id',c.candidate_local_id,'payload',c.payload,$a$,
  $r$'candidate_local_id',c.candidate_local_id,'payload',case when p_binding_id is not null and c.promoted_record_id is not null
          and not (select whimwren_private.profile_read_allowed_v1(p_binding_id))
          and whimwren_private.references_profile_record_v1(p_user_id,c.promoted_record_id::text,null)
          then jsonb_build_object('withheld','profile_not_authorized') else c.payload end,$r$);

select pg_temp.scope_read_patch('whimwren_private.intake_list_core_v1(uuid,uuid,jsonb)',
  $a$'assertion',k.assertion,'sources',k.sources,$a$,
  $r$'assertion',case when p_binding_id is not null and k.promoted_record_id is not null
          and not (select whimwren_private.profile_read_allowed_v1(p_binding_id))
          and whimwren_private.references_profile_record_v1(p_user_id,k.promoted_record_id::text,null)
          then jsonb_build_object('withheld','profile_not_authorized') else to_jsonb(k.assertion) end,
        'sources',case when p_binding_id is not null and k.promoted_record_id is not null
          and not (select whimwren_private.profile_read_allowed_v1(p_binding_id))
          and whimwren_private.references_profile_record_v1(p_user_id,k.promoted_record_id::text,null)
          then '[]'::jsonb else k.sources end,$r$);

select pg_temp.scope_read_patch('whimwren_private.context_pack_compile_v1(uuid,uuid,uuid,jsonb,text[])',
  $a$where p_read_scopes is null or s=any(p_read_scopes);$a$,
  $r$where (p_read_scopes is null or s=any(p_read_scopes))
      and (s<>'profile' or p_binding_id is null or (select whimwren_private.profile_read_allowed_v1(p_binding_id)));$r$);

-- Full export for a connection; the owner export (null binding) stays complete.

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$v_receipt_refs jsonb; v_views_complete boolean;$a$,
  $r$v_receipt_refs jsonb; v_views_complete boolean;
  v_profile_ok boolean:=p_binding_id is null or whimwren_private.profile_read_allowed_v1(p_binding_id);$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_records_m1 r where r.user_id=p_user_id;$a$,
  $r$from public.whimwren_records_m1 r where r.user_id=p_user_id and (v_profile_ok or r.scope<>'profile');$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_events_m1 e where e.user_id=p_user_id;$a$,
  $r$from public.whimwren_events_m1 e where e.user_id=p_user_id and (v_profile_ok
      or (e.event_scope is distinct from 'profile' and not whimwren_private.references_profile_record_v1(p_user_id,null,e.target_refs)));$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$e.id=any(r.source_refs)),'[]')$a$,
  $r$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile')),'[]')$r$,2);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$e.id=any(r.source_refs));$a$,
  $r$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile'));$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_memories m where m.user_id=p_user_id and m.record_schema_version is null;$a$,
  $r$from public.whimwren_memories m where m.user_id=p_user_id and m.record_schema_version is null
      and (v_profile_ok or coalesce(m.canonical_scope,m.scope)<>'profile');$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_context_events e where e.user_id=p_user_id and e.event_schema_version is null;$a$,
  $r$from public.whimwren_context_events e where e.user_id=p_user_id and e.event_schema_version is null
      and (v_profile_ok or (coalesce(e.event_scope,e.context_key)<>'profile'
        and not whimwren_private.references_profile_record_v1(p_user_id,e.record_id::text,e.target_refs)));$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$v_receipt_refs jsonb; v_views_complete boolean;$a$,
  $r$v_receipt_refs jsonb; v_views_complete boolean;
  v_profile_ok boolean:=p_binding_id is null or whimwren_private.profile_read_allowed_v1(p_binding_id);$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_records_m1 r where r.user_id=p_user_id;$a$,
  $r$from public.whimwren_records_m1 r where r.user_id=p_user_id and (v_profile_ok or r.scope<>'profile');$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_events_m1 e where e.user_id=p_user_id;$a$,
  $r$from public.whimwren_events_m1 e where e.user_id=p_user_id and (v_profile_ok
      or (e.event_scope is distinct from 'profile' and not whimwren_private.references_profile_record_v1(p_user_id,null,e.target_refs)));$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$e.id=any(r.source_refs)),'[]')$a$,
  $r$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile')),'[]')$r$,2);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$e.id=any(r.source_refs));$a$,
  $r$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile'));$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_memories m where m.user_id=p_user_id and m.record_schema_version is null;$a$,
  $r$from public.whimwren_memories m where m.user_id=p_user_id and m.record_schema_version is null
      and (v_profile_ok or coalesce(m.canonical_scope,m.scope)<>'profile');$r$);

select pg_temp.scope_read_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$from public.whimwren_context_events e where e.user_id=p_user_id and e.event_schema_version is null;$a$,
  $r$from public.whimwren_context_events e where e.user_id=p_user_id and e.event_schema_version is null
      and (v_profile_ok or (coalesce(e.event_scope,e.context_key)<>'profile'
        and not whimwren_private.references_profile_record_v1(p_user_id,e.record_id::text,e.target_refs)));$r$);

-- Profile has no progress of its own, so it takes no checkpoint.

select pg_temp.scope_read_patch('public.whimwren_mcp_commit_checkpoint_pre_currentness(text,jsonb)',
  $a$v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_context_key);$a$,
  $r$if v_context_key='profile' then raise exception 'profile_checkpoint_not_allowed' using errcode='22023'; end if;
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_context_key);$r$);

select pg_temp.scope_read_patch('whimwren_private.whimwren_mcp_commit_checkpoint_explicit_context(text,jsonb)',
  $a$v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_context_key);$a$,
  $r$if v_context_key='profile' then raise exception 'profile_checkpoint_not_allowed' using errcode='22023'; end if;
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_context_key);$r$);

drop function pg_temp.scope_read_patch(text,text,text,integer);
notify pgrst,'reload schema';
