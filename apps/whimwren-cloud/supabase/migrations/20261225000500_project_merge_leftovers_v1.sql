-- What a Project merge or delete left behind (Task 96b52978): intake candidates and Task delivery metadata of a
-- merged source stay reachable, and a deleted Project says so in lists. No new grant, table or column.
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

select pg_temp.merge_leftovers_patch('whimwren_private.project_public_v2(public.whimwren_projects)',
  $a$'receipt_id',p_project.receipt_id$a$,
  $r$'receipt_id',p_project.receipt_id,'dismissed_at',p_project.dismissed_at$r$);

drop function pg_temp.merge_leftovers_patch(text,text,text);
notify pgrst,'reload schema';
