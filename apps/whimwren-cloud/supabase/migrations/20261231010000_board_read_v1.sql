-- New task board, database part (Task 503ec706, design v0.5 step 2): the server works out every task's state and
-- place in the list from the records, so that any client can read one board. Read-only, and internal for now: no role
-- may run it; the function that clients call, with its grants and its switch, comes in a later migration.
--
-- Until the switch-over (design step 3) four facts exist only in the text of the present board and are read from it:
-- level, "waits for the Owner", "paused" and the progress note. A board row is
--   | order | level | item | who | now | task numbers |
-- in the sections queue, later and tool_backlog. A task named in several rows takes the first one. The text never
-- says who is working on a task: that comes from live claims only.
create function whimwren_private.board_read_v1(p_owner uuid,p_project uuid,p_input jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  v_filter text;
  v_session text;
  v_limit integer;
  v_offset integer;
  v_target uuid;
  v_project public.whimwren_projects;
  v_result jsonb;
begin
  if p_owner is null or p_project is null or jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('filter','session_ref','limit','offset'))
    or (p_input ? 'filter' and coalesce(p_input->>'filter','') not in ('mine','todo','in_progress','merging',
      'waiting_owner','waiting_dependency','paused','completed'))
    or (p_input ? 'session_ref' and (jsonb_typeof(p_input->'session_ref')<>'string'
      or length(p_input->>'session_ref') not between 1 and 200))
    or (p_input->>'filter'='mine' and not p_input ? 'session_ref')
    or (p_input ? 'limit' and coalesce(p_input->>'limit','') !~ '^[0-9]{1,2}$')
    or (p_input ? 'offset' and coalesce(p_input->>'offset','') !~ '^[0-9]{1,9}$')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_filter:=p_input->>'filter';
  v_session:=p_input->>'session_ref';
  v_limit:=coalesce((p_input->>'limit')::integer,20);
  v_offset:=coalesce((p_input->>'offset')::integer,0);
  if v_limit not between 1 and 50 then raise exception 'invalid_input' using errcode='22023'; end if;

  select v.effective_project_id into v_target from public.whimwren_project_resolution_v2 v
    where v.user_id=p_owner and v.source_project_id=p_project;
  select p.* into v_project from public.whimwren_projects p
    where p.user_id=p_owner and p.id=v_target and p.merged_into_project_id is null and p.dismissed_at is null
      and whimwren_private.project_is_recognized_v2(p_owner,p.id);
  if v_project.id is null then return jsonb_build_object('status','rejected','error_code','project_not_found'); end if;
  if v_project.id<>p_project then return jsonb_build_object('status','moved','project_id',v_project.id); end if;

  -- board query
  with recursive tasks as materialized (
    select t.id,t.title,t.priority,t.updated_at,t.column_key='completed' as completed,m.created_at,
      case when jsonb_typeof(m.relations->'depends_on')='array' then m.relations->'depends_on' else '[]'::jsonb end as depends_on
    from whimwren_private.project_board_tasks_v1(p_owner,array[p_project]) t
    join public.whimwren_memories m on m.id=t.id and m.user_id=p_owner
  ), lines as materialized (
    select s.section_key,array_position(array['queue','later','tool_backlog'],s.section_key) as section_rank,l.n,
      string_to_array(l.line,'|') as cell
    from whimwren_private.project_board_sections_v1 s
    cross join lateral unnest(string_to_array(s.body,E'\n')) with ordinality l(line,n)
    where s.project_id=p_project and s.section_key in ('queue','later','tool_backlog') and l.line ~ '^\| *[0-9]+ *\|'
  ), noted as materialized (
    select distinct on (t.id) t.id,l.section_key,l.section_rank,btrim(l.cell[6]) as now_text,
      case when l.cell[3] like '%🔴%' then 0 when l.cell[3] like '%🟠%' then 1 when l.cell[3] like '%🟡%' then 2
        when l.cell[3] like '%🔵%' then 3 when btrim(l.cell[3])<>'' then 4 else 5 end as level_rank
    from lines l
    cross join lateral regexp_matches(l.cell[7],'(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') short
    join tasks t on left(t.id::text,8)=short[1]
    where cardinality(l.cell)=8
    order by t.id,l.section_rank,l.n
  ), live as (
    -- One row per task: a task worked in copies has several live claims.
    select c.task_id,
      string_agg(distinct coalesce(c.holder_label,c.holder_client,a.agent_name) collate "C",'、'
        order by coalesce(c.holder_label,c.holder_client,a.agent_name) collate "C") as label,
      coalesce(bool_or(c.holder_session_ref=v_session),false) as mine
    from whimwren_private.work_claims_v1 c
    left join public.whimwren_agent_bindings a on a.id=c.holder_binding_id and a.user_id=c.user_id
    where c.user_id=p_owner and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    group by c.task_id
  ), pulls as (
    -- An open pull request belongs to the task, so it still counts after the claim that opened it has lapsed.
    select distinct p.task_id from whimwren_private.work_claim_pr_task_bindings_v1 p
    where p.user_id=p_owner and whimwren_private.work_claim_pr_binding_open_v1(p.status)
  ), asked as (
    select distinct q.task_id from whimwren_private.project_board_requests_v1(p_owner) q where q.task_id is not null
  ), needs as materialized (
    -- Only a completed prerequisite is met: a cancelled or unknown one needs somebody to look at it.
    select n.task_id,n.ref,d.id as needs_id,n.position,
      case when d.id is null then 'not_found' else coalesce(d.lifecycle_status,case d.status when 'done' then 'completed'
        when 'cancelled' then 'cancelled' when 'archived' then 'archived' when 'superseded' then 'superseded'
        when 'revoked' then 'revoked' else 'active' end) end as status
    from (select t.id as task_id,e.ref,e.position from tasks t
      cross join lateral jsonb_array_elements_text(t.depends_on) with ordinality e(ref,position) where not t.completed) n
    left join public.whimwren_memories d on d.user_id=p_owner and d.record_type='task'
      and d.id=case when n.ref ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then n.ref::uuid end
  ), unmet as (
    select n.task_id,jsonb_agg(jsonb_build_object('id',n.ref,'status',n.status) order by n.position) as blocked_by
    from needs n where n.status<>'completed' group by n.task_id
  ), holds as (
    -- Every task that waits for needs_id, directly or through others; union ends a circle of prerequisites.
    select n.needs_id,n.task_id from needs n where n.status<>'completed' and n.needs_id is not null
    union
    select n.needs_id,h.task_id from holds h join needs n on n.task_id=h.needs_id
      where n.status<>'completed' and n.needs_id is not null
  ), held as (
    -- A prerequisite is as urgent as the most urgent task behind it.
    select h.needs_id,max(t.priority) as priority,min(coalesce(b.section_rank,4)) as section_rank,
      min(coalesce(b.level_rank,5)) as level_rank
    from holds h join tasks t on t.id=h.task_id left join noted b on b.id=h.task_id
    where h.task_id<>h.needs_id group by h.needs_id
  ), stated as (
    select t.*,b.section_key,b.now_text,b.level_rank as own_level,l.label,coalesce(l.mine,false) as mine,u.blocked_by,
      greatest(t.priority,h.priority) as eff_priority,least(coalesce(b.section_rank,4),h.section_rank) as eff_section,
      least(coalesce(b.level_rank,5),h.level_rank) as eff_level,h.needs_id is not null as holds_others,
      case when t.completed then 'completed'
        when b.now_text like '⏸%' then 'paused'
        when q.task_id is not null or b.now_text like '🙋%' then 'waiting_owner'
        when p.task_id is not null then 'merging'
        when l.task_id is not null then 'in_progress'
        when u.task_id is not null or b.now_text like any(array['⛔%','📏%','🔔%']) then 'waiting_dependency'
        else 'todo' end as state
    from tasks t
    left join noted b on b.id=t.id
    left join live l on l.task_id=t.id
    left join pulls p on p.task_id=t.id
    left join asked q on q.task_id=t.id
    left join unmet u on u.task_id=t.id
    left join held h on h.needs_id=t.id
  ), ranked as (
    -- Work that can move comes first; what waits or rests is listed after it.
    select s.*,row_number() over (order by
      case s.state when 'waiting_owner' then 1 when 'waiting_dependency' then 2 when 'paused' then 3
        when 'completed' then 4 else 0 end,
      case when s.completed then s.updated_at end desc,
      s.eff_priority desc,s.eff_section,s.eff_level,s.holds_others desc,s.created_at,s.id) as position
    from stated s
  ), chosen as (
    select r.* from ranked r
    where case when v_filter is null then r.state<>'completed' when v_filter='mine' then r.mine else r.state=v_filter end
  )
  select jsonb_build_object('status','ok','project',jsonb_build_object('id',v_project.id,'name',v_project.name),
    'counts',(select jsonb_object_agg(k.state,(select count(*) from stated s where s.state=k.state))
      from unnest(array['todo','in_progress','merging','waiting_owner','waiting_dependency','paused','completed']) k(state)),
    -- Rows of the present board that this reading had to leave out because their columns do not fit.
    'unread_rows',(select count(*) from lines l where cardinality(l.cell)<>8),
    'total',(select count(*) from chosen),'offset',v_offset,
    'tasks',coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('position',c.position,'id',c.id,'title',c.title,
        'state',c.state,'level',(array['P0','P1','P2','P3'])[c.own_level+1],
        'effective_level',(array['P0','P1','P2','P3'])[c.eff_level+1],'owner_priority',nullif(c.priority,0),
        'holder',c.label,'section',c.section_key,'progress',nullif(left(c.now_text,160),''),'blocked_by',c.blocked_by))
        order by c.position)
      from (select * from chosen order by position offset v_offset limit v_limit) c),'[]'::jsonb))
  into v_result;
  -- end of board query
  return v_result;
end $$;

revoke all on function whimwren_private.board_read_v1(uuid,uuid,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
