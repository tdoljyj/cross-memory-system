-- Rollback of 20270102190000_priority_board_v1. Turn the switch off first. Columns the Owner added on the web stay as
-- ordinary board sections; their texts and versions are kept.
set local lock_timeout = '5s';
do $rollback$
declare
  v_def text;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  execute replace(v_def,$a$    when 'whimwren_board_write' then return public.whimwren_board_write_v1(v_binding.token_hash,v_input);
$a$,'');
  v_def:=replace(pg_catalog.pg_get_functiondef(
    'whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb)'::regprocedure),E'\r\n',E'\n');
  execute replace(v_def,$a$  if p_op<>'section' and whimwren_private.priority_merge_live_v1() then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('key_write_retired'));
  end if;
$a$,'');
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_project_board_v1(jsonb)'::regprocedure),E'\r\n',E'\n');
  execute replace(v_def,$a$(case when whimwren_private.priority_merge_live_v1() then '{"priority_live":true}'::jsonb
    else '{}'::jsonb end)||$a$,'');
end $rollback$;
create or replace function whimwren_private.priority_order_v1(p_owner uuid, p_session text default null)
returns table(id uuid, project_id uuid, rank bigint, state text, tier text, hold text, reason jsonb, dispatch_rank bigint)
language sql security definer set search_path to '' set jit to 'off' as $fn$
  with recursive projects as materialized (
    -- Nothing is read while the switch is off.
    select null::uuid as project_id where whimwren_private.priority_merge_live_v1()
    union all
    select p.id from public.whimwren_projects p where whimwren_private.priority_merge_live_v1()
      and p.user_id=p_owner and p.merged_into_project_id is null
      and p.dismissed_at is null and whimwren_private.project_is_recognized_v2(p_owner,p.id)
  ), base as materialized (
    select x.project_id,s.id,s.state,s.kind,s.title,s.created_at,s.updated_at,s.completed,s.blocked_by,s.priority,
      s.section_key,s.own_level,m.type_fields as tf,m.closed_at,
      case when jsonb_typeof(m.relations->'depends_on')='array' then m.relations->'depends_on' else '[]'::jsonb end as deps
    from projects x
    cross join lateral whimwren_private.board_states_v1(p_owner,x.project_id,p_session) s
    join public.whimwren_memories m on m.id=s.id and m.user_id=p_owner
  ), own as materialized (
    select b.*,
      case when b.section_key='queue' then 1 when b.section_key in ('later','tool_backlog') then 2
        when b.tf->>'execution_bucket'='now' then 1 else 2 end as own_tier,
      case when b.own_level between 0 and 3 then b.own_level else 2 end as level_no,
      (array[45,35,22,10])[case when b.own_level between 0 and 3 then b.own_level else 2 end+1] as level_points,
      (greatest(0,least(100,coalesce(b.priority,0)))*3+9)/10 as manual_points,
      case when not b.completed then coalesce(whimwren_private.mtpe_recommendation_hold(b.tf,b.title),
        nullif(whimwren_private.record_currentness_fence(p_owner,b.id,null::text[]),'CURRENT')) end as held
    from base b
  ), hand as materialized (
    -- The earliest row that names a Task places it.
    select distinct on (o.id) o.id,r.section_key,r.column_position,r.line_no,r.item,r.dispatched
    from whimwren_private.priority_rows_v1(p_owner) r
    join own o on o.project_id=r.project_id and left(o.id::text,8)=r.short_id
    order by o.id,r.column_position,r.line_no,r.item
  ), scored as materialized (
    select o.*,least(100,o.level_points+o.manual_points) as own_score,
      h.section_key as row_column,h.column_position,h.line_no,h.item,
      -- 1 hand-placed and dispatched, 2 unplaced, 3 hand-placed and only listed.
      case when h.id is null then 2 when h.dispatched then 1 else 3 end as segment,
      coalesce(h.dispatched,u.dispatch_unplaced,true) as auto
    from own o left join hand h on h.id=o.id
    left join whimwren_private.project_board_rule_v1 u on u.project_id=o.project_id
  ), edges as materialized (
    select distinct o.id as dependent,d.id as needs from scored o
    cross join lateral jsonb_array_elements_text(o.deps) e(ref)
    join scored d on d.id::text=lower(e.ref)
    where not o.completed and not d.completed and d.id<>o.id
  ), holds(needs,dependent) as (
    -- A paused task does not pass its urgency forward.
    select e.needs,e.dependent from edges e join scored o on o.id=e.dependent where o.state<>'paused'
    union
    select e.needs,h.dependent from holds h join edges e on e.dependent=h.needs
      join scored o on o.id=e.dependent where o.state<>'paused'
  ), held_count as (
    select h.needs,count(distinct h.dependent) as n from holds h where h.dependent<>h.needs group by h.needs
  ), best as (
    -- A prerequisite takes the whole position of the most urgent task it holds.
    select distinct on (x.id) x.id,x.source,x.tier,x.score,x.manual from (
      select o.id,o.id as source,o.own_tier as tier,o.own_score as score,o.priority as manual,0 as other from scored o
      union all
      select h.needs,d.id,d.own_tier,d.own_score,d.priority,1 from holds h join scored d on d.id=h.dependent
        where d.segment=2
    ) x order by x.id,x.tier,x.score desc,x.manual desc,x.other,x.source
  ), pin as (
    select o.id,o.state from whimwren_private.mtpe_owner_focus f join scored o on o.id=f.record_id
    where f.user_id=p_owner and not o.completed
  ), prerequisite(id,focus) as (
    select e.needs,p.id from pin p join edges e on e.dependent=p.id where p.state not in ('todo','in_progress','merging')
    union
    select e.needs,q.focus from prerequisite q join edges e on e.dependent=q.id
  ), lifted as (
    select distinct on (q.id) q.id,q.focus from prerequisite q order by q.id,q.focus
  ), placed as (
    select o.*,b.source,b.tier as best_tier,b.score,b.manual,coalesce(h.n,0) as holds_n,l.focus as lifted_focus,
      (p.id is not null) as focused,
      (o.segment=2 and o.state='todo' and o.kind in ('fix_pr','close_out')) is true as close_out,
      -- A hand-placed Task stays in its row whatever its state.
      case when o.completed then 5 when o.segment<>2 then 1 when o.state='waiting_owner' then 2
        when o.state='waiting_dependency' then 3 when o.state='paused' then 4 else 1 end as state_group
    from scored o join best b on b.id=o.id left join held_count h on h.needs=o.id
    left join lifted l on l.id=o.id left join pin p on p.id=o.id
  ), project_order as (
    -- Without a project named: the focused project, then custom boards, then by age, loose Tasks last.
    select s.project_id,row_number() over (order by (s.project_id is null),
      bool_or(exists(select 1 from pin p where p.id=s.id)) desc,
      bool_or(exists(select 1 from whimwren_private.project_boards_v1 b
        where b.project_id=s.project_id and b.view_kind='sections')) desc,
      min(w.created_at),s.project_id) as n
    from scored s left join public.whimwren_projects w on w.id=s.project_id group by s.project_id
  ), ranked as (
    select q.*,row_number() over (order by q.state_group,
      case when q.completed then coalesce(q.closed_at,q.updated_at) end desc nulls last,
      x.n,(q.segment=2 and (q.focused or q.lifted_focus is not null)) desc,q.segment,q.column_position,q.line_no,q.item,
      q.close_out desc,q.best_tier,q.score desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
    from placed q join project_order x on x.project_id is not distinct from q.project_id
  ), doable as (
    select r.* from ranked r where r.state in ('todo','in_progress','merging') and r.held is null
  ), pulls as (
    select d.id,d.position as at,null::uuid as waiting,d.focused as first from doable d where d.auto or d.focused
    union all
    -- A prerequisite is dispatched where the Task it blocks stands; the board rows do not move.
    select d.id,b.position,b.id,(b.focused or b.lifted_focus is not null) from doable d join holds h on h.needs=d.id join ranked b on b.id=h.dependent
      and b.project_id is not distinct from d.project_id
    where d.auto and b.state='waiting_dependency' and b.held is null and (b.auto or b.focused)
  ), pulled as (
    select distinct on (p.id) p.id,p.at,p.waiting,p.first from pulls p order by p.id,p.first desc,p.at,p.waiting nulls first
  ), dispatch as (
    select p.id,p.waiting,row_number() over (order by p.first desc,p.at,d.position) as n,
      row_number() over (partition by d.project_id order by p.first desc,p.at,d.position) as in_project
    from pulled p join doable d on d.id=p.id
  ), first_need as (
    select distinct on (h.dependent) h.dependent,h.needs from holds h join dispatch d on d.id=h.needs
    order by h.dependent,d.n
  )
  select r.id,r.project_id,r.position,r.state,case r.best_tier when 1 then 'now' else 'later' end,r.held,
    -- Why it sits here. A task of another project is named only as "有".
    jsonb_strip_nulls(case when r.completed then jsonb_build_object('state',r.state,
        'completed_at',coalesce(r.closed_at,r.updated_at),'id',r.id)
      else jsonb_build_object('state',r.state,'blocked_by',r.blocked_by,
        'waiting_reason',case when r.state='waiting_dependency' and r.blocked_by is null
          and jsonb_typeof(r.tf->'board_waiting') is distinct from 'object' and r.tf->>'execution_bucket'='blocked'
          then '原因待补' end,
        'focus',nullif(r.focused,false),'column',r.row_column,'dispatch',d.in_project,
        'not_dispatched',case when not r.auto then true end,
        'do_first',case when r.state='waiting_dependency' and n.needs is not null then case when exists(select 1 from scored s
          where s.id=n.needs and s.project_id is not distinct from r.project_id) then n.needs::text else '有' end end,
        'pulled_for',case when d.waiting is not null then case when exists(select 1 from scored s
          where s.id=d.waiting and s.project_id is not distinct from r.project_id) then d.waiting::text else '有' end end,
        'lifted_for_focus',case when r.lifted_focus is not null then case when exists(select 1 from scored s
          where s.id=r.lifted_focus and s.project_id is not distinct from r.project_id) then r.lifted_focus::text else '有' end end,
        'close_out',case when r.close_out then case r.kind when 'fix_pr' then 'open_pull_request' else 'merged_pull_request' end end,
        'tier',case r.best_tier when 1 then '现在做' else '以后' end,
        'tool',case when r.section_key='tool_backlog' then true end,
        'level',(array['P0','P1','P2','P3'])[r.level_no+1],'level_points',r.level_points,
        'manual',nullif(r.priority,0),'manual_points',nullif(r.manual_points,0),
        'inherited_from',case when r.source<>r.id then case when exists(select 1 from scored s
          where s.id=r.source and s.project_id is not distinct from r.project_id) then r.source::text else '有' end end,
        'holds',nullif(r.holds_n,0),'hold',r.held,'created_at',r.created_at,'id',r.id) end),
    d.n
  from ranked r left join dispatch d on d.id=r.id left join first_need n on n.dependent=r.id
$fn$;

drop function public.whimwren_board_write_v1(text,jsonb);
drop function public.whimwren_project_board_layout_v1(jsonb);
drop function public.whimwren_project_board_layout_set_v1(jsonb);
drop function whimwren_private.project_board_add_section_v1(uuid,text,integer,text,text,text,boolean,boolean,text);
drop function whimwren_private.project_board_snapshot_v1(uuid);
drop function whimwren_private.project_board_renumber_v1(uuid,text[]);
drop function whimwren_private.project_board_columns_v1(uuid);
drop table whimwren_private.project_board_layout_history_v1;
delete from whimwren_private.project_board_rule_v1 where project_id='0597aa60-9b98-4da6-a4ab-63d7705b632f';
alter table whimwren_private.project_board_rule_v1 drop column default_columns,drop column hidden_status;
notify pgrst,'reload schema';
