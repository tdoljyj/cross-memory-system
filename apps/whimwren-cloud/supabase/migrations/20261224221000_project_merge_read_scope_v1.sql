-- Search and the current action of a Project also read the Projects merged into it (Task b6882898).
-- Merged records, events and Tasks keep their own scope, and authorization is checked against that scope:
-- a connection granted only the target sees nothing of a source. No grant and no write path changes.
set local lock_timeout='5s';

-- The scope itself, then every Project merged into it directly or through another. union ends a cycle.
create function whimwren_private.project_merged_scopes_v1(p_user_id uuid,p_scope text) returns text[]
language sql stable security definer set search_path='' as $$
  with recursive tree(id) as (
    select p.id from public.whimwren_projects p
      where p.user_id=p_user_id and 'project:'||p.id::text=p_scope
    union
    select s.id from tree t join public.whimwren_projects s
      on s.user_id=p_user_id and s.merged_into_project_id=t.id
  )
  select array[p_scope]||coalesce(array_agg('project:'||tree.id::text order by tree.id)
    filter (where 'project:'||tree.id::text<>p_scope),'{}') from tree
$$;

revoke all on function whimwren_private.project_merged_scopes_v1(uuid,text) from public,anon,authenticated,service_role;

create function pg_temp.merge_read_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'project_merge_read_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.merge_read_patch('public.whimwren_mcp_search_context(text,jsonb)',patch.anchor,patch.replacement)
from (values
  ($a$v_min_score numeric; v_probes text[];$a$,
   $r$v_min_score numeric; v_probes text[];
  v_context_scopes text[];$r$),
  ($a$v_read_scopes:=whimwren_private.binding_read_scopes_v2(v_binding.user_id,v_binding.id);
  v_can_read_profile:=$a$,
   $r$v_read_scopes:=whimwren_private.binding_read_scopes_v2(v_binding.user_id,v_binding.id);
  -- A context search covers the Projects merged into it; v_read_scopes still filters each row.
  if v_scope_mode='context' then
    v_context_scopes:=whimwren_private.project_merged_scopes_v1(v_binding.user_id,v_canonical_scope);
  end if;
  v_can_read_profile:=$r$),
  ($a$then coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=v_canonical_scope$a$,
   $r$then coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_context_scopes)$r$),
  ($a$tc.canonical_scope=v_canonical_scope and $a$,
   $r$tc.canonical_scope=any(v_context_scopes) and $r$),
  -- A merged source's event resolves its target refs against its own scope, and reports it.
  ($a$case when v_scope_mode='all' then coalesce(tc.canonical_scope,cs.scope) else v_context_key end ref_scope$a$,
   $r$case when v_scope_mode='all' then coalesce(tc.canonical_scope,cs.scope)
        when tc.canonical_scope<>v_canonical_scope then tc.canonical_scope else v_context_key end ref_scope$r$),
  ($a$case when v_scope_mode='all' then e.ref_scope else v_canonical_scope end$a$,
   $r$case when v_scope_mode='all' then e.ref_scope else coalesce((select own.canonical_scope
        from whimwren_private.event_truth_carriers own where own.event_id=e.id and own.user_id=v_binding.user_id),
        v_canonical_scope) end$r$),
  ($a$when v_scope_mode='context' then to_jsonb(array[v_canonical_scope])$a$,
   $r$when v_scope_mode='context' then to_jsonb(array(select merged.context_scope
        from unnest(v_context_scopes) merged(context_scope)
        where v_read_scopes is null or merged.context_scope=any(v_read_scopes)))$r$)
) patch(anchor,replacement);

-- A Project with nothing of its own (NONE, never BLOCKED or UNKNOWN) offers the current Task of a merged
-- source the connection may read: the most recently updated one, ties by lowest id.
select pg_temp.merge_read_patch('whimwren_private.authoritative_current_action_v1(uuid,text,uuid)',
  $a$  result:=whimwren_private.authoritative_current_action_v1(p_user_id,p_context_key);
$a$,
  $r$  result:=whimwren_private.authoritative_current_action_v1(p_user_id,p_context_key);
  if result->>'status'='NONE' and p_context_key<>'global' then
    result:=coalesce((select own.value
      from unnest(whimwren_private.project_merged_scopes_v1(p_user_id,p_context_key)) merged(context_scope)
      cross join lateral (select whimwren_private.authoritative_current_action_v1(p_user_id,merged.context_scope) value offset 0) own
      join public.whimwren_memories task on task.user_id=p_user_id and task.id::text=own.value->'source_refs'->0->>'id'
      where merged.context_scope<>p_context_key and own.value->>'status'='RESOLVED'
        and (whimwren_private.binding_read_scopes_v2(p_user_id,b.id) is null
          or merged.context_scope=any(whimwren_private.binding_read_scopes_v2(p_user_id,b.id)))
        and ('*'=any(b.context_keys) or merged.context_scope=any(b.context_keys))
        and not exists(select 1 from public.whimwren_memories t
          where t.user_id=p_user_id and t.canonical_scope=merged.context_scope and t.record_type='task'
            and t.lifecycle_status='active' and t.type_fields->>'execution_bucket'='now'
            and t.type_fields ? 'execution_intent'
            and whimwren_private.execution_intent_error_v2(p_user_id,b.id,t.id,t.type_fields) is not null)
      order by task.updated_at desc,task.id limit 1),result);
  end if;
$r$);

notify pgrst,'reload schema';
