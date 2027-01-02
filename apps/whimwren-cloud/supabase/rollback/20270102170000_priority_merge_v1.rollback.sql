-- Undoes 20270102170000_priority_merge_v1. Only while the merge is switched off.
set local lock_timeout='5s';
do $guard$ begin
  if whimwren_private.priority_merge_live_v1() then raise exception 'priority_merge_still_live'; end if;
end $guard$;
create function whimwren_private.priority_patch_v1(p_fn regprocedure, p_old text, p_new text, p_count integer)
returns void language plpgsql set search_path to '' as $patch$
declare v_def text:=replace(pg_catalog.pg_get_functiondef(p_fn),E'\r\n',E'\n'); v_old text:=replace(p_old,E'\r\n',E'\n');
begin
  if (length(v_def)-length(replace(v_def,v_old,'')))/length(v_old)<>p_count then
    raise exception 'priority_merge_patch_anchor: % (%)',p_fn,left(v_old,60);
  end if;
  execute replace(v_def,v_old,replace(p_new,E'\r\n',E'\n'));
end $patch$;
select whimwren_private.priority_patch_v1('whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb)'::regprocedure,
$o$if p_op='set_state' and p_input->>'state'='open' and whimwren_private.board_live_v1(p_user,p_project)
    and (not whimwren_private.priority_merge_live_v1() or whimwren_private.priority_task_sections_v1(p_project)) then$o$,
$n$if p_op='set_state' and p_input->>'state'='open' and whimwren_private.board_live_v1(p_user,p_project) then$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)'::regprocedure,
$o$  perform whimwren_private.priority_merge_apply_v1(p_user_id,p_binding_id,p_input,p_receipt.id,p_source.id,v_target.id);
  update public.whimwren_projects set lifecycle_status='merged'$o$,
$n$  update public.whimwren_projects set lifecycle_status='merged'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_owner_op_refusal_v1(public.whimwren_agent_bindings,jsonb)'::regprocedure,
$o$'suggested_request',v_suggested,'priority_items',case when v_id is not null and v_target is not null then
        (select nullif(coalesce(jsonb_agg(x.value-'title'),'[]'::jsonb),'[]'::jsonb) from jsonb_array_elements(
          whimwren_private.priority_merge_preview_v1(p_binding.user_id,v_id::uuid,v_target::uuid)) x) end));
  end if;
  if p_input->'user_confirmed'$o$,
$n$'suggested_request',v_suggested));
  end if;
  if p_input->'user_confirmed'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_to_old_v1(uuid,uuid,integer)'::regprocedure,
$o$v_key:=case coalesce(a.state->>'lane',case when whimwren_private.priority_merge_live_v1() and exists(select 1 from public.whimwren_memories x
        where x.id=a.id::uuid and x.type_fields->>'execution_bucket' is distinct from 'now') then 'later' end) when 'later'$o$,
$n$v_key:=case a.state->>'lane' when 'later'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_to_new_v1(uuid,uuid,integer)'::regprocedure,
$o$on conflict (project_id) do update set user_id=excluded.user_id,live=true,updated_at=excluded.updated_at;
  perform whimwren_private.priority_fill_project_v1(p_owner,p_project);$o$,
$n$on conflict (project_id) do update set user_id=excluded.user_id,live=true,updated_at=excluded.updated_at;$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_v1(uuid,uuid,text,boolean,text)'::regprocedure,
$o$v_live:=exists(select 1 from whimwren_private.task_board_policy_v1 s
    where s.project_id=p_project and s.user_id=p_owner and s.live);$o$,
$n$v_live:=whimwren_private.board_live_v1(p_owner,p_project);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)'::regprocedure,
$o$return whimwren_private.priority_guidance_v1(
    whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result));$o$,
$n$return whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_sync_record(uuid)'::regprocedure,
$o$v_explicit-v_cost));
  -- A Task in the shared order: level points plus the Owner's points, nothing else.
  if r.record_type='task' and whimwren_private.priority_task_plan_v1(r.user_id,r.project_id) then
    v_explicit:=(greatest(0,least(100,coalesce(r.priority,0)))*3+9)/10;
    v_score:=least(100,(case r.type_fields->>'board_level' when 'P0' then 45 when 'P1' then 35 when 'P3' then 10 else 22 end)
      +v_explicit);
  end if;$o$,
$n$v_explicit-v_cost));$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$'history',v_history)
    ||case when whimwren_private.priority_merge_live_v1() then jsonb_build_object('priority_changes',
      coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'record_id',c.task_id,'title',m.title,'field',c.field,
          'old',c.old_value,'new',c.new_value,'actor',c.actor,'words',c.words,'reason',c.reason,
          'created_at',c.created_at,'undone_at',c.undone_at) order by c.id desc)
        from (select * from whimwren_private.priority_change_v1 x where x.user_id=v_owner order by x.id desc limit 50) c
        join public.whimwren_memories m on m.id=c.task_id),'[]'::jsonb)) else '{}'::jsonb end;$o$,
$n$'history',v_history);$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$order by o.rank,p.algorithm_priority desc nulls last,m.updated_at desc,m.id limit 300) t;$o$,
$n$order by p.algorithm_priority desc nulls last,m.updated_at desc,m.id limit 300) t;$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$      left join public.whimwren_projects pr on pr.id=m.project_id and pr.user_id=m.user_id
      left join (select x.id,x.rank,x.reason from whimwren_private.priority_order_v1(v_owner) x
        where whimwren_private.priority_merge_live_v1()) o on o.id=m.id
$o$,
$n$      left join public.whimwren_projects pr on pr.id=m.project_id and pr.user_id=m.user_id
$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$'custom',whimwren_private.custom_priority_view_v1(v_owner,m.id))
          ||case when o.reason is null then '{}'::jsonb else jsonb_build_object('why_order',o.reason) end as row_data$o$,
$n$'custom',whimwren_private.custom_priority_view_v1(v_owner,m.id)) as row_data$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$select m.id as record_id,m.updated_at,p.algorithm_priority as total,o.rank as plan_rank,$o$,
$n$select m.id as record_id,m.updated_at,p.algorithm_priority as total,$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$order by plan_rank,total desc nulls last,updated_at desc,record_id)$o$,
$n$order by total desc nulls last,updated_at desc,record_id)$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$select * from owner_focus where recommendation_hold is null
      and coalesce(plan_state,'todo') in ('todo','in_progress','merging')$o$,
$n$select * from owner_focus where recommendation_hold is null$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$and effective_candidate_status='ACTIVE_READY' and recommendation_hold is null
      and coalesce(plan_state,'todo')='todo'$o$,
$n$and effective_candidate_status='ACTIVE_READY' and recommendation_hold is null$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$order by plan_rank,algorithm_priority desc,source_record_version desc,record_id limit 1$o$,
$n$order by algorithm_priority desc,source_record_version desc,record_id limit 1$n$,2);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$(f.record_id=p.record_id) as owner_selected,
      po.rank as plan_rank,po.state as plan_state,$o$,
$n$(f.record_id=p.record_id) as owner_selected,$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$    left join whimwren_private.mtpe_owner_focus f on f.user_id=p.user_id
    left join plan_order po on po.id=p.record_id
$o$,
$n$    left join whimwren_private.mtpe_owner_focus f on f.user_id=p.user_id
$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$  with plan_order as materialized (
    select o.id,o.rank,o.state from whimwren_private.priority_order_v1(p_user_id) o
    where whimwren_private.priority_merge_live_v1()
  ), source_candidates as ($o$,
$n$  with source_candidates as ($n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_recommendation_hold(jsonb,text)'::regprocedure,
$o$if not whimwren_private.priority_merge_live_v1() and v_bucket in ('later',$o$,
$n$if v_bucket in ('later',$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_recommendation_hold(jsonb,text)'::regprocedure,
$o$ STABLE$o$,
$n$ IMMUTABLE$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.work_next_answer_v1(whimwren_private.task_occupancies_v1,text,text)'::regprocedure,
$o$    'next_step',v_next)
    ||coalesce((select jsonb_build_object('why_order',x.reason)
      from whimwren_private.priority_order_v1(p_occupancy.user_id,p_occupancy.session_ref) x
      where x.id=p_occupancy.task_id
        and whimwren_private.priority_plan_v1(p_occupancy.user_id,p_occupancy.project_id)),'{}'::jsonb);$o$,
$n$    'next_step',v_next);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.work_next_v1(public.whimwren_agent_bindings,uuid,jsonb,text)'::regprocedure,
$o$      select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s
        left join (select x.id,x.rank,x.hold from whimwren_private.priority_order_v1(v_user,v_session) x
          where whimwren_private.priority_plan_v1(v_user,p_project)) o on o.id=s.id
        where s.state='todo' and o.hold is null
        order by o.rank,$o$,
$n$      select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s
        where s.state='todo'
        order by $n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$'blocked_by',c.blocked_by,'why_order',c.why_order))$o$,
$n$'blocked_by',c.blocked_by))$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$    from stated s
    left join (select x.id,x.rank,x.reason from whimwren_private.priority_order_v1(p_owner,v_session) x
      where whimwren_private.priority_plan_v1(p_owner,p_project)) o on o.id=s.id
  ), chosen as ($o$,
$n$    from stated s
  ), chosen as ($n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$    select s.*,o.reason as why_order,row_number() over (order by o.rank,
      case s.state$o$,
$n$    select s.*,row_number() over (order by
      case s.state$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$and x.task_id=t.id and x.status='merged')
        and not (w.plan and whimwren_private.priority_remaining_active_v1(p_owner,t.id)) then 'close_out'$o$,
$n$and x.task_id=t.id and x.status='merged') then 'close_out'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$        then 'waiting_dependency'
      when w.plan and t.type_fields->>'execution_bucket'='blocked' and t.depends_on='[]'::jsonb
        and jsonb_typeof(t.type_fields->'board_waiting') is distinct from 'object' then 'waiting_dependency'
      else 'todo' end,$o$,
$n$        then 'waiting_dependency'
      else 'todo' end,$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$where cardinality(l.cell)=8 and not (select w.live from switched w)
    order by t.id,l.section_rank,l.n)$o$,
$n$where cardinality(l.cell)=8
    order by t.id,l.section_rank,l.n)$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$select whimwren_private.board_live_v1(p_owner,p_project)
      or (p_project is null and whimwren_private.priority_merge_live_v1()) as live,
      whimwren_private.priority_plan_v1(p_owner,p_project) as plan$o$,
$n$select whimwren_private.board_live_v1(p_owner,p_project) as live$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_board_tasks_v1(uuid,uuid[])'::regprocedure,
$o$(r.effective_project_id=any(p_projects) or (r.effective_project_id is null
      and array_position(p_projects,null::uuid) is not null and whimwren_private.priority_merge_live_v1()))
$o$,
$n$r.effective_project_id=any(p_projects)
$n$,1);
drop function whimwren_private.priority_patch_v1(regprocedure,text,text,integer);
CREATE OR REPLACE FUNCTION whimwren_private.board_live_v1(p_owner uuid, p_project uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select exists(select 1 from whimwren_private.task_board_policy_v1 s
    where s.project_id=p_project and s.user_id=p_owner and s.live)
$function$;
CREATE OR REPLACE FUNCTION whimwren_private.now_ranking_v1(p_user_id uuid, p_scope text)
 RETURNS uuid[]
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select coalesce(array_agg(m.id order by m.updated_at desc,m.id),'{}'::uuid[])
  from public.whimwren_memories m
  where m.user_id=p_user_id and m.canonical_scope=p_scope
    and m.record_type='task' and m.type_fields->>'execution_bucket'='now'
    and whimwren_private.record_currentness_fence(p_user_id,m.id,null::text[])='CURRENT'
$function$;
drop trigger priority_merge_write_v1 on public.whimwren_memories;
drop trigger priority_follow_import_v1 on whimwren_private.project_board_sections_v1;
drop trigger priority_follow_import_v1 on whimwren_private.project_boards_v1;
drop trigger priority_pr_merged_at_v1 on whimwren_private.work_claim_pr_task_bindings_v1;
do $drop$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_catalog.pg_proc p
    where p.pronamespace in ('whimwren_private'::regnamespace,'public'::regnamespace)
      and p.proname in ('priority_pr_merged_at_v1','priority_merge_live_v1','priority_task_sections_v1','priority_exception_v1','priority_plan_v1','priority_task_plan_v1','priority_follow_import_v1','priority_remaining_active_v1','priority_merge_write_v1','priority_guidance_v1','priority_order_v1','whimwren_priority_undo_v1','priority_enter_plan_v1','priority_merge_tasks_v1','priority_merge_preview_v1','priority_merge_apply_v1','priority_write_fields_v1','priority_fill_project_v1')
  loop execute format('drop function %s',f); end loop;
end $drop$;
alter table whimwren_private.work_claim_pr_task_bindings_v1 drop column merged_at;
drop table whimwren_private.task_remaining_v1,whimwren_private.priority_change_v1,
  whimwren_private.priority_source_v1,whimwren_private.priority_merge_flag_v1;
notify pgrst,'reload schema';
