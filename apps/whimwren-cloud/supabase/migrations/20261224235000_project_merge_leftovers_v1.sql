-- What a Project merge or delete left behind (Task 96b52978): intake candidates and Task delivery metadata of a
-- merged source stay reachable, an old name taken by a new Project resolves to that Project, and a deleted
-- Project says so in lists. No new grant, table or column.
set local lock_timeout='5s';

create function pg_temp.merge_leftovers_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'project_merge_leftovers_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- Candidates submitted before a merge keep the source scope; a connection still lists only its own.
select pg_temp.merge_leftovers_patch('whimwren_private.intake_list_core_v1(uuid,uuid,jsonb)',patch.anchor,patch.replacement)
from (values
  ($a$k.scope=v_scope$a$,$r$k.scope=any(whimwren_private.project_merged_scopes_v1(p_user_id,v_scope))$r$),
  ($a$c.scope=v_scope$a$,$r$c.scope=any(whimwren_private.project_merged_scopes_v1(p_user_id,v_scope))$r$)
) patch(anchor,replacement);

select pg_temp.merge_leftovers_patch('whimwren_private.intake_withdraw_core_v1(uuid,uuid,jsonb,text)',
  $a$or v_candidate.scope is distinct from (case$a$,
  $r$or (case when v_candidate.scope like 'project:%'
        then 'project:'||whimwren_private.m1_effective_project(p_user_id,whimwren_private.m1_scope_project_id(v_candidate.scope))
        else v_candidate.scope end) is distinct from (case$r$);

-- A merged source scope is read when the Project it went into is active, with read on either of the two.
select pg_temp.merge_leftovers_patch('whimwren_private.task_goal_delivery_scope_read_v1(uuid,uuid,text)',patch.anchor,patch.replacement)
from (values
  ($a$declare b public.whimwren_agent_bindings;
begin
  if p_scope like 'project:%' and not exists(select 1 from public.whimwren_projects
    where id=substring(p_scope from 9)::uuid and user_id=p_owner$a$,
   $r$declare b public.whimwren_agent_bindings; v_effective text:=p_scope;
begin
  if p_scope like 'project:%' then
    v_effective:='project:'||whimwren_private.m1_effective_project(p_owner,substring(p_scope from 9)::uuid);
  end if;
  if p_scope like 'project:%' and not exists(select 1 from public.whimwren_projects
    where id=substring(v_effective from 9)::uuid and user_id=p_owner$r$),
  ($a$return coalesce('read'=any(whimwren_private.authorization_effective_actions_v13(b.id,'scope',p_scope,'canonical')),false);$a$,
   $r$return coalesce('read'=any(whimwren_private.authorization_effective_actions_v13(b.id,'scope',p_scope,'canonical')),false)
      or coalesce('read'=any(whimwren_private.authorization_effective_actions_v13(b.id,'scope',v_effective,'canonical')),false);$r$),
  ($a$p_scope=any(b.context_keys));$a$,
   $r$p_scope=any(b.context_keys) or v_effective=any(b.context_keys));$r$)
) patch(anchor,replacement);

-- An id first, then the names of unmerged Projects, then the names merged sources still carry. Two different
-- Projects at the first level that matches resolve to nothing.
select pg_temp.merge_leftovers_patch('whimwren_private.event_canonical_scope(uuid,text)',
  $a$  select count(distinct r.effective_project_id),
         (array_agg(distinct r.effective_project_id))[1]
    into v_count,v_effective_id
    from public.whimwren_project_resolution_v2 r
    join public.whimwren_projects p on p.id=r.source_project_id and p.user_id=r.user_id
   where r.user_id=p_user_id and r.effective_project_id is not null
     and (lower('project:'||p.id::text)=lower(p_context_key)
       or lower('project:'||p.name)=lower(p_context_key)
       or lower('project:'||p.normalized_name)=lower(p_context_key)
       or exists(select 1 from unnest(coalesce(p.aliases,'{}'::text[])) alias_name
         where lower('project:'||alias_name)=lower(p_context_key)));
$a$,
  $r$  with matched as (
    select r.effective_project_id,
      case when lower('project:'||p.id::text)=lower(p_context_key) then 1
        when p.merged_into_project_id is null then 2 else 3 end tier
      from public.whimwren_project_resolution_v2 r
      join public.whimwren_projects p on p.id=r.source_project_id and p.user_id=r.user_id
     where r.user_id=p_user_id and r.effective_project_id is not null
       and (lower('project:'||p.id::text)=lower(p_context_key)
         or lower('project:'||p.name)=lower(p_context_key)
         or lower('project:'||p.normalized_name)=lower(p_context_key)
         or exists(select 1 from unnest(coalesce(p.aliases,'{}'::text[])) alias_name
           where lower('project:'||alias_name)=lower(p_context_key)))
  )
  select count(distinct m.effective_project_id),
         (array_agg(distinct m.effective_project_id))[1]
    into v_count,v_effective_id
    from matched m
   where m.tier=(select min(tier) from matched);
$r$);

-- The record list's own name resolution for legacy logs follows the same rule. Only a log list uses the keys, so
-- only a log list resolves them: an IF, because a condition inside the query would not promise to skip the calls.
select pg_temp.merge_leftovers_patch('whimwren_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])',
  $a$    with candidate_keys as (
      select r.effective_project_id,lower('project:'||p.id::text) as context_key
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.normalized_name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||alias_name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
        cross join lateral unnest(coalesce(p.aliases,'{}'::text[])) alias_name
       where r.user_id=p_user_id
    ), unique_keys as (
      select context_key,(array_agg(distinct effective_project_id))[1] as effective_project_id
        from candidate_keys
       group by context_key
      having count(distinct effective_project_id)=1
    )
    select coalesce(array_agg(context_key order by context_key),'{}'::text[])
      into v_legacy_context_keys
      from unique_keys
     where effective_project_id=v_effective_project_id;
$a$,
  $r$    if v_type='log' then
    with candidate_keys as (
      select r.effective_project_id,lower('project:'||p.id::text) as context_key
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.normalized_name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||alias_name)
        from public.whimwren_project_resolution_v2 r
        join public.whimwren_projects p on p.user_id=r.user_id and p.id=r.source_project_id
        cross join lateral unnest(coalesce(p.aliases,'{}'::text[])) alias_name
       where r.user_id=p_user_id
    )
    select coalesce(array_agg(k.context_key order by k.context_key),'{}'::text[])
      into v_legacy_context_keys
      from (select distinct context_key from candidate_keys
             where effective_project_id=v_effective_project_id) k
     where whimwren_private.event_canonical_scope(p_user_id,k.context_key)='project:'||v_effective_project_id::text;
    end if;
$r$);

select pg_temp.merge_leftovers_patch('whimwren_private.project_public_v2(public.whimwren_projects)',
  $a$'receipt_id',p_project.receipt_id$a$,
  $r$'receipt_id',p_project.receipt_id,'dismissed_at',p_project.dismissed_at$r$);

drop function pg_temp.merge_leftovers_patch(text,text,text);
notify pgrst,'reload schema';
