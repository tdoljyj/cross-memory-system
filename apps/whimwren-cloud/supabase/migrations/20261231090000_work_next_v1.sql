-- New task board, step 3 (Task 503ec706, PLAN-503ec706-step3 §3-§5): an agent takes the next task and holds it with an
-- occupancy. Everything is behind a per-project switch, task_board_policy_v1.live, which is off by default: with it off
-- the board reads, closes and writes exactly as before.
--
-- Lock order, the same everywhere: the user's currentness lock, then the user's work claim advisory lock (both taken by
-- work_claim_lock), then occupancy rows. The triggers below take no advisory lock: they only update occupancy rows of
-- the task their own statement is about.
set local lock_timeout='5s';

create table whimwren_private.task_board_policy_v1(
  project_id uuid primary key references public.whimwren_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  live boolean not null default false,
  updated_at timestamptz not null default pg_catalog.clock_timestamp());

create table whimwren_private.task_occupancies_v1(
  id uuid primary key default pg_catalog.gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.whimwren_memories(id) on delete cascade,
  project_id uuid not null,
  binding_id uuid not null references public.whimwren_agent_bindings(id) on delete cascade,
  session_ref text not null check (char_length(session_ref) between 1 and 200),
  holder_label text check (char_length(holder_label) between 1 and 200),
  holder_client text check (char_length(holder_client) between 1 and 80),
  holder_session_title text check (char_length(holder_session_title) between 1 and 200),
  kind text not null check (kind in ('new','resume','fix_pr','close_out')),
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 160),
  request_hash text not null,
  issued_at timestamptz not null default pg_catalog.clock_timestamp(),
  confirm_by timestamptz,
  confirmed_at timestamptz,
  expires_at timestamptz not null,
  last_active_at timestamptz not null default pg_catalog.clock_timestamp(),
  ended_at timestamptz,
  end_reason text check (end_reason in ('expired','unconfirmed','released','task_closed','transferred')),
  check ((ended_at is null)=(end_reason is null)));
create unique index task_occupancies_v1_open_task on whimwren_private.task_occupancies_v1(user_id,task_id)
  where ended_at is null;
create unique index task_occupancies_v1_idempotency on whimwren_private.task_occupancies_v1(user_id,binding_id,idempotency_key);
create index task_occupancies_v1_session on whimwren_private.task_occupancies_v1(user_id,binding_id,session_ref)
  where ended_at is null;
create index task_occupancies_v1_task on whimwren_private.task_occupancies_v1(task_id);

alter table whimwren_private.task_board_policy_v1 enable row level security;
alter table whimwren_private.task_occupancies_v1 enable row level security;
revoke all on table whimwren_private.task_board_policy_v1,whimwren_private.task_occupancies_v1
  from public,anon,authenticated,service_role;

create function whimwren_private.board_live_v1(p_owner uuid,p_project uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from whimwren_private.task_board_policy_v1 s
    where s.project_id=p_project and s.user_id=p_owner and s.live)
$$;

-- An occupancy holds its task until expires_at. A confirmed one also holds it while the task waits for the Owner, and for
-- 2 hours after an Owner request that was pending when it would have ended has itself expired.
create function whimwren_private.task_occupancies_live_v1(p_user_id uuid)
returns setof whimwren_private.task_occupancies_v1 language sql volatile set search_path='' as $$
  select o.* from whimwren_private.task_occupancies_v1 o
  where o.user_id=p_user_id and o.ended_at is null and (o.expires_at>pg_catalog.clock_timestamp()
    or (o.confirmed_at is not null and (
      exists(select 1 from whimwren_private.owner_requests_v1 q where q.user_id=o.user_id and q.task_id=o.task_id
        and q.status='pending' and q.created_at<=o.expires_at
        and q.expires_at>pg_catalog.clock_timestamp()-interval '2 hours')
      or exists(select 1 from public.whimwren_memories m where m.id=o.task_id and m.user_id=o.user_id
        and m.type_fields->'board_waiting'->>'on'='owner'))))
$$;

-- The rows of the present board text, which only a project that is not switched over reads.
create function whimwren_private.board_lines_v1(p_project uuid)
returns table(section_key text,section_rank integer,n bigint,cell text[]) language sql stable set search_path='' as $$
  select s.section_key,array_position(array['queue','later','tool_backlog'],s.section_key),l.n,string_to_array(l.line,'|')
  from whimwren_private.project_board_sections_v1 s
  cross join lateral unnest(string_to_array(s.body,E'\n')) with ordinality l(line,n)
  where s.project_id=p_project and s.section_key in ('queue','later','tool_backlog') and l.line ~ '^\| *[0-9]+ *\|'
    and not exists(select 1 from whimwren_private.task_board_policy_v1 w where w.project_id=p_project and w.live)
$$;

-- The one place that works out a task's state and place: board reads and whimwren_work_next both use it. A project that
-- is not switched over reads level, "waits for the Owner", "paused" and progress from the board text and knows nothing of
-- occupancies; a switched one reads the board_* task fields, and a live occupancy counts like a live claim.
create function whimwren_private.board_states_v1(p_owner uuid,p_project uuid,p_session text default null)
returns table(id uuid,title text,priority integer,updated_at timestamptz,completed boolean,created_at timestamptz,
  version bigint,section_key text,now_text text,own_level integer,label text,mine boolean,blocked_by jsonb,
  eff_priority integer,eff_section integer,eff_level integer,holds_others boolean,state text,kind text)
language sql volatile set search_path='' as $$
  with recursive switched as materialized (
    select whimwren_private.board_live_v1(p_owner,p_project) as live
  ), tasks as materialized (
    select t.id,t.title,t.priority,t.updated_at,t.column_key='completed' as completed,m.created_at,m.version,m.type_fields,
      case when jsonb_typeof(m.relations->'depends_on')='array' then m.relations->'depends_on' else '[]'::jsonb end as depends_on
    from whimwren_private.project_board_tasks_v1(p_owner,array[p_project]) t
    join public.whimwren_memories m on m.id=t.id and m.user_id=p_owner
  ), noted as materialized (
    (select distinct on (t.id) t.id,l.section_key,l.section_rank,btrim(l.cell[6]) as now_text,
      case when l.cell[3] like '%🔴%' then 0 when l.cell[3] like '%🟠%' then 1 when l.cell[3] like '%🟡%' then 2
        when l.cell[3] like '%🔵%' then 3 when btrim(l.cell[3])<>'' then 4 else 5 end as level_rank
    from whimwren_private.board_lines_v1(p_project) l
    cross join lateral regexp_matches(l.cell[7],'(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') short
    join tasks t on left(t.id::text,8)=short[1]
    where cardinality(l.cell)=8
    order by t.id,l.section_rank,l.n)
    union all
    select t.id,case t.type_fields->>'board_lane' when 'queue' then 'queue' when 'later' then 'later'
        when 'tool' then 'tool_backlog' end,
      case t.type_fields->>'board_lane' when 'queue' then 1 when 'later' then 2 when 'tool' then 3 end,
      t.type_fields->>'board_progress',
      coalesce(array_position(array['P0','P1','P2','P3'],t.type_fields->>'board_level')-1,5)
    from tasks t cross join switched w where w.live
  ), holders as (
    select c.task_id,coalesce(c.holder_label,c.holder_client,a.agent_name) as name,c.holder_session_ref as session_ref
    from whimwren_private.work_claims_v1 c
    left join public.whimwren_agent_bindings a on a.id=c.holder_binding_id and a.user_id=c.user_id
    where c.user_id=p_owner and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    union all
    select o.task_id,coalesce(o.holder_label,o.holder_client,a.agent_name),o.session_ref
    from switched w cross join lateral whimwren_private.task_occupancies_live_v1(p_owner) o
    left join public.whimwren_agent_bindings a on a.id=o.binding_id and a.user_id=o.user_id
    where w.live
  ), live as (
    -- One row per task: a task worked in copies has several live claims.
    select c.task_id,string_agg(distinct c.name collate "C",'、' order by c.name collate "C") as label,
      coalesce(bool_or(c.session_ref=p_session),false) as mine
    from holders c group by c.task_id
  ), pulls as (
    -- An open pull request belongs to the task, so it still counts after the claim that opened it has lapsed.
    select distinct p.task_id from whimwren_private.work_claim_pr_task_bindings_v1 p cross join switched w
    where p.user_id=p_owner and whimwren_private.work_claim_pr_binding_open_v1(p.status)
      -- 'unknown' is a number that a claim named and CI has not reported on: a wrong number, or a real pull request
      -- that has not reached the merge queue. Without a live claim or occupancy nothing here tells them apart. A switched
      -- project keeps it: nobody holding it, it is a pull request to take over.
      and (w.live or p.status<>'unknown' or exists(select 1 from live l where l.task_id=p.task_id))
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
  )
  select t.id,t.title,t.priority,t.updated_at,t.completed,t.created_at,t.version,b.section_key,b.now_text,b.level_rank,
    l.label,coalesce(l.mine,false),u.blocked_by,
    greatest(t.priority,h.priority),least(coalesce(b.section_rank,4),h.section_rank),
    least(coalesce(b.level_rank,5),h.level_rank),h.needs_id is not null,
    case when t.completed then 'completed'
      when case when w.live then jsonb_typeof(t.type_fields->'board_pause')='object' else b.now_text like '⏸%' end
        then 'paused'
      when q.task_id is not null
        or case when w.live then t.type_fields->'board_waiting'->>'on'='owner' else b.now_text like '🙋%' end
        then 'waiting_owner'
      -- Switched over, an open pull request is waiting to merge only while somebody holds its task.
      when p.task_id is not null and (not w.live or l.task_id is not null) then 'merging'
      when l.task_id is not null then 'in_progress'
      when u.task_id is not null
        or case when w.live then t.type_fields->'board_waiting'->>'on'='external'
          else b.now_text like any(array['⛔%','📏%','🔔%']) end
        then 'waiting_dependency'
      else 'todo' end,
    case when exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 x where x.user_id=p_owner
          and x.task_id=t.id and whimwren_private.work_claim_pr_binding_open_v1(x.status)) then 'fix_pr'
      when exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 x where x.user_id=p_owner
          and x.task_id=t.id and x.status='merged') then 'close_out'
      when exists(select 1 from whimwren_private.work_claims_v1 c where c.user_id=p_owner and c.task_id=t.id)
        or exists(select 1 from whimwren_private.task_occupancies_v1 o where o.user_id=p_owner and o.task_id=t.id
          and o.confirmed_at is not null) then 'resume'
      else 'new' end
  from tasks t
  cross join switched w
  left join noted b on b.id=t.id
  left join live l on l.task_id=t.id
  left join pulls p on p.task_id=t.id
  left join asked q on q.task_id=t.id
  left join unmet u on u.task_id=t.id
  left join held h on h.needs_id=t.id
$$;

-- The board query now takes its rows from board_states_v1; its filters, order and output stay as they were.
do $patch$
declare
  v_def text; v_from integer; v_to integer;
  v_first constant text:='  with recursive tasks as materialized (';
  v_last constant text:='  ), ranked as (';
  v_anchor text;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure),E'\r\n',E'\n');
  foreach v_anchor in array array[v_first,v_last] loop
    if (length(v_def)-length(replace(v_def,v_anchor,'')))<>length(v_anchor) then
      raise exception 'work_next: board_read_v1 anchor not found exactly once: %',v_anchor;
    end if;
  end loop;
  v_from:=strpos(v_def,v_first);
  v_to:=strpos(v_def,v_last);
  if v_to<=v_from then raise exception 'work_next: board_read_v1 anchors out of order'; end if;
  execute substr(v_def,1,v_from-1)||$r$  with lines as materialized (
    select * from whimwren_private.board_lines_v1(p_project)
  ), stated as materialized (
    select * from whimwren_private.board_states_v1(p_owner,p_project,v_session)
$r$||substr(v_def,v_to);
end $patch$;

-- Renews the confirmed occupancies of one connection in switched projects: those of a session, or the one of a task.
create function whimwren_private.task_occupancy_renew_v1(p_user_id uuid,p_binding_id uuid,p_session text,p_task uuid)
returns void language sql volatile set search_path='' as $$
  update whimwren_private.task_occupancies_v1 o
    set expires_at=greatest(o.expires_at,pg_catalog.clock_timestamp()+interval '7200 seconds'),
      last_active_at=pg_catalog.clock_timestamp()
  where o.id in (select l.id from whimwren_private.task_occupancies_live_v1(p_user_id) l
    where l.binding_id=p_binding_id and l.confirmed_at is not null
      and (p_session is null or l.session_ref=p_session) and (p_task is null or l.task_id=p_task)
      and whimwren_private.board_live_v1(l.user_id,l.project_id))
$$;

-- Reading the board renews the session's occupancies. It is a side job: it never fails the read.
create function whimwren_private.task_occupancy_board_read_v1(p_user_id uuid,p_binding_id uuid,p_project uuid,p_input jsonb)
returns void language plpgsql volatile security definer set search_path='' as $$
begin
  if jsonb_typeof(p_input->'session_ref') is distinct from 'string'
    or not whimwren_private.board_live_v1(p_user_id,p_project)
    or not exists(select 1 from whimwren_private.task_occupancies_v1 o where o.user_id=p_user_id
      and o.binding_id=p_binding_id and o.session_ref=p_input->>'session_ref' and o.ended_at is null)
  then return; end if;
  begin
    perform whimwren_private.work_claim_lock(p_user_id);
    perform whimwren_private.task_occupancy_renew_v1(p_user_id,p_binding_id,p_input->>'session_ref',null);
  exception when others then
    raise warning 'task occupancy renewal failed: %',sqlerrm;
  end;
end $$;

do $patch$
declare
  v_def text; v_count integer;
  v_anchor constant text:=$a$  return whimwren_private.board_read_v1(b.user_id,v_project,p_input-'project_id');$a$;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_board_read_v1(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'work_next: board read door anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$  perform whimwren_private.task_occupancy_board_read_v1(b.user_id,b.id,v_project,p_input);
$r$||v_anchor);
end $patch$;

-- Closing a task somebody else's connection is holding is refused like closing one somebody else has claimed.
create function whimwren_private.task_close_open_occupancy_v1(p_user_id uuid,p_binding_id uuid,p_input jsonb,p_open jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_held jsonb;
begin
  if coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return p_open; end if;
  if not exists(select 1 from whimwren_private.task_occupancies_v1 o
    where o.user_id=p_user_id and o.task_id=(p_input->>'id')::uuid and o.ended_at is null) then return p_open; end if;
  select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('occupancy_id',o.id,'expires_at',o.expires_at,
      'holder_label',o.holder_label,'holder_session_title',o.holder_session_title)) order by o.expires_at,o.id)
    into v_held from whimwren_private.task_occupancies_live_v1(p_user_id) o
    where o.task_id=(p_input->>'id')::uuid and o.binding_id is distinct from p_binding_id
      and whimwren_private.board_live_v1(o.user_id,o.project_id);
  if v_held is null then return p_open; end if;
  return coalesce(p_open,jsonb_build_object('claims','[]'::jsonb,'open_prs','[]'::jsonb))
    ||jsonb_build_object('occupancies',v_held,'refuse',true);
end $$;

-- A committed change to a task by the connection holding it renews that occupancy. A side job: never fails the change.
create function whimwren_private.task_occupancy_mutated_v1(p_user_id uuid,p_binding_id uuid,p_input jsonb,p_result jsonb)
returns void language plpgsql volatile security definer set search_path='' as $$
begin
  if p_binding_id is null or p_result->>'status' is distinct from 'committed'
    or coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return; end if;
  if not exists(select 1 from whimwren_private.task_occupancies_v1 o where o.user_id=p_user_id
    and o.task_id=(p_input->>'id')::uuid and o.binding_id=p_binding_id and o.ended_at is null) then return; end if;
  begin
    perform whimwren_private.task_occupancy_renew_v1(p_user_id,p_binding_id,null,(p_input->>'id')::uuid);
  exception when others then
    raise warning 'task occupancy renewal failed: %',sqlerrm;
  end;
end $$;

do $patch$
declare
  v_def text; v_count integer; i integer;
  v_anchors constant text[]:=array[
    $a$    v_open:=whimwren_private.task_close_open_work_v1(p_user_id,p_input);$a$,
    $a$        ||jsonb_build_object('next_step','The Task was not closed. $a$,
    $a$  return whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result);$a$];
  v_news constant text[]:=array[
    $r$    v_open:=whimwren_private.task_close_open_occupancy_v1(p_user_id,p_binding_id,p_input,
      whimwren_private.task_close_open_work_v1(p_user_id,p_input));$r$,
    $r$        ||jsonb_build_object('next_step',case when v_open ? 'occupancies' then 'Occupancy: the connection that holds the Task closes it or gives it up with whimwren_work_next release_occupancy_id; otherwise wait until expires_at. ' else '' end||'The Task was not closed. $r$,
    $r$  perform whimwren_private.task_occupancy_mutated_v1(p_user_id,p_binding_id,p_input,v_result);
  return whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result);$r$];
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(
    'whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)'::regprocedure),E'\r\n',E'\n');
  for i in 1..array_length(v_anchors,1) loop
    v_count:=(length(v_def)-length(replace(v_def,v_anchors[i],'')))/length(v_anchors[i]);
    if v_count<>1 then raise exception 'work_next: terminal guard anchor % (%)',i,v_count; end if;
    v_def:=replace(v_def,v_anchors[i],v_news[i]);
  end loop;
  execute v_def;
end $patch$;

-- A claim by the same connection and session confirms the occupancy and keeps it at least as long as the claim; a claim
-- that moves to another holder takes the occupancy with it. The claim itself never fails over this.
create function whimwren_private.task_occupancy_claim_trigger_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.task_id is null or not exists(select 1 from whimwren_private.task_occupancies_v1 o
    where o.user_id=new.user_id and o.task_id=new.task_id and o.ended_at is null) then return null; end if;
  begin
    if new.status not in ('ACTIVE','DRAINING') or new.expires_at<=pg_catalog.clock_timestamp() then return null; end if;
    if tg_op='UPDATE' then
      if (old.holder_binding_id,old.holder_session_ref) is distinct from (new.holder_binding_id,new.holder_session_ref)
        and new.holder_binding_id is not null then
        update whimwren_private.task_occupancies_v1 o set binding_id=new.holder_binding_id,
            session_ref=coalesce(new.holder_session_ref,o.session_ref),holder_label=new.holder_label,
            holder_client=new.holder_client,holder_session_title=new.holder_session_title
          where o.user_id=new.user_id and o.task_id=new.task_id and o.ended_at is null
            and o.binding_id=old.holder_binding_id and o.session_ref=old.holder_session_ref;
      end if;
    end if;
    update whimwren_private.task_occupancies_v1 o set
        expires_at=greatest(new.expires_at,case when o.confirmed_at is null
          then pg_catalog.clock_timestamp()+interval '7200 seconds' else o.expires_at end),
        confirmed_at=coalesce(o.confirmed_at,pg_catalog.clock_timestamp()),confirm_by=null,
        last_active_at=pg_catalog.clock_timestamp()
      where o.id in (select l.id from whimwren_private.task_occupancies_live_v1(new.user_id) l
        where l.task_id=new.task_id and l.binding_id=new.holder_binding_id and l.session_ref=new.holder_session_ref);
  exception when others then
    raise warning 'task occupancy did not follow the claim: %',sqlerrm;
  end;
  return null;
end $$;
create trigger task_occupancy_follows_claim
  after insert or update of expires_at,holder_binding_id,holder_session_ref on whimwren_private.work_claims_v1
  for each row execute function whimwren_private.task_occupancy_claim_trigger_v1();

-- Closing a task ends its occupancy. Starting to wait for the Owner does not revive one that had already ended; ending
-- the wait gives a confirmed one 2 more hours.
create function whimwren_private.task_occupancy_task_trigger_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_was boolean; v_is boolean;
begin
  if not exists(select 1 from whimwren_private.task_occupancies_v1 o
    where o.user_id=new.user_id and o.task_id=new.id and o.ended_at is null) then return null; end if;
  begin
    if coalesce(new.lifecycle_status,new.status)<>'active' or new.archived_at is not null then
      update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),end_reason='task_closed'
        where o.user_id=new.user_id and o.task_id=new.id and o.ended_at is null;
      return null;
    end if;
    v_was:=coalesce(old.type_fields->'board_waiting'->>'on'='owner',false);
    v_is:=coalesce(new.type_fields->'board_waiting'->>'on'='owner',false);
    if v_is and not v_was then
      update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),
          end_reason=case when o.confirmed_at is null then 'unconfirmed' else 'expired' end
        where o.user_id=new.user_id and o.task_id=new.id and o.ended_at is null
          and o.expires_at<=pg_catalog.clock_timestamp()
          and not exists(select 1 from whimwren_private.owner_requests_v1 q where q.user_id=o.user_id
            and q.task_id=o.task_id and q.status='pending' and q.created_at<=o.expires_at
            and q.expires_at>pg_catalog.clock_timestamp()-interval '2 hours');
    elsif v_was and not v_is then
      update whimwren_private.task_occupancies_v1 o
        set expires_at=greatest(o.expires_at,pg_catalog.clock_timestamp()+interval '7200 seconds')
        where o.user_id=new.user_id and o.task_id=new.id and o.ended_at is null and o.confirmed_at is not null;
    end if;
  exception when others then
    raise warning 'task occupancy did not follow the task: %',sqlerrm;
  end;
  return null;
end $$;
create trigger task_occupancy_follows_task after update on public.whimwren_memories
  for each row when (new.record_type='task') execute function whimwren_private.task_occupancy_task_trigger_v1();

create function whimwren_private.task_occupancy_request_trigger_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists(select 1 from whimwren_private.task_occupancies_v1 o
    where o.user_id=new.user_id and o.task_id=new.task_id and o.ended_at is null) then return null; end if;
  begin
    update whimwren_private.task_occupancies_v1 o set expires_at=greatest(o.expires_at,
        least(pg_catalog.clock_timestamp(),new.expires_at)+interval '7200 seconds')
      where o.user_id=new.user_id and o.task_id=new.task_id and o.ended_at is null and o.confirmed_at is not null
        and o.expires_at>=new.created_at;
  exception when others then
    raise warning 'task occupancy did not follow the request: %',sqlerrm;
  end;
  return null;
end $$;
create trigger task_occupancy_follows_request after update of status on whimwren_private.owner_requests_v1
  for each row when (old.status='pending' and new.status<>'pending' and new.task_id is not null)
  execute function whimwren_private.task_occupancy_request_trigger_v1();

-- The standing rules of the project as the short index resume gives, read the way the rules brief reads them: resume
-- runs in a subtransaction that is rolled back, so it leaves no session or receipt. Rules are a help: not being able to
-- read them never stops a task from being taken.
create function whimwren_private.work_next_rules_v1(p_token_hash text,p_project uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare v_view jsonb;
begin
  begin
    v_view:=public.whimwren_mcp_restore(p_token_hash,jsonb_build_object('context_key','project:'||p_project::text,
      'constraint_view','index','event_limit',1,'event_budget_bytes',4096));
    raise exception using errcode='RB001',message='work_next_rules_rollback';
  exception
    when sqlstate 'RB001' then null;
    when others then v_view:=null;
  end;
  if v_view->>'session_token' is null or jsonb_typeof(v_view->'active_constraints') is distinct from 'array' then
    return jsonb_build_object('status','unread',
      'next_step','Read the project rules with whimwren_session_resume before starting.');
  end if;
  return jsonb_build_object('status','ok','active_constraints',v_view->'active_constraints');
end $$;

-- The answer that carries a task: what to do, why it was chosen, how long it is held and the rules.
create function whimwren_private.work_next_answer_v1(p_occupancy whimwren_private.task_occupancies_v1,p_outcome text,
  p_token_hash text) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_task record; v_pulls jsonb; v_next text;
begin
  select s.* into v_task from whimwren_private.board_states_v1(p_occupancy.user_id,p_occupancy.project_id,
    p_occupancy.session_ref) s where s.id=p_occupancy.task_id;
  select jsonb_agg(jsonb_build_object('repo',x.repo_id,'number',x.pr_number,'status',x.status) order by x.repo_id,x.pr_number)
    into v_pulls from whimwren_private.work_claim_pr_task_bindings_v1 x
    where x.user_id=p_occupancy.user_id and x.task_id=p_occupancy.task_id
      and (whimwren_private.work_claim_pr_binding_open_v1(x.status) or x.status='merged');
  v_next:=case p_occupancy.kind
      when 'fix_pr' then 'Take over the open pull request listed in task.pull_requests: check it, fix what is failing and see it merged. Do not start over.'
      when 'close_out' then 'Its pull request is merged: check the result and close the task with whimwren_record_mutate (operation close), or say what is still missing.'
      when 'resume' then 'Somebody worked on this task before: read the record and continue from where it stopped.'
      else 'Read the task record, then start the work.' end;
  if p_occupancy.confirmed_at is null then
    v_next:='Confirm within 300 seconds, or the task goes back to todo: call whimwren_work_next with the same project_id and session_ref, a new idempotency_key and ack_occupancy_id, or claim the task with whimwren_work_claim in this session. '||v_next;
  end if;
  return jsonb_build_object('status','ok','outcome',p_outcome,
    'task',jsonb_strip_nulls(jsonb_build_object('id',p_occupancy.task_id,'title',v_task.title,'version',v_task.version,
      'kind',p_occupancy.kind,'level',(array['P0','P1','P2','P3'])[v_task.own_level+1],
      'progress',nullif(left(v_task.now_text,160),''),'pull_requests',v_pulls)),
    'why',case p_occupancy.kind when 'fix_pr' then 'An open pull request that nobody was working on.'
        when 'close_out' then 'A merged pull request whose task is still open.'
        else 'The highest ranked task that can be worked on now.' end,
    'occupancy',jsonb_strip_nulls(jsonb_build_object('id',p_occupancy.id,'expires_at',p_occupancy.expires_at,
      'confirm_by',p_occupancy.confirm_by)),
    'rules',whimwren_private.work_next_rules_v1(p_token_hash,p_occupancy.project_id),
    'next_step',v_next);
end $$;

create function whimwren_private.work_next_v1(p_binding public.whimwren_agent_bindings,p_project uuid,p_input jsonb,
  p_token_hash text) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_user uuid:=p_binding.user_id;
  v_uuid constant text:='^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
  v_refused constant jsonb:='{"status":"rejected"}'::jsonb;
  v_session text; v_key text; v_hash text; v_named uuid; v_owner_named boolean; v_target uuid;
  v_project public.whimwren_projects;
  v_row whimwren_private.task_occupancies_v1;
  v_other whimwren_private.task_occupancies_v1;
  v_task record; v_claim_until timestamptz; v_full boolean:=false;
begin
  if exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','session_ref','idempotency_key',
      'holder_label','holder_client','holder_session_title','task_id','owner_named','ack_occupancy_id','release_occupancy_id'))
    or jsonb_typeof(p_input->'session_ref') is distinct from 'string'
    or length(p_input->>'session_ref') not between 1 and 200
    or jsonb_typeof(p_input->'idempotency_key') is distinct from 'string'
    or length(p_input->>'idempotency_key') not between 8 and 160
    or (p_input ? 'holder_label' and (jsonb_typeof(p_input->'holder_label')<>'string'
      or length(p_input->>'holder_label') not between 1 and 200))
    or (p_input ? 'holder_client' and (jsonb_typeof(p_input->'holder_client')<>'string'
      or length(p_input->>'holder_client') not between 1 and 80))
    or (p_input ? 'holder_session_title' and (jsonb_typeof(p_input->'holder_session_title')<>'string'
      or length(p_input->>'holder_session_title') not between 1 and 200))
    or (p_input ? 'task_id' and coalesce(p_input->>'task_id','') !~* v_uuid)
    or (p_input ? 'ack_occupancy_id' and coalesce(p_input->>'ack_occupancy_id','') !~* v_uuid)
    or (p_input ? 'release_occupancy_id' and coalesce(p_input->>'release_occupancy_id','') !~* v_uuid)
    or (p_input ? 'owner_named' and (jsonb_typeof(p_input->'owner_named')<>'boolean' or not p_input ? 'task_id'))
    or (p_input ? 'release_occupancy_id' and (p_input ? 'task_id' or p_input ? 'ack_occupancy_id'))
    or (p_input ? 'ack_occupancy_id' and p_input ? 'task_id')
  then return v_refused||'{"error_code":"invalid_input"}'; end if;
  v_session:=p_input->>'session_ref';
  v_key:=p_input->>'idempotency_key';
  v_named:=(p_input->>'task_id')::uuid;
  v_owner_named:=coalesce((p_input->>'owner_named')::boolean,false);
  v_hash:=encode(pg_catalog.sha256(convert_to(p_input::text,'UTF8')),'hex');

  select v.effective_project_id into v_target from public.whimwren_project_resolution_v2 v
    where v.user_id=v_user and v.source_project_id=p_project;
  select p.* into v_project from public.whimwren_projects p
    where p.user_id=v_user and p.id=v_target and p.merged_into_project_id is null and p.dismissed_at is null
      and whimwren_private.project_is_recognized_v2(v_user,p.id);
  if v_project.id is null then return v_refused||'{"error_code":"project_not_found"}'; end if;
  if v_project.id<>p_project then return jsonb_build_object('status','moved','project_id',v_project.id,
    'error_code','moved'); end if;
  if not whimwren_private.board_live_v1(v_user,p_project) then
    return v_refused||jsonb_build_object('error_code','work_next_not_open',
      'next_step','This project has not switched to the new board: take work from the project board as before.');
  end if;

  -- Everything below is serialized per user with claims and closes.
  perform whimwren_private.work_claim_lock(v_user);
  update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),
      end_reason=case when o.confirmed_at is null then 'unconfirmed' else 'expired' end
    where o.user_id=v_user and o.ended_at is null
      and o.id not in (select l.id from whimwren_private.task_occupancies_live_v1(v_user) l);

  if p_input ? 'release_occupancy_id' or p_input ? 'ack_occupancy_id' then
    select o.* into v_row from whimwren_private.task_occupancies_v1 o
      where o.id=coalesce(p_input->>'release_occupancy_id',p_input->>'ack_occupancy_id')::uuid
        and o.user_id=v_user and o.binding_id=p_binding.id and o.session_ref=v_session and o.project_id=p_project;
    if v_row.id is null then return v_refused||'{"error_code":"occupancy_not_found"}'; end if;
    if p_input ? 'release_occupancy_id' then
      update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),end_reason='released'
        where o.id=v_row.id and o.ended_at is null;
      select o.* into v_row from whimwren_private.task_occupancies_v1 o where o.id=v_row.id;
      return jsonb_build_object('status','ok','outcome','released',
        'occupancy',jsonb_build_object('id',v_row.id,'task_id',v_row.task_id,'end_reason',v_row.end_reason));
    end if;
    if v_row.ended_at is not null then
      return v_refused||jsonb_build_object('error_code','occupancy_lapsed',
        'next_step','That occupancy has ended: call again without ack_occupancy_id to take a task.');
    end if;
    update whimwren_private.task_occupancies_v1 o set
        expires_at=greatest(o.expires_at,pg_catalog.clock_timestamp()+interval '7200 seconds'),
        confirmed_at=coalesce(o.confirmed_at,pg_catalog.clock_timestamp()),confirm_by=null,
        last_active_at=pg_catalog.clock_timestamp()
      where o.id=v_row.id returning o.* into v_row;
    perform whimwren_private.task_occupancy_renew_v1(v_user,p_binding.id,v_session,null);
    return jsonb_build_object('status','ok','outcome','acknowledged',
      'occupancy',jsonb_build_object('id',v_row.id,'task_id',v_row.task_id,'expires_at',v_row.expires_at));
  end if;

  perform whimwren_private.task_occupancy_renew_v1(v_user,p_binding.id,v_session,null);

  select o.* into v_row from whimwren_private.task_occupancies_v1 o
    where o.user_id=v_user and o.binding_id=p_binding.id and o.idempotency_key=v_key;
  if v_row.id is not null then
    if v_row.request_hash<>v_hash then return v_refused||'{"error_code":"idempotency_conflict"}'; end if;
    if v_row.ended_at is not null then
      return jsonb_build_object('status','ok','outcome','lapsed',
        'occupancy',jsonb_build_object('id',v_row.id,'task_id',v_row.task_id,'end_reason',v_row.end_reason),
        'next_step','That occupancy has ended: call again with a new idempotency_key.');
    end if;
    return whimwren_private.work_next_answer_v1(v_row,'assigned',p_token_hash);
  end if;

  if v_named is not null then
    select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s where s.id=v_named;
    if v_task.id is null then
      if exists(select 1 from public.whimwren_memories m where m.id=v_named and m.user_id=v_user
        and m.record_type='task' and m.project_id=p_project and coalesce(m.lifecycle_status,m.status)<>'active') then
        return v_refused||'{"error_code":"task_closed"}';
      end if;
      return v_refused||'{"error_code":"task_not_found"}';
    end if;
    if v_task.state='completed' then return v_refused||'{"error_code":"task_closed"}'; end if;
    if v_task.state='paused' then return v_refused||'{"error_code":"task_paused"}'; end if;
    if exists(select 1 from whimwren_private.work_claims_v1 c where c.user_id=v_user and c.task_id=v_named
      and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
      and (c.holder_binding_id is distinct from p_binding.id or c.holder_session_ref is distinct from v_session)) then
      return v_refused||jsonb_build_object('error_code','work_held','next_step',
        'Another session holds a claim on this task: ask it to hand the claim over, or wait until it expires.');
    end if;
    select o.* into v_other from whimwren_private.task_occupancies_v1 o
      where o.user_id=v_user and o.task_id=v_named and o.ended_at is null;
    if v_other.id is not null then
      if v_other.binding_id=p_binding.id and v_other.session_ref=v_session then
        return whimwren_private.work_next_answer_v1(v_other,'assigned',p_token_hash);
      end if;
      if not v_owner_named then
        return v_refused||jsonb_build_object('error_code','work_held',
          'holder',jsonb_strip_nulls(jsonb_build_object('label',v_other.holder_label,
            'session_title',v_other.holder_session_title,'expires_at',v_other.expires_at)),
          'next_step','Another session holds this task. Only when the Owner named it for this session, send owner_named: true.');
      end if;
    end if;
  else
    select o.* into v_row from whimwren_private.task_occupancies_v1 o
      where o.user_id=v_user and o.binding_id=p_binding.id and o.session_ref=v_session and o.project_id=p_project
        and o.ended_at is null and o.confirmed_at is null
      order by o.issued_at,o.id limit 1;
    if v_row.id is not null then return whimwren_private.work_next_answer_v1(v_row,'unconfirmed',p_token_hash); end if;
  end if;

  if (select count(*) from whimwren_private.task_occupancies_v1 o
      where o.user_id=v_user and o.binding_id=p_binding.id and o.ended_at is null)>=60 then
    return v_refused||jsonb_build_object('error_code','occupancy_limit',
      'next_step','This connection already holds 60 tasks: release some with release_occupancy_id.');
  end if;

  if v_named is null then
    -- Three tasks in progress per session: one whose pull request waits to merge, or that waits, does not count.
    if (select count(*) from whimwren_private.task_occupancies_v1 o
        left join whimwren_private.board_states_v1(v_user,p_project,v_session) s on s.id=o.task_id
        where o.user_id=v_user and o.binding_id=p_binding.id and o.session_ref=v_session and o.ended_at is null
          and o.confirmed_at is not null and (o.project_id<>p_project or s.state='in_progress'))<3 then
      select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s
        where s.state='todo'
        order by s.eff_priority desc,(s.kind not in ('fix_pr','close_out')),s.eff_section,s.eff_level,
          s.holds_others desc,s.created_at,s.id limit 1;
    else
      v_full:=true;
    end if;
    if v_task is null or v_task.id is null then
      return jsonb_build_object('status','ok','outcome','none',
        'reason',case when v_full then 'session_limit' else 'nothing_todo' end,
        'counts',(with stated as materialized (select s.state from
            whimwren_private.board_states_v1(v_user,p_project,v_session) s)
          select jsonb_object_agg(k.state,(select count(*) from stated s where s.state=k.state))
          from unnest(array['todo','in_progress','merging','waiting_owner','waiting_dependency','paused','completed'])
            k(state)),
        'next_step',case when v_full
          then 'This session already has 3 tasks in progress: finish or release one first.'
          else 'Nothing is free to take now. whimwren_board_read shows what waits and why.' end);
    end if;
  end if;

  if v_other.id is not null then
    update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),end_reason='transferred'
      where o.id=v_other.id;
    insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values(v_user,p_binding.id,'project:'||p_project::text,'task_occupancy_transfer','task_occupancy',v_other.id::text,1,
        jsonb_build_object('task_id',v_other.task_id,'from_binding_id',v_other.binding_id,
          'from_session_ref',v_other.session_ref,'owner_named',true));
    -- The kind of a task that was held before is worked out again after the transfer.
    select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s where s.id=v_named;
  end if;

  -- A session that already claimed the task has nothing left to confirm.
  select max(c.expires_at) into v_claim_until from whimwren_private.work_claims_v1 c
    where c.user_id=v_user and c.task_id=v_task.id and c.holder_binding_id=p_binding.id and c.holder_session_ref=v_session
      and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp();
  insert into whimwren_private.task_occupancies_v1(user_id,task_id,project_id,binding_id,session_ref,holder_label,
      holder_client,holder_session_title,kind,idempotency_key,request_hash,confirm_by,confirmed_at,expires_at)
    values(v_user,v_task.id,p_project,p_binding.id,v_session,coalesce(p_input->>'holder_label',p_binding.agent_name),
      p_input->>'holder_client',p_input->>'holder_session_title',v_task.kind,v_key,v_hash,
      case when v_claim_until is null then pg_catalog.clock_timestamp()+interval '300 seconds' end,
      case when v_claim_until is not null then pg_catalog.clock_timestamp() end,
      case when v_claim_until is null then pg_catalog.clock_timestamp()+interval '300 seconds'
        else greatest(v_claim_until,pg_catalog.clock_timestamp()+interval '7200 seconds') end)
    returning * into v_row;
  return whimwren_private.work_next_answer_v1(v_row,'assigned',p_token_hash);
end $$;

-- The door. The connection's own permissions decide: write access to that project; the owner is the connection's owner.
create function public.whimwren_work_next_v1(p_token_hash text,p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype; v_project uuid;
begin
  if jsonb_typeof(p_input) is distinct from 'object' or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or p_input->>'project_id' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_project:=(p_input->>'project_id')::uuid;
  b:=whimwren_private.resolve_binding(p_token_hash,'context:write','project:'||v_project::text);
  return whimwren_private.work_next_v1(b,v_project,p_input,p_token_hash);
end $$;

revoke all on function whimwren_private.board_live_v1(uuid,uuid),
  whimwren_private.task_occupancies_live_v1(uuid),
  whimwren_private.board_lines_v1(uuid),
  whimwren_private.board_states_v1(uuid,uuid,text),
  whimwren_private.task_occupancy_renew_v1(uuid,uuid,text,uuid),
  whimwren_private.task_occupancy_board_read_v1(uuid,uuid,uuid,jsonb),
  whimwren_private.task_close_open_occupancy_v1(uuid,uuid,jsonb,jsonb),
  whimwren_private.task_occupancy_mutated_v1(uuid,uuid,jsonb,jsonb),
  whimwren_private.task_occupancy_claim_trigger_v1(),
  whimwren_private.task_occupancy_task_trigger_v1(),
  whimwren_private.task_occupancy_request_trigger_v1(),
  whimwren_private.work_next_rules_v1(text,uuid),
  whimwren_private.work_next_answer_v1(whimwren_private.task_occupancies_v1,text,text),
  whimwren_private.work_next_v1(public.whimwren_agent_bindings,uuid,jsonb,text)
  from public,anon,authenticated,service_role;
revoke all on function public.whimwren_work_next_v1(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.whimwren_work_next_v1(text,jsonb) to clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_work_next_v1(text,jsonb) to whimwren_worker_gateway; end if;
end $grant$;

do $patch$
declare v_def text; v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'work_next_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_work_next' then return public.whimwren_work_next_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
notify pgrst,'reload schema';
