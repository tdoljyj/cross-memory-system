-- Project overview and task board, first read-only version (Task 3f060b53,
-- plan PLAN-3f060b53-project-board-20261223). The signed-in Owner reads a card
-- per project and one board per project; the only write is a display setting
-- that keeps test projects in a collapsed group. No record is changed, and no
-- MCP tool or Worker route is added.
--
-- The three public functions are volatile: owner resolution reads the account
-- FOR SHARE, which a read-only (stable) call cannot.

create table whimwren_private.project_boards_v1 (
  project_id uuid primary key references public.whimwren_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  view_kind text not null default 'generic' check (view_kind in ('generic')),
  listing text not null default 'normal' check (listing in ('normal','test')),
  version integer not null default 1 check (version > 0),
  updated_at timestamptz not null default pg_catalog.clock_timestamp()
);
alter table whimwren_private.project_boards_v1 enable row level security;
revoke all on table whimwren_private.project_boards_v1 from public,anon,authenticated,service_role;

-- Current tasks of the given projects with their board column: the one scope
-- that both the card counts and the board columns read.
create function whimwren_private.project_board_tasks_v1(p_owner uuid,p_projects uuid[])
returns table(project_id uuid,id uuid,title text,priority integer,updated_at timestamptz,column_key text)
language sql stable set search_path='' as $$
  select r.effective_project_id,r.id,r.title,r.priority::integer,r.updated_at,
    case when life.status='completed' then 'completed'
      else case m.type_fields->>'execution_bucket' when 'now' then 'in_progress' when 'blocked' then 'blocked'
        when 'next' then 'next' when 'later' then 'later' else 'unsorted' end end
  from public.whimwren_records_v2 r
  join public.whimwren_memories m on m.id=r.id and m.user_id=r.user_id
  cross join lateral (select coalesce(m.lifecycle_status,case m.status when 'done' then 'completed'
    when 'cancelled' then 'cancelled' when 'archived' then 'archived' when 'superseded' then 'superseded'
    when 'revoked' then 'revoked' else 'active' end) as status) life
  where r.user_id=p_owner and r.record_type='task' and r.effective_project_id=any(p_projects)
    and m.archived_at is null and m.merged_into_record_id is null
    and r.status not in ('archived','superseded','revoked','cancelled') and life.status in ('active','completed')
    and not exists(select 1 from public.whimwren_memories s where s.user_id=p_owner and s.supersedes_id=m.id)
$$;

-- Requests waiting for the Owner's approval, one row per request with the
-- bundle as its key. A request belongs to its task's project, else to the
-- project context of its receipt; otherwise to none.
create function whimwren_private.project_board_requests_v1(p_owner uuid)
returns table(request_key uuid,task_id uuid,project_id uuid)
language sql volatile set search_path='' as $$
  select coalesce(q.bundle_id,q.id),q.task_id,
    case when q.task_id is not null then
      (select r.effective_project_id from public.whimwren_records_v2 r where r.id=q.task_id and r.user_id=p_owner)
    else
      (select v.effective_project_id from public.whimwren_audit_receipts a
         join public.whimwren_project_resolution_v2 v on v.user_id=p_owner
          and v.source_project_id::text=substring(a.context_key from '^project:(.*)$')
        where a.id=q.receipt_id and a.user_id=p_owner)
    end
  from whimwren_private.owner_requests_v1 q
  where q.user_id=p_owner and q.status='pending' and q.expires_at>pg_catalog.clock_timestamp()
$$;

create function public.whimwren_project_overview_v1(p_input jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_projects jsonb;
  v_ids uuid[];
  v_cards jsonb;
  v_unassigned integer;
begin
  v_projects:=whimwren_private.project_list_v2_for_owner(v_owner,'{"limit":200}'::jsonb)->'projects';
  select coalesce(array_agg((p->>'id')::uuid),'{}') into v_ids from jsonb_array_elements(v_projects) p;

  with listed as (
    select (p->>'id')::uuid as id,p from jsonb_array_elements(v_projects) p
  ), tasks as (
    select t.project_id,
      count(*) filter (where t.column_key='in_progress') as in_progress,
      count(*) filter (where t.column_key='blocked') as blocked,
      max(t.updated_at) as updated_at
    from whimwren_private.project_board_tasks_v1(v_owner,v_ids) t group by t.project_id
  ), requests as (
    select q.project_id,q.request_key from whimwren_private.project_board_requests_v1(v_owner) q
  ), waiting as (
    select q.project_id,count(distinct q.request_key) as owner_waiting from requests q group by q.project_id
  ), cards as (
    select l.id,greatest((l.p->>'updated_at')::timestamptz,t.updated_at) as updated_at,
      jsonb_strip_nulls(jsonb_build_object('id',l.id,'name',l.p->'name','summary',l.p->'summary',
        'progress_status',l.p->'progress_status'))
      || jsonb_build_object('listing',coalesce(b.listing,'normal'),'view',coalesce(b.view_kind,'generic'),
        'counts',jsonb_build_object('in_progress',coalesce(t.in_progress,0),'blocked',coalesce(t.blocked,0),
          'owner_waiting',coalesce(w.owner_waiting,0)),
        'updated_at',greatest((l.p->>'updated_at')::timestamptz,t.updated_at)) as card
    from listed l
    left join tasks t on t.project_id=l.id
    left join waiting w on w.project_id=l.id
    left join whimwren_private.project_boards_v1 b on b.project_id=l.id and b.user_id=v_owner
  )
  select coalesce((select jsonb_agg(c.card order by c.updated_at desc,c.id) from cards c),'[]'::jsonb),
    (select count(distinct q.request_key) from requests q
      where not exists(select 1 from requests other where other.request_key=q.request_key and other.project_id=any(v_ids)))
  into v_cards,v_unassigned;

  return jsonb_build_object('status','ok','projects',v_cards,'unassigned_owner_requests',v_unassigned);
end $$;

create function public.whimwren_project_board_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_column text;
  v_offset integer:=0;
  v_limit integer:=50;
  v_requested text;
  v_project public.whimwren_projects;
  v_target uuid;
  v_view text;
  v_columns jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','column','offset','limit'))
    or (p_input ? 'column' and coalesce(p_input->>'column','') not in ('in_progress','blocked','next','later','unsorted','completed'))
    or (p_input ? 'offset' and coalesce(p_input->>'offset','') !~ '^[0-9]{1,9}$')
    or (p_input ? 'limit' and coalesce(p_input->>'limit','') !~ '^[0-9]{1,3}$')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_column:=p_input->>'column';
  v_offset:=coalesce((p_input->>'offset')::integer,0);
  v_limit:=coalesce((p_input->>'limit')::integer,50);
  if v_limit not between 1 and 200 then raise exception 'invalid_input' using errcode='22023'; end if;

  v_requested:=lower(coalesce(p_input->>'project_id',''));
  select v.effective_project_id into v_target from public.whimwren_project_resolution_v2 v
    where v.user_id=v_owner and v.source_project_id::text=v_requested;
  select p.* into v_project from public.whimwren_projects p
    where p.user_id=v_owner and p.id=v_target and p.merged_into_project_id is null and p.dismissed_at is null
      and whimwren_private.project_is_recognized_v2(v_owner,p.id);
  if v_project.id is null then return jsonb_build_object('status','rejected','error_code','project_not_found'); end if;
  if v_project.id::text<>v_requested then return jsonb_build_object('status','moved','project_id',v_project.id); end if;

  select b.view_kind into v_view from whimwren_private.project_boards_v1 b
    where b.project_id=v_project.id and b.user_id=v_owner;

  with tasks as materialized (
    select * from whimwren_private.project_board_tasks_v1(v_owner,array[v_project.id])
  ), ranked as (
    select t.*,row_number() over (partition by t.column_key order by t.priority desc,t.updated_at desc,t.id) as position
    from tasks t
  ), waiting as (
    select distinct q.task_id from whimwren_private.project_board_requests_v1(v_owner) q where q.task_id is not null
  ), live as (
    -- One row per task: a task worked in copies has several live claims.
    select c.task_id,string_agg(distinct coalesce(c.holder_label,c.holder_client,a.agent_name) collate "C",'、'
      order by coalesce(c.holder_label,c.holder_client,a.agent_name) collate "C") as label
    from whimwren_private.work_claims_v1 c
    left join public.whimwren_agent_bindings a on a.id=c.holder_binding_id and a.user_id=c.user_id
    where c.user_id=v_owner and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    group by c.task_id
  ), keys as (
    select k.key,k.position,(select count(*) from tasks t where t.column_key=k.key) as total
    from unnest(array['in_progress','blocked','next','later','unsorted','completed']) with ordinality k(key,position)
  )
  select jsonb_agg(jsonb_build_object('key',k.key,'total',k.total,'tasks',
      coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'title',r.title,'priority',r.priority,'updated_at',r.updated_at,
          'owner',case when l.label is null then null else jsonb_build_object('label',l.label) end,
          'owner_waiting',w.task_id is not null) order by r.position)
        from ranked r
        left join live l on l.task_id=r.id
        left join waiting w on w.task_id=r.id
        where r.column_key=k.key and r.position>v_offset and r.position<=v_offset::bigint+v_limit
          -- Completed tasks are listed only when that column is asked for.
          and (k.key<>'completed' or v_column='completed')),'[]'::jsonb)) order by k.position)
  into v_columns
  from keys k
  where case when v_column is null then k.key<>'unsorted' or k.total>0 else k.key=v_column end;

  return jsonb_build_object('status','ok','project',jsonb_build_object('id',v_project.id,'name',v_project.name,
    'progress_status',v_project.progress_status),'view',coalesce(v_view,'generic'),'columns',v_columns);
end $$;

create function public.whimwren_project_listing_set_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_listing text;
  v_project uuid;
  v_version integer;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','listing'))
    or coalesce(p_input->>'listing','') not in ('normal','test')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_listing:=p_input->>'listing';

  select p.id into v_project from public.whimwren_projects p
    where p.user_id=v_owner and p.id::text=lower(coalesce(p_input->>'project_id',''))
      and p.merged_into_project_id is null and p.dismissed_at is null
      and whimwren_private.project_is_recognized_v2(v_owner,p.id);
  if v_project is null then return jsonb_build_object('status','rejected','error_code','project_not_found'); end if;

  insert into whimwren_private.project_boards_v1 as b(project_id,user_id,listing)
  values(v_project,v_owner,v_listing)
  on conflict (project_id) do update set listing=excluded.listing,user_id=excluded.user_id,
    version=b.version+1,updated_at=pg_catalog.clock_timestamp()
  returning b.version into v_version;

  return jsonb_build_object('status','ok','project_id',v_project,'listing',v_listing,'version',v_version);
end $$;

-- Callers that still send the old brand's names, as the rename expand left them for every earlier function
-- (20261217000000, step 5): a thin wrapper with the same grants as the function it calls.
-- Only where the old name is free: a database still on the old names already has the function above under it.
do $old_names$ begin
  if pg_catalog.to_regprocedure('public.clued_project_overview_v1(jsonb)') is null then
    create function public.clued_project_overview_v1(p_input jsonb default '{}'::jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_overview_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_board_v1(jsonb)') is null then
    create function public.clued_project_board_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_listing_set_v1(jsonb)') is null then
    create function public.clued_project_listing_set_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_listing_set_v1($1)$$;
  end if;
end $old_names$;

revoke all on function whimwren_private.project_board_tasks_v1(uuid,uuid[]) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_requests_v1(uuid) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_overview_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_listing_set_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_overview_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_listing_set_v1(jsonb) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    revoke all on table whimwren_private.project_boards_v1 from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_tasks_v1(uuid,uuid[]) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_requests_v1(uuid) from clued_worker_gateway;
    revoke all on function public.whimwren_project_overview_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_listing_set_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_overview_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_listing_set_v1(jsonb) from clued_worker_gateway;
  end if;
end $gateway_acl$;
grant execute on function public.whimwren_project_overview_v1(jsonb) to authenticated;
grant execute on function public.whimwren_project_board_v1(jsonb) to authenticated;
grant execute on function public.whimwren_project_listing_set_v1(jsonb) to authenticated;
grant execute on function public.clued_project_overview_v1(jsonb) to authenticated;
grant execute on function public.clued_project_board_v1(jsonb) to authenticated;
grant execute on function public.clued_project_listing_set_v1(jsonb) to authenticated;

-- The three known test projects. A database without them gets no row.
insert into whimwren_private.project_boards_v1(project_id,user_id,listing)
select p.id,p.user_id,'test' from public.whimwren_projects p
where p.id in ('ea9ae94b-64e2-4322-9fa5-a16096c0da8d','9511821b-81c9-47a7-9424-11d5db75390e',
  '9866df63-46a5-44e7-815c-3e99773bd8f4')
on conflict (project_id) do nothing;
