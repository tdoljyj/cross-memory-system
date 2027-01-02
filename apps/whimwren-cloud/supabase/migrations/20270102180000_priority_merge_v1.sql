-- Priority merge, step 1 segment 1 (plan v13; task 5d8b72fa). Installs dormant:
-- while priority_merge_flag_v1.live is false every path behaves as before.
-- The board decides the order: a custom board's hand-placed rows come first and
-- everything else follows the default board. Also who set each tier and level,
-- and the write rules of plan section 6. Segment 3 turns it on.

set local lock_timeout='5s';

create table whimwren_private.priority_merge_flag_v1 (
  singleton boolean primary key default true check (singleton),
  live boolean not null default false,
  switched_at timestamptz
);
insert into whimwren_private.priority_merge_flag_v1 default values;

-- What a custom board changes about the default one. Absent rows mean the
-- defaults; only the Owner's web page writes these (segment 2).
create table whimwren_private.project_board_rule_v1 (
  project_id uuid primary key references public.whimwren_projects(id) on delete cascade,
  ordering text not null default 'rows' check (ordering in ('rows','default')),
  dispatch_unplaced boolean not null default true,
  updated_at timestamptz not null default now()
);
create table whimwren_private.project_board_column_v1 (
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  section_key text not null,
  kind text not null check (kind in ('text','tasks')),
  dispatched boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (project_id,section_key)
);
alter table whimwren_private.project_board_rule_v1 enable row level security;
alter table whimwren_private.project_board_column_v1 enable row level security;

-- Who set each Task's tier and level. Agents have no way to write this table.
create table whimwren_private.priority_source_v1 (
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.whimwren_memories(id) on delete cascade deferrable initially deferred,
  field text not null check (field in ('board_lane','board_level')),
  value text not null,
  source text not null check (source in ('server_default','agent_create','agent','owner','migrated')),
  used integer not null default 0,
  words text,
  reason text,
  binding_id uuid,
  receipt_id uuid,
  set_at timestamptz not null default now(),
  primary key (task_id,field)
);

-- Changes to tier, level, prerequisites and waits, for the Owner's one-step undo.
create table whimwren_private.priority_change_v1 (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  task_id uuid not null references public.whimwren_memories(id) on delete cascade deferrable initially deferred,
  field text not null check (field in ('board_lane','board_level','depends_on','board_waiting')),
  old_value jsonb,
  new_value jsonb,
  actor text not null check (actor in ('owner','agent')),
  binding_id uuid,
  words text,
  reason text,
  receipt_id uuid,
  created_at timestamptz not null default now(),
  undo_of bigint,
  undone_at timestamptz
);
create index priority_change_v1_owner on whimwren_private.priority_change_v1(user_id,id desc);

-- "还有剩余": a pull request is merged but the Task is not finished.
create table whimwren_private.task_remaining_v1 (
  task_id uuid primary key references public.whimwren_memories(id) on delete cascade deferrable initially deferred,
  user_id uuid not null references auth.users(id) on delete cascade,
  note text not null,
  set_at timestamptz not null default clock_timestamp(),
  receipt_id uuid
);

alter table whimwren_private.priority_merge_flag_v1 enable row level security;
alter table whimwren_private.priority_source_v1 enable row level security;
alter table whimwren_private.priority_change_v1 enable row level security;
alter table whimwren_private.task_remaining_v1 enable row level security;
revoke all on table whimwren_private.priority_merge_flag_v1,whimwren_private.priority_source_v1,
  whimwren_private.priority_change_v1,whimwren_private.task_remaining_v1 from public,anon,authenticated,service_role;

alter table whimwren_private.work_claim_pr_task_bindings_v1 add column merged_at timestamptz;

create function whimwren_private.priority_pr_merged_at_v1() returns trigger
language plpgsql set search_path to '' as $fn$
begin
  if new.status='merged' and (tg_op='INSERT' or old.status is distinct from 'merged') then
    new.merged_at:=pg_catalog.clock_timestamp();
  end if;
  return new;
end $fn$;
create trigger priority_pr_merged_at_v1 before insert or update on whimwren_private.work_claim_pr_task_bindings_v1
  for each row execute function whimwren_private.priority_pr_merged_at_v1();

create function whimwren_private.priority_merge_live_v1() returns boolean
language sql stable set search_path to '' as $fn$
  select coalesce((select f.live from whimwren_private.priority_merge_flag_v1 f),false)
$fn$;

create function whimwren_private.priority_plan_v1(p_owner uuid, p_project uuid) returns boolean
language sql stable set search_path to '' as $fn$
  select whimwren_private.priority_merge_live_v1()
$fn$;

create function whimwren_private.priority_task_plan_v1(p_owner uuid, p_task_project uuid) returns boolean
language sql stable set search_path to '' as $fn$
  select whimwren_private.priority_plan_v1(p_owner,coalesce(
    (select v.effective_project_id from public.whimwren_project_resolution_v2 v
      where v.user_id=p_owner and v.source_project_id=p_task_project),p_task_project))
$fn$;

-- The rows of the task columns of the custom boards, by the ids in their 编号 cell.
create function whimwren_private.priority_rows_v1(p_owner uuid)
returns table(project_id uuid, short_id text, section_key text, column_position integer, line_no bigint, item bigint, dispatched boolean)
language sql stable set search_path to '' as $fn$
  with columns as (
    select s.project_id,s.section_key,s.position,s.body,coalesce(c.dispatched,s.section_key='queue') as dispatched
    from whimwren_private.project_boards_v1 b
    join whimwren_private.project_board_sections_v1 s on s.project_id=b.project_id
    left join whimwren_private.project_board_column_v1 c on c.project_id=s.project_id and c.section_key=s.section_key
    left join whimwren_private.project_board_rule_v1 r on r.project_id=b.project_id
    where b.user_id=p_owner and b.view_kind='sections' and coalesce(r.ordering,'rows')='rows'
      and coalesce(c.kind,case when s.section_key in ('queue','later','tool_backlog') then 'tasks' else 'text' end)='tasks'
  ), lines as (
    select c.project_id,c.section_key,c.position,c.dispatched,l.n,
      string_to_array(replace(btrim(l.line),chr(92)||'|',' '),'|') as cell,
      l.n-row_number() over (partition by c.project_id,c.section_key order by l.n) as block
    from columns c cross join lateral unnest(string_to_array(c.body,E'\n')) with ordinality l(line,n)
    where btrim(l.line) like '|%'
  ), heads as (
    select x.project_id,x.section_key,x.block,x.n,h.i from lines x cross join lateral unnest(x.cell) with ordinality h(v,i)
    where btrim(h.v) in ('编号','任务号')
  )
  select x.project_id,m.short[1],x.section_key,x.position,x.n,m.k,x.dispatched
  from lines x
  cross join lateral (select h.i from heads h where h.project_id=x.project_id and h.section_key=x.section_key and h.block=x.block and h.n<x.n
    order by h.n desc limit 1) h
  cross join lateral regexp_matches(x.cell[h.i],'(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') with ordinality m(short,k)
$fn$;

create function whimwren_private.priority_remaining_active_v1(p_owner uuid, p_task uuid) returns boolean
language sql stable set search_path to '' as $fn$
  select exists(select 1 from whimwren_private.task_remaining_v1 r where r.task_id=p_task and r.user_id=p_owner
    and not exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 x where x.user_id=p_owner
      and x.task_id=p_task and x.status='merged' and x.merged_at>r.set_at))
$fn$;

-- The write rules (plan section 6). Applies to Task rows that follow the plan.
create function whimwren_private.priority_merge_write_v1() returns trigger
language plpgsql security definer set search_path to '' as $fn$
declare
  v_new jsonb; v_old jsonb; v_out jsonb; v_in boolean; v_was boolean:=false; v_active boolean;
  v_binding uuid; v_owner boolean; v_words text; v_reason text; v_field text; v_val text; v_prev text;
  v_source text; v_used integer; v_hashed boolean:=false; v_new_deps jsonb; v_old_deps jsonb; v_actor text;
  v_prov whimwren_private.priority_source_v1;
begin
  if new.record_type is distinct from 'task' or not whimwren_private.priority_merge_live_v1()
    or coalesce(pg_catalog.current_setting('whimwren.priority_system',true),'')='on' then return new; end if;
  v_active:=whimwren_private.task_lifecycle_v1(new.lifecycle_status,new.status)='active';
  v_in:=v_active and whimwren_private.priority_task_plan_v1(new.user_id,new.project_id);
  if tg_op='UPDATE' then
    v_was:=whimwren_private.task_lifecycle_v1(old.lifecycle_status,old.status)='active'
      and whimwren_private.priority_task_plan_v1(new.user_id,old.project_id);
    v_old:=case when jsonb_typeof(old.type_fields)='object' then old.type_fields else '{}'::jsonb end;
    v_old_deps:=coalesce(old.relations->'depends_on','[]'::jsonb);
  else
    v_old:='{}'::jsonb; v_old_deps:='[]'::jsonb;
  end if;
  if not v_in and not (v_was and v_active) then return new; end if;

  v_new:=case when jsonb_typeof(new.type_fields)='object' then new.type_fields else '{}'::jsonb end;
  v_new_deps:=coalesce(new.relations->'depends_on','[]'::jsonb);
  if v_new ? 'board_priority_words' then
    v_words:=nullif(btrim(v_new->'board_priority_words'->>'words'),'');
    if v_words is null then raise exception 'priority_words_invalid' using errcode='22023'; end if;
  end if;
  v_reason:=nullif(btrim(v_new->>'board_priority_reason'),'');
  select r.binding_id into v_binding from public.whimwren_audit_receipts r where r.id=new.receipt_id and r.user_id=new.user_id;
  v_owner:=v_binding is null;
  v_actor:=case when v_owner then 'owner' else 'agent' end;

  if not v_in then
    -- Leaving the plan: a P0 or a value the Owner set goes only with the Owner's words.
    if not v_owner and v_words is null and (v_old->>'board_level'='P0' or v_new->>'board_level'='P0'
      or exists(select 1 from whimwren_private.priority_source_v1 s where s.task_id=new.id and s.source='owner')) then
      raise exception 'priority_move_requires_owner_words' using errcode='22023';
    end if;
    new.type_fields:=v_new-'board_priority_words'-'board_priority_reason';
    return new;
  end if;

  if tg_op='INSERT' then
    v_hashed:=new.content_hash is not distinct from whimwren_private.m1_record_content_hash(new.record_type,
      new.canonical_scope,new.lifecycle_status,new.title,new.content,new.type_fields,new.relations,new.source_refs,
      new.source_unavailable_reason,new.authority,new.observed_at,new.closed_at,new.confidence,new.confidence_reason);
  end if;

  if v_new->>'execution_bucket'='blocked' and (tg_op='INSERT' or v_old->>'execution_bucket' is distinct from 'blocked')
    and jsonb_typeof(v_new->'board_waiting') is distinct from 'object'
    and (jsonb_typeof(v_new_deps)<>'array' or v_new_deps='[]'::jsonb) then
    raise exception 'blocked_reason_required' using errcode='22023';
  end if;

  v_out:=v_new-'board_priority_words'-'board_priority_reason';
  foreach v_field in array array['board_lane','board_level'] loop
    v_val:=v_new->>v_field; v_prev:=v_old->>v_field; v_source:=null; v_used:=0;
    v_prov:=null;
    select s.* into v_prov from whimwren_private.priority_source_v1 s where s.task_id=new.id and s.field=v_field for update;
    if tg_op='UPDATE' and v_was then
      if v_val is not distinct from v_prev then continue; end if;
      if v_val is null then raise exception 'priority_field_removed' using errcode='22023'; end if;
    else
      -- A new Task, or one entering the plan (reopened or moved in).
      if v_prov.task_id is not null then
        if v_val is null or v_val=v_prov.value then
          v_out:=v_out||jsonb_build_object(v_field,v_prov.value);
          continue;
        end if;
        v_prev:=v_prov.value;
      elsif v_val is null then
        v_val:=case when v_field='board_level' then 'P2'
          when v_new->>'execution_bucket'='now' then 'queue' else 'later' end;
        v_source:='server_default';
      else
        if v_field='board_level' and v_val='P0' and not v_owner and v_words is null then
          raise exception 'priority_p0_requires_owner_words' using errcode='22023';
        end if;
        v_source:=case when v_owner or v_words is not null then 'owner' else 'agent_create' end;
      end if;
    end if;
    if v_source is null then
      -- A change to a value that already stands.
      if v_owner or v_words is not null then v_source:='owner';
      elsif v_field='board_level' and 'P0' in (coalesce(v_val,''),coalesce(v_prev,'')) then
        raise exception 'priority_p0_requires_owner_words' using errcode='22023';
      elsif v_prov.source='server_default' and v_prov.used=0 then
        if v_reason is null then raise exception 'priority_reason_required' using errcode='22023'; end if;
        v_source:='agent'; v_used:=1;
      else raise exception 'priority_locked' using errcode='22023';
      end if;
      insert into whimwren_private.priority_change_v1(user_id,task_id,field,old_value,new_value,actor,binding_id,words,reason,receipt_id)
        values(new.user_id,new.id,v_field,to_jsonb(v_prev),to_jsonb(v_val),v_actor,v_binding,v_words,v_reason,new.receipt_id);
    end if;
    v_out:=v_out||jsonb_build_object(v_field,v_val);
    insert into whimwren_private.priority_source_v1(user_id,task_id,field,value,source,used,words,reason,binding_id,receipt_id)
      values(new.user_id,new.id,v_field,v_val,v_source,v_used,v_words,v_reason,v_binding,new.receipt_id)
      on conflict (task_id,field) do update set value=excluded.value,source=excluded.source,used=excluded.used,
        words=excluded.words,reason=excluded.reason,binding_id=excluded.binding_id,receipt_id=excluded.receipt_id,
        set_at=now();
  end loop;

  if tg_op='UPDATE' and v_was then
    -- Prerequisites and waits are facts: an agent says why when they move a P0 or P1 task's line.
    if v_new_deps is distinct from v_old_deps then
      if not v_owner and v_words is null and v_reason is null and v_out->>'board_level' in ('P0','P1')
        and jsonb_typeof(v_new_deps)='array'
        and exists(select 1 from jsonb_array_elements(v_new_deps) e(ref) where not v_old_deps @> jsonb_build_array(e.ref)) then
        raise exception 'priority_dependency_reason_required' using errcode='22023';
      end if;
      insert into whimwren_private.priority_change_v1(user_id,task_id,field,old_value,new_value,actor,binding_id,words,reason,receipt_id)
        values(new.user_id,new.id,'depends_on',v_old_deps,v_new_deps,v_actor,v_binding,v_words,v_reason,new.receipt_id);
    end if;
    if v_out->'board_waiting' is distinct from v_old->'board_waiting' then
      insert into whimwren_private.priority_change_v1(user_id,task_id,field,old_value,new_value,actor,binding_id,words,reason,receipt_id)
        values(new.user_id,new.id,'board_waiting',v_old->'board_waiting',v_out->'board_waiting',v_actor,v_binding,v_words,
          coalesce(v_reason,v_out->'board_waiting'->>'note'),new.receipt_id);
    end if;
  end if;

  if v_out->'board_remaining' is distinct from v_old->'board_remaining' then
    if coalesce(jsonb_typeof(v_out->'board_remaining'),'null')='null' then
      delete from whimwren_private.task_remaining_v1 r where r.task_id=new.id;
    elsif jsonb_typeof(v_out->'board_remaining')='object'
      and nullif(btrim(v_out->'board_remaining'->>'note'),'') is not null
      and (v_out->'board_remaining')-'note'='{}'::jsonb then
      insert into whimwren_private.task_remaining_v1(task_id,user_id,note,receipt_id)
        values(new.id,new.user_id,v_out->'board_remaining'->>'note',new.receipt_id)
        on conflict (task_id) do update set note=excluded.note,set_at=pg_catalog.clock_timestamp(),receipt_id=excluded.receipt_id;
    else
      raise exception 'board_remaining_invalid' using errcode='22023';
    end if;
  end if;

  new.type_fields:=v_out;
  if v_hashed then
    new.content_hash:=whimwren_private.m1_record_content_hash(new.record_type,new.canonical_scope,new.lifecycle_status,
      new.title,new.content,new.type_fields,new.relations,new.source_refs,new.source_unavailable_reason,new.authority,
      new.observed_at,new.closed_at,new.confidence,new.confidence_reason);
  end if;
  return new;
end $fn$;
create trigger priority_merge_write_v1 before insert or update on public.whimwren_memories
  for each row execute function whimwren_private.priority_merge_write_v1();

create function whimwren_private.priority_guidance_v1(p_result jsonb) returns jsonb
language sql immutable set search_path to '' as $fn$
  select p_result||coalesce((select jsonb_build_object('next_step','Nothing was written. '||g.text)
    from (values
      ('priority_p0_requires_owner_words','P0 is set or removed only when the Owner says so: send mutation.type_fields.board_priority_words {"words": the Owner''s exact words} in the same write.'),
      ('priority_locked','This tier or level is locked. It changes only when the Owner says so: send board_priority_words {"words": their exact words} in type_fields.'),
      ('priority_reason_required','This default may be changed once: send board_priority_reason (one sentence) in type_fields with the new value.'),
      ('priority_field_removed','board_lane and board_level cannot be removed or wiped by a replace: send the present value back.'),
      ('priority_words_invalid','board_priority_words is {"words": text}.'),
      ('priority_move_requires_owner_words','Moving a P0 task, or one whose tier or level the Owner set, to a project outside the shared order needs board_priority_words {"words": their exact words}.'),
      ('priority_dependency_reason_required','Adding a prerequisite to a P0 or P1 task needs board_priority_reason in type_fields.'),
      ('blocked_reason_required','execution_bucket blocked needs its reason: send board_waiting {"on": "owner" or "external", "note": text} or relations.depends_on.'),
      ('board_remaining_invalid','board_remaining is {"note": what is left} or null.')
    ) g(code,text) where g.code=p_result->>'error_code'),'{}'::jsonb)
$fn$;

-- The one order (plan section 5). Every surface sorts by rank.
create function whimwren_private.priority_order_v1(p_owner uuid, p_session text default null)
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

-- The Owner's one-step undo of a tier, level, prerequisite or wait change.
create function public.whimwren_priority_undo_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path to '' as $fn$
declare v_owner uuid:=whimwren_private.authorization_owner_v12(); v_change whimwren_private.priority_change_v1;
  v_task public.whimwren_memories; v_now jsonb; v_answer jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object' or coalesce(p_input->>'change_id','') !~ '^[0-9]{1,18}$'
    or p_input-'change_id'<>'{}'::jsonb then raise exception 'priority_undo_input_invalid' using errcode='22023'; end if;
  perform whimwren_private.currentness_user_lock(v_owner);
  select c.* into v_change from whimwren_private.priority_change_v1 c
    where c.id=(p_input->>'change_id')::bigint and c.user_id=v_owner for update;
  if v_change.id is null then return jsonb_build_object('status','rejected','error_code','priority_change_not_found'); end if;
  if v_change.undone_at is not null then return jsonb_build_object('status','ok','outcome','already_undone'); end if;
  select m.* into v_task from public.whimwren_memories m where m.id=v_change.task_id and m.user_id=v_owner;
  v_now:=case when v_change.field='depends_on' then coalesce(v_task.relations->'depends_on','[]'::jsonb)
    else v_task.type_fields->v_change.field end;
  if v_now is distinct from v_change.new_value or whimwren_private.task_lifecycle_v1(v_task.lifecycle_status,v_task.status)<>'active'
    or (v_change.field in ('board_lane','board_level') and v_change.old_value is null) then
    return jsonb_build_object('status','rejected','error_code','priority_undo_stale');
  end if;
  v_answer:=whimwren_private.task_board_switch_write_v1(v_owner,v_task.id,
    case when v_change.field='depends_on' then '{}'::jsonb
      else jsonb_build_object(v_change.field,v_change.old_value) end,
    case when v_change.field='depends_on' then v_change.old_value end);
  if v_answer->>'status' is distinct from 'committed' then
    return jsonb_build_object('status','rejected','error_code',coalesce(v_answer->>'error_code','priority_undo_failed'));
  end if;
  update whimwren_private.priority_change_v1 set undone_at=pg_catalog.clock_timestamp() where id=v_change.id;
  update whimwren_private.priority_change_v1 set undo_of=v_change.id
    where id=(select max(c.id) from whimwren_private.priority_change_v1 c
      where c.task_id=v_task.id and c.field=v_change.field and c.id>v_change.id);
  return jsonb_build_object('status','ok','outcome','undone','task_id',v_task.id,'field',v_change.field);
end $fn$;

-- Entering the plan in bulk (project merge now, the switch later): keep what a record holds, fill the rest.
create function whimwren_private.priority_enter_plan_v1(p_owner uuid, p_task uuid, p_fill_source text)
returns table(field text, value text, needs_owner boolean)
language sql stable set search_path to '' as $fn$
  with task as (
    select m.type_fields as tf from public.whimwren_memories m where m.id=p_task and m.user_id=p_owner
  )
  select f.field,coalesce(t.tf->>f.field,s.value,case when f.field='board_level' then 'P2'
      when t.tf->>'execution_bucket'='now' then 'queue' else 'later' end),
    case when s.task_id is null then f.field='board_level' and t.tf->>f.field='P0'
      else t.tf->>f.field is not null and t.tf->>f.field<>s.value
        and (f.field='board_level' and 'P0' in (t.tf->>f.field,s.value)
          or not (s.source='server_default' and s.used=0)) end is true
  from task t cross join (values ('board_lane'),('board_level')) f(field)
  left join whimwren_private.priority_source_v1 s on s.task_id=p_task and s.field=f.field
$fn$;

-- The unfinished tasks a project merge would bring into the shared order.
create function whimwren_private.priority_merge_tasks_v1(p_owner uuid, p_source uuid)
returns table(task_id uuid, title text)
language sql stable set search_path to '' as $fn$
  select m.id,m.title from public.whimwren_memories m
  where m.user_id=p_owner and m.record_type='task' and m.archived_at is null and m.merged_into_record_id is null
    and whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)='active'
    and (m.project_id=p_source or m.project_id in (select v.source_project_id from public.whimwren_project_resolution_v2 v
      where v.user_id=p_owner and v.effective_project_id=p_source))
$fn$;

-- What the Owner has to confirm before that merge, with the values the tasks will carry.
create function whimwren_private.priority_merge_preview_v1(p_owner uuid, p_source uuid, p_target uuid) returns jsonb
language sql stable set search_path to '' as $fn$
  select case when whimwren_private.priority_plan_v1(p_owner,p_target) then
    coalesce((select jsonb_agg(jsonb_build_object('task_id',t.task_id,'field',e.field,'value',e.value,'title',t.title)
        order by t.task_id,e.field)
      from whimwren_private.priority_merge_tasks_v1(p_owner,p_source) t
      cross join lateral whimwren_private.priority_enter_plan_v1(p_owner,t.task_id,'agent_create') e
      where e.needs_owner),'[]'::jsonb)
    else '[]'::jsonb end
$fn$;

create function whimwren_private.priority_merge_apply_v1(p_owner uuid, p_binding uuid, p_input jsonb,
  p_receipt uuid, p_source uuid, p_target uuid) returns void
language plpgsql security definer set search_path to '' as $fn$
declare v_needed jsonb; v_given jsonb; t record; e record; v_task public.whimwren_memories; v_fields jsonb; v_prov boolean;
begin
  if not whimwren_private.priority_plan_v1(p_owner,p_target) then return; end if;
  select coalesce(jsonb_agg(x.value-'title' order by x.value->>'task_id',x.value->>'field'),'[]'::jsonb) into v_needed
    from jsonb_array_elements(whimwren_private.priority_merge_preview_v1(p_owner,p_source,p_target)) x;
  select coalesce(jsonb_agg(x.value-'title' order by x.value->>'task_id',x.value->>'field'),'[]'::jsonb) into v_given
    from jsonb_array_elements(case when jsonb_typeof(p_input->'priority_confirmed')='array'
      then p_input->'priority_confirmed' else '[]'::jsonb end) x;
  if v_needed<>v_given then raise exception 'merge_priority_confirmation_required' using errcode='22023'; end if;
  perform pg_catalog.set_config('whimwren.priority_system','on',true);
  for t in select * from whimwren_private.priority_merge_tasks_v1(p_owner,p_source) loop
    select m.* into v_task from public.whimwren_memories m where m.id=t.task_id for update;
    v_fields:=coalesce(v_task.type_fields,'{}'::jsonb);
    for e in select * from whimwren_private.priority_enter_plan_v1(p_owner,t.task_id,'agent_create') loop
      v_prov:=exists(select 1 from whimwren_private.priority_source_v1 s where s.task_id=t.task_id and s.field=e.field);
      insert into whimwren_private.priority_source_v1(user_id,task_id,field,value,source,used,words,reason,binding_id,receipt_id)
        values(p_owner,t.task_id,e.field,e.value,
          case when e.needs_owner then 'owner' when v_fields->>e.field is null then 'server_default' else 'agent_create' end,
          0,case when e.needs_owner then '并入项目时本人确认' end,'project_merge',p_binding,p_receipt)
        on conflict (task_id,field) do update set value=excluded.value,
          source=case when e.needs_owner then 'owner' else priority_source_v1.source end,
          used=case when e.needs_owner or priority_source_v1.value=excluded.value then priority_source_v1.used else 1 end,
          words=coalesce(excluded.words,priority_source_v1.words),receipt_id=excluded.receipt_id,set_at=now()
        where e.needs_owner or priority_source_v1.value<>excluded.value;
      v_fields:=v_fields||jsonb_build_object(e.field,e.value);
    end loop;
    if v_fields is distinct from v_task.type_fields then
      perform whimwren_private.priority_write_fields_v1(t.task_id,v_fields,p_receipt);
    end if;
  end loop;
  perform pg_catalog.set_config('whimwren.priority_system','',true);
end $fn$;

create function whimwren_private.priority_write_fields_v1(p_task uuid, p_fields jsonb, p_receipt uuid) returns void
language plpgsql set search_path to '' as $fn$
begin
  update public.whimwren_memories set type_fields=p_fields,updated_at=now(),version=version+1,
    receipt_id=coalesce(p_receipt,receipt_id) where id=p_task;
  update public.whimwren_memories set content_hash=whimwren_private.m1_record_content_hash(
    record_type,canonical_scope,lifecycle_status,title,content,type_fields,relations,source_refs,source_unavailable_reason,
    authority,observed_at,closed_at,confidence,confidence_reason) where id=p_task;
end $fn$;

-- Switching a custom board over: recorded values outlive the old board's text, the rest are recorded as migrated.
create function whimwren_private.priority_fill_project_v1(p_owner uuid, p_project uuid) returns void
language plpgsql security definer set search_path to '' as $fn$
declare t record; v_fields jsonb; v_old jsonb; v_field text; v_val text;
begin
  if not whimwren_private.priority_merge_live_v1() then return; end if;
  perform pg_catalog.set_config('whimwren.priority_system','on',true);
  for t in select * from whimwren_private.priority_merge_tasks_v1(p_owner,p_project) loop
    select coalesce(m.type_fields,'{}'::jsonb) into v_old from public.whimwren_memories m where m.id=t.task_id for update;
    v_fields:=v_old;
    foreach v_field in array array['board_lane','board_level'] loop
      select s.value into v_val from whimwren_private.priority_source_v1 s where s.task_id=t.task_id and s.field=v_field;
      if v_val is null then
        v_val:=coalesce(v_old->>v_field,case when v_field='board_level' then 'P2'
          when v_old->>'execution_bucket'='now' then 'queue' else 'later' end);
        insert into whimwren_private.priority_source_v1(user_id,task_id,field,value,source)
          values(p_owner,t.task_id,v_field,v_val,'migrated');
      end if;
      v_fields:=v_fields||jsonb_build_object(v_field,v_val);
    end loop;
    if v_fields<>v_old then perform whimwren_private.priority_write_fields_v1(t.task_id,v_fields,null); end if;
  end loop;
  perform pg_catalog.set_config('whimwren.priority_system','',true);
end $fn$;

-- A project on the shared order counts as switched, without a row in the switch table.
create or replace function whimwren_private.board_live_v1(p_owner uuid, p_project uuid) returns boolean
language sql stable set search_path to '' as $function$
  select exists(select 1 from whimwren_private.task_board_policy_v1 s
    where s.project_id=p_project and s.user_id=p_owner and s.live)
    or (p_project is not null and whimwren_private.priority_plan_v1(p_owner,p_project))
$function$;

-- The Task that resume names as current is the top of the one order.
create or replace function whimwren_private.now_ranking_v1(p_user_id uuid, p_scope text) returns uuid[]
language sql stable set search_path to '' as $function$
  select case when whimwren_private.priority_plan_v1(p_user_id,
      case when p_scope ~ '^project:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then substr(p_scope,9)::uuid end) then
    coalesce((select array[o.id] from whimwren_private.priority_order_v1(p_user_id) o
      join public.whimwren_memories m on m.id=o.id and m.user_id=p_user_id
      where m.canonical_scope=p_scope and o.dispatch_rank is not null and o.state='todo'
      order by o.dispatch_rank limit 1),'{}'::uuid[])
  else
    (select coalesce(array_agg(m.id order by m.updated_at desc,m.id),'{}'::uuid[])
    from public.whimwren_memories m
    where m.user_id=p_user_id and m.canonical_scope=p_scope
      and m.record_type='task' and m.type_fields->>'execution_bucket'='now'
      and whimwren_private.record_currentness_fence(p_user_id,m.id,null::text[])='CURRENT')
  end
$function$;

create function whimwren_private.priority_patch_v1(p_fn regprocedure, p_old text, p_new text, p_count integer)
returns void language plpgsql set search_path to '' as $patch$
declare v_def text:=replace(pg_catalog.pg_get_functiondef(p_fn),E'\r\n',E'\n'); v_old text:=replace(p_old,E'\r\n',E'\n');
begin
  if (length(v_def)-length(replace(v_def,v_old,'')))/length(v_old)<>p_count then
    raise exception 'priority_merge_patch_anchor: % (%)',p_fn,left(v_old,60);
  end if;
  execute replace(v_def,v_old,replace(p_new,E'\r\n',E'\n'));
end $patch$;
select whimwren_private.priority_patch_v1('whimwren_private.project_board_tasks_v1(uuid,uuid[])'::regprocedure,
$o$r.effective_project_id=any(p_projects)
$o$,
$n$(r.effective_project_id=any(p_projects) or (r.effective_project_id is null
      and array_position(p_projects,null::uuid) is not null and whimwren_private.priority_merge_live_v1()))
$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$select whimwren_private.board_live_v1(p_owner,p_project) as live$o$,
$n$select whimwren_private.board_live_v1(p_owner,p_project)
      or (p_project is null and whimwren_private.priority_merge_live_v1()) as live,
      whimwren_private.priority_plan_v1(p_owner,p_project) as plan$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$where cardinality(l.cell)=8
    order by t.id,l.section_rank,l.n)$o$,
$n$where cardinality(l.cell)=8 and not (select w.live from switched w)
    order by t.id,l.section_rank,l.n)$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$        then 'waiting_dependency'
      else 'todo' end,$o$,
$n$        then 'waiting_dependency'
      when w.plan and t.type_fields->>'execution_bucket'='blocked' and t.depends_on='[]'::jsonb
        and jsonb_typeof(t.type_fields->'board_waiting') is distinct from 'object' then 'waiting_dependency'
      else 'todo' end,$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)'::regprocedure,
$o$and x.task_id=t.id and x.status='merged') then 'close_out'$o$,
$n$and x.task_id=t.id and x.status='merged')
        and not (w.plan and whimwren_private.priority_remaining_active_v1(p_owner,t.id)) then 'close_out'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$    select s.*,row_number() over (order by
      case s.state$o$,
$n$    select s.*,o.reason as why_order,row_number() over (order by o.rank,
      case s.state$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$    from stated s
  ), chosen as ($o$,
$n$    from stated s
    left join (select x.id,x.rank,x.reason from whimwren_private.priority_order_v1(p_owner,v_session) x
      where whimwren_private.priority_plan_v1(p_owner,p_project)) o on o.id=s.id
  ), chosen as ($n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.board_read_v1(uuid,uuid,jsonb)'::regprocedure,
$o$'blocked_by',c.blocked_by))$o$,
$n$'blocked_by',c.blocked_by,'why_order',c.why_order))$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.work_next_v1(public.whimwren_agent_bindings,uuid,jsonb,text)'::regprocedure,
$o$      select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s
        where s.state='todo'
        order by $o$,
$n$      select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s
        left join (select x.id,x.hold,x.dispatch_rank from whimwren_private.priority_order_v1(v_user,v_session) x
          where whimwren_private.priority_plan_v1(v_user,p_project)) o on o.id=s.id
        where s.state='todo' and (o.id is null or o.dispatch_rank is not null)
        order by o.dispatch_rank,$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.work_next_answer_v1(whimwren_private.task_occupancies_v1,text,text)'::regprocedure,
$o$    'next_step',v_next);$o$,
$n$    'next_step',v_next)
    ||coalesce((select jsonb_build_object('why_order',x.reason)
      from whimwren_private.priority_order_v1(p_occupancy.user_id,p_occupancy.session_ref) x
      where x.id=p_occupancy.task_id
        and whimwren_private.priority_plan_v1(p_occupancy.user_id,p_occupancy.project_id)),'{}'::jsonb);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_recommendation_hold(jsonb,text)'::regprocedure,
$o$ IMMUTABLE$o$,
$n$ STABLE$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_recommendation_hold(jsonb,text)'::regprocedure,
$o$if v_bucket in ('later',$o$,
$n$if not whimwren_private.priority_merge_live_v1() and v_bucket in ('later',$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$  with source_candidates as ($o$,
$n$  with plan_order as materialized (
    select o.id,o.dispatch_rank as rank,o.state from whimwren_private.priority_order_v1(p_user_id) o
    where whimwren_private.priority_merge_live_v1()
  ), source_candidates as ($n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$    left join whimwren_private.mtpe_owner_focus f on f.user_id=p.user_id
$o$,
$n$    left join whimwren_private.mtpe_owner_focus f on f.user_id=p.user_id
    left join plan_order po on po.id=p.record_id
$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$(f.record_id=p.record_id) as owner_selected,$o$,
$n$(f.record_id=p.record_id) as owner_selected,
      po.rank as plan_rank,po.state as plan_state,$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$order by algorithm_priority desc,source_record_version desc,record_id limit 1$o$,
$n$order by plan_rank,algorithm_priority desc,source_record_version desc,record_id limit 1$n$,2);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$and effective_candidate_status='ACTIVE_READY' and recommendation_hold is null$o$,
$n$and effective_candidate_status='ACTIVE_READY' and recommendation_hold is null
      and coalesce(plan_state,'todo')='todo' and (plan_state is null or plan_rank is not null)$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_snapshot(uuid)'::regprocedure,
$o$select * from owner_focus where recommendation_hold is null$o$,
$n$select * from owner_focus where recommendation_hold is null
      and coalesce(plan_state,'todo') in ('todo','in_progress','merging')$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$order by total desc nulls last,updated_at desc,record_id)$o$,
$n$order by plan_rank,total desc nulls last,updated_at desc,record_id)$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$select m.id as record_id,m.updated_at,p.algorithm_priority as total,$o$,
$n$select m.id as record_id,m.updated_at,p.algorithm_priority as total,o.rank as plan_rank,$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$'custom',whimwren_private.custom_priority_view_v1(v_owner,m.id)) as row_data$o$,
$n$'custom',whimwren_private.custom_priority_view_v1(v_owner,m.id))
          ||case when o.reason is null then '{}'::jsonb else jsonb_build_object('why_order',o.reason) end as row_data$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$      left join public.whimwren_projects pr on pr.id=m.project_id and pr.user_id=m.user_id
$o$,
$n$      left join public.whimwren_projects pr on pr.id=m.project_id and pr.user_id=m.user_id
      left join (select x.id,x.rank,x.reason from whimwren_private.priority_order_v1(v_owner) x
        where whimwren_private.priority_merge_live_v1()) o on o.id=m.id
$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$order by p.algorithm_priority desc nulls last,m.updated_at desc,m.id limit 300) t;$o$,
$n$order by o.rank,p.algorithm_priority desc nulls last,m.updated_at desc,m.id limit 300) t;$n$,1);
select whimwren_private.priority_patch_v1('public.whimwren_priority_overview_v1(jsonb)'::regprocedure,
$o$'history',v_history);$o$,
$n$'history',v_history)
    ||case when whimwren_private.priority_merge_live_v1() then jsonb_build_object('priority_changes',
      coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'record_id',c.task_id,'title',m.title,'field',c.field,
          'old',c.old_value,'new',c.new_value,'actor',c.actor,'words',c.words,'reason',c.reason,
          'created_at',c.created_at,'undone_at',c.undone_at) order by c.id desc)
        from (select * from whimwren_private.priority_change_v1 x where x.user_id=v_owner order by x.id desc limit 50) c
        join public.whimwren_memories m on m.id=c.task_id),'[]'::jsonb)) else '{}'::jsonb end;$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.mtpe_sync_record(uuid)'::regprocedure,
$o$v_explicit-v_cost));$o$,
$n$v_explicit-v_cost));
  -- A Task in the shared order: level points plus the Owner's points, nothing else.
  if r.record_type='task' and whimwren_private.priority_task_plan_v1(r.user_id,r.project_id) then
    v_explicit:=(greatest(0,least(100,coalesce(r.priority,0)))*3+9)/10;
    v_score:=least(100,(case r.type_fields->>'board_level' when 'P0' then 45 when 'P1' then 35 when 'P3' then 10 else 22 end)
      +v_explicit);
  end if;$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)'::regprocedure,
$o$return whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result);$o$,
$n$return whimwren_private.priority_guidance_v1(
    whimwren_private.execution_intent_rejection_v1(p_user_id,p_binding_id,p_input,v_result));$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_v1(uuid,uuid,text,boolean,text)'::regprocedure,
$o$v_live:=whimwren_private.board_live_v1(p_owner,p_project);$o$,
$n$v_live:=exists(select 1 from whimwren_private.task_board_policy_v1 s
    where s.project_id=p_project and s.user_id=p_owner and s.live);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_to_new_v1(uuid,uuid,integer)'::regprocedure,
$o$on conflict (project_id) do update set user_id=excluded.user_id,live=true,updated_at=excluded.updated_at;$o$,
$n$on conflict (project_id) do update set user_id=excluded.user_id,live=true,updated_at=excluded.updated_at;
  perform whimwren_private.priority_fill_project_v1(p_owner,p_project);$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.task_board_switch_to_old_v1(uuid,uuid,integer)'::regprocedure,
$o$v_key:=case a.state->>'lane' when 'later'$o$,
$n$v_key:=case coalesce(a.state->>'lane',case when whimwren_private.priority_merge_live_v1() and exists(select 1 from public.whimwren_memories x
        where x.id=a.id::uuid and x.type_fields->>'execution_bucket' is distinct from 'now') then 'later' end) when 'later'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_owner_op_refusal_v1(public.whimwren_agent_bindings,jsonb)'::regprocedure,
$o$'suggested_request',v_suggested));
  end if;
  if p_input->'user_confirmed'$o$,
$n$'suggested_request',v_suggested,'priority_items',case when v_id is not null and v_target is not null then
        (select nullif(coalesce(jsonb_agg(x.value-'title'),'[]'::jsonb),'[]'::jsonb) from jsonb_array_elements(
          whimwren_private.priority_merge_preview_v1(p_binding.user_id,v_id::uuid,v_target::uuid)) x) end));
  end if;
  if p_input->'user_confirmed'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)'::regprocedure,
$o$  update public.whimwren_projects set lifecycle_status='merged'$o$,
$n$  perform whimwren_private.priority_merge_apply_v1(p_user_id,p_binding_id,p_input,p_receipt.id,p_source.id,v_target.id);
  update public.whimwren_projects set lifecycle_status='merged'$n$,1);
select whimwren_private.priority_patch_v1('whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb)'::regprocedure,
$o$if p_op='set_state' and p_input->>'state'='open' and whimwren_private.board_live_v1(p_user,p_project) then$o$,
$n$if p_op='set_state' and p_input->>'state'='open' and whimwren_private.board_live_v1(p_user,p_project)
    and not whimwren_private.priority_merge_live_v1() then$n$,1);
drop function whimwren_private.priority_patch_v1(regprocedure,text,text,integer);

-- New functions are not callable by clients.
do $acl$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_catalog.pg_proc p
    where p.pronamespace in ('whimwren_private'::regnamespace,'public'::regnamespace)
      and p.proname in ('priority_pr_merged_at_v1','priority_merge_live_v1','priority_plan_v1','priority_task_plan_v1','priority_rows_v1','priority_remaining_active_v1','priority_merge_write_v1','priority_guidance_v1','priority_order_v1','whimwren_priority_undo_v1','priority_enter_plan_v1','priority_merge_tasks_v1','priority_merge_preview_v1','priority_merge_apply_v1','priority_write_fields_v1','priority_fill_project_v1')
  loop execute format('revoke all on function %s from public,anon,authenticated,service_role',f); end loop;
end $acl$;
grant execute on function public.whimwren_priority_undo_v1(jsonb) to authenticated;

notify pgrst,'reload schema';
