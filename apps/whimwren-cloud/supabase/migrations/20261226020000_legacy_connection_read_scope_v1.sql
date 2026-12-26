-- edef9c71: connections without a v12 authorization record ('*' in context_keys) and connections authorized for the
-- daily scopes only must not read or export records of projects they were never granted. No explicit grant means
-- refused; nothing falls back to "daily". No grant, context_keys, exception row or signature is changed here.
-- Current bodies are patched at exact anchors (CRLF normalized first), so a drifted body stops the migration.
-- Rollback: a new forward migration that applies the same anchors reversed (replacement -> anchor).
-- Give up rather than queue behind a long statement and block every reader.
set local lock_timeout='5s';

create function pg_temp.legacy_scope_patch(sig text,anchor text,replacement text,expected integer default 1) returns void
language plpgsql as $$
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
  wanted text:=replace(anchor,E'\r\n',E'\n'); found_count integer;
begin
  found_count:=(length(body)-length(replace(body,wanted,'')))/length(wanted);
  if found_count<>expected then
    raise exception 'legacy_scope_anchor_mismatch: % expected % found % / %',sig,expected,found_count,left(wanted,80);
  end if;
  execute replace(body,wanted,replace(replacement,E'\r\n',E'\n'));
end $$;

-- 1. Read scopes of a connection without a v12 record come from its item-by-item raw grant.
select pg_temp.legacy_scope_patch('whimwren_private.binding_read_scopes_v2(uuid,uuid)',
  $a$declare b public.whimwren_agent_bindings%rowtype; scopes text[];$a$,
  $r$declare b public.whimwren_agent_bindings%rowtype; scopes text[];
  g whimwren_private.raw_binding_grants_v1%rowtype;$r$);
select pg_temp.legacy_scope_patch('whimwren_private.binding_read_scopes_v2(uuid,uuid)',
  $a$  if '*'=any(b.context_keys) then return null; end if;
  return b.context_keys;$a$,
  $r$  select * into g from whimwren_private.raw_binding_grants_v1
    where binding_id=b.id and 'read'=any(actions);
  if not found then return '{}'::text[]; end if;
  if g.context_key is null then
    if '*'=any(b.context_keys) then return null; end if;
    return b.context_keys;
  end if;
  if g.context_key<>'profile' and ('*'=any(b.context_keys) or g.context_key=any(b.context_keys)) then
    return array[g.context_key];
  end if;
  return '{}'::text[];$r$);

-- 2. Whole export. v_scopes null = the owner's own session or a connection that may read everything.
-- Every filter is a set comparison; no function is called per row. A filtered event keeps the content_hash
-- and the other columns of the original row: only target_refs is narrowed to what the connection may see.
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$  v_profile_ok boolean:=p_binding_id is null or whimwren_private.profile_read_allowed_v1(p_binding_id);$a$,
  $r$  v_profile_ok boolean:=p_binding_id is null or whimwren_private.profile_read_allowed_v1(p_binding_id);
  v_scopes text[]:=case when p_binding_id is not null
    then whimwren_private.binding_read_scopes_v2(p_user_id,p_binding_id) end;
  v_event_keys text[]; v_visible jsonb;$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$  select coalesce(jsonb_agg(to_jsonb(p)-'user_id' order by p.canonical_project_id),'[]') into v_projects$a$,
  $r$  if v_scopes is not null then
    -- Legacy events name their scope in several spellings: normalize each distinct spelling once.
    with k as materialized (select distinct coalesce(e.event_scope,e.context_key) as key
      from public.whimwren_context_events e where e.user_id=p_user_id and e.event_schema_version is null)
    select coalesce(array_agg(k.key),'{}'::text[]) into v_event_keys from k
      where whimwren_private.event_canonical_scope(p_user_id,k.key)=any(v_scopes);
    select coalesce(jsonb_object_agg(refs.key,true),'{}'::jsonb) into v_visible from (
      select 'record:'||m.id::text as key from public.whimwren_memories m
        where m.user_id=p_user_id and coalesce(m.canonical_scope,
          case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_scopes)
      union select 'project:'||p.id::text from public.whimwren_projects p
        where p.user_id=p_user_id and ('project:'||p.id::text)=any(v_scopes)
      union select 'project:'||lower(p.context_key) from public.whimwren_projects p
        where p.user_id=p_user_id and ('project:'||p.id::text)=any(v_scopes) and p.context_key is not null
      union select 'evidence:'||s.ref::text from public.whimwren_memories m
        cross join lateral unnest(m.source_refs) as s(ref)
        where m.user_id=p_user_id and m.record_schema_version is not null and m.canonical_scope=any(v_scopes)
    ) refs where refs.key is not null;
  end if;
  select coalesce(jsonb_agg(to_jsonb(p)-'user_id' order by p.canonical_project_id),'[]') into v_projects$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$    from public.whimwren_projects_v2 p where p.user_id=p_user_id;$a$,
  $r$    from public.whimwren_projects_v2 p where p.user_id=p_user_id
      and (v_scopes is null or ('project:'||p.canonical_project_id::text)=any(v_scopes));$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$    where p.user_id=p_user_id and not whimwren_private.project_is_recognized_v2(p.user_id,p.id);$a$,
  $r$    where p.user_id=p_user_id and (v_scopes is null or ('project:'||p.id::text)=any(v_scopes))
      and not whimwren_private.project_is_recognized_v2(p.user_id,p.id);$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$    from public.whimwren_records_m1 r where r.user_id=p_user_id and (v_profile_ok or r.scope<>'profile');$a$,
  $r$    from public.whimwren_records_m1 r where r.user_id=p_user_id and (v_profile_ok or r.scope<>'profile')
      and (v_scopes is null or r.scope=any(v_scopes));$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$case when e.actor_binding_id='user_session' then 'user' else 'agent_binding' end) order by e.event_id)$a$,
  $r$case when e.actor_binding_id='user_session' then 'user' else 'agent_binding' end)
    ||case when v_scopes is null then '{}'::jsonb else jsonb_build_object('target_refs',coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('kind',t.ref->>'kind','id',t.ref->>'id','role',t.ref->'role'))
        order by t.ord)
      from jsonb_array_elements(case when jsonb_typeof(e.target_refs)='array' then e.target_refs else '[]'::jsonb end)
        with ordinality t(ref,ord)
      where v_visible ? ((t.ref->>'kind')||':'||lower(t.ref->>'id'))),'[]'::jsonb)) end order by e.event_id)$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$      or (e.event_scope is distinct from 'profile' and not whimwren_private.references_profile_record_v1(p_user_id,null,e.target_refs)));$a$,
  $r$      or (e.event_scope is distinct from 'profile' and not whimwren_private.references_profile_record_v1(p_user_id,null,e.target_refs)))
      and (v_scopes is null or e.event_scope=any(v_scopes));$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile')$a$,
  $r$e.id=any(r.source_refs) and (v_profile_ok or r.scope<>'profile') and (v_scopes is null or r.scope=any(v_scopes))$r$,3);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$      and (v_profile_ok or coalesce(m.canonical_scope,m.scope)<>'profile');$a$,
  $r$      and (v_profile_ok or coalesce(m.canonical_scope,m.scope)<>'profile')
      and (v_scopes is null or coalesce(m.canonical_scope,
        case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_scopes));$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$        and not whimwren_private.references_profile_record_v1(p_user_id,e.record_id::text,e.target_refs)));$a$,
  $r$        and not whimwren_private.references_profile_record_v1(p_user_id,e.record_id::text,e.target_refs)))
      and (v_scopes is null or coalesce(e.event_scope,e.context_key)=any(v_event_keys));$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$and m.status not in ('done','cancelled','superseded','archived')) into v_views_complete;$a$,
  $r$and m.status not in ('done','cancelled','superseded','archived')
    and (v_scopes is null or coalesce(m.canonical_scope,
      case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_scopes))) into v_views_complete;$r$);
select pg_temp.legacy_scope_patch('whimwren_private.canonical_export_core_v2(uuid,uuid,jsonb,text)',
  $a$    union all select v_receipt.id) refs;$a$,
  $r$    union all select v_receipt.id) refs;
  -- A scoped export names only the receipts of what it exports.
  if v_scopes is not null then
    select coalesce(jsonb_agg(distinct refs.id order by refs.id),'[]'::jsonb) into v_receipt_refs from (
      select x->>'receipt_id' as id from jsonb_array_elements(v_records||v_projects||v_events||v_evidence) x
        where x->>'receipt_id' is not null
      union all select v_receipt.id::text) refs;
  end if;$r$);

-- 3. Project list. The `query` filter line is left alone (project-rename-v1 patches it).
select pg_temp.legacy_scope_patch('public.whimwren_project_list_v2(text,jsonb)',
  $a$broad:=not migrated and ('*'=any(b.context_keys) or 'system:projects'=any(b.context_keys));$a$,
  $r$broad:=not migrated and ('*'=any(b.context_keys) or 'system:projects'=any(b.context_keys))
    and exists(select 1 from whimwren_private.raw_binding_grants_v1 g where g.binding_id=b.id
      and 'read'=any(g.actions) and (g.context_key is null or g.context_key='system:projects'));$r$);
select pg_temp.legacy_scope_patch('public.whimwren_project_list_v2(text,jsonb)',
  $a$else broad or ('project:'||p.id)=any(b.context_keys) end)$a$,
  $r$else broad or (('*'=any(b.context_keys) or ('project:'||p.id)=any(b.context_keys))
          and exists(select 1 from whimwren_private.raw_binding_grants_v1 g where g.binding_id=b.id
            and 'read'=any(g.actions) and (g.context_key is null or g.context_key='project:'||p.id::text))) end)$r$);

-- 4. Record targets of the restore before project access.
select pg_temp.legacy_scope_patch('public.whimwren_mcp_restore_before_project_access_v13(text,jsonb)',
  $a$or not exists(select 1 from whimwren_private.authorizations_v12 a where a.binding_id=v_binding.id)$a$,
  $r$or (not exists(select 1 from whimwren_private.authorizations_v12 a where a.binding_id=v_binding.id)
              and exists(select 1 from whimwren_private.raw_binding_grants_v1 g where g.binding_id=v_binding.id
                and 'read'=any(g.actions) and (g.context_key is null or g.context_key=m.canonical_scope)))$r$);

-- 5. Visible target refs: records and projects of another scope.
select pg_temp.legacy_scope_patch('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)',
  $a$and ((m.canonical_scope<>'profile' and not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id))$a$,
  $r$and ((m.canonical_scope<>'profile' and not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id)
                    and exists(select 1 from whimwren_private.raw_binding_grants_v1 g where g.binding_id=b.id
                      and 'read'=any(g.actions) and (g.context_key is null or g.context_key=m.canonical_scope)))$r$);
select pg_temp.legacy_scope_patch('whimwren_private.k_cont_visible_target_refs_v1(uuid,uuid,text,jsonb)',
  $a$and (not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id)
                  or $a$,
  $r$and ((not exists(select 1 from whimwren_private.authorizations_v12 a
                     where a.binding_id=b.id)
                    and exists(select 1 from whimwren_private.raw_binding_grants_v1 g where g.binding_id=b.id
                      and 'read'=any(g.actions) and (g.context_key is null or g.context_key=p.context_key)))
                  or $r$);

drop function pg_temp.legacy_scope_patch(text,text,text,integer);
notify pgrst,'reload schema';
