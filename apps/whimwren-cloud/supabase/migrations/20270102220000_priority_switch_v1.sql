-- Priority merge, step 3 (plan v14 section 9; task 5d8b72fa): turns the one order on, in one transaction.
-- The Owner chose this on 2027-01-02. Nothing is dispatched that was not before: Whimwren's unplaced
-- tasks stay unplaced and undispatched, and rows on the boards are not rewritten.

set local lock_timeout='5s';

-- What the switch filled, recorded and changed, so that it can be taken back. A task row also keeps the
-- title and body as they stood (section 7.4).
create table whimwren_private.priority_switch_log_v1 (
  kind text not null check (kind in ('task','board','rule')),
  ref uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  detail jsonb not null,
  logged_at timestamptz not null default now(),
  primary key (kind,ref)
);
alter table whimwren_private.priority_switch_log_v1 enable row level security;
revoke all on table whimwren_private.priority_switch_log_v1 from public,anon,authenticated,service_role;

create function whimwren_private.priority_switch_on_v1() returns jsonb
language plpgsql security definer set search_path to '' as $fn$
declare
  v_owner uuid; v_since timestamptz; t record; c record; b record;
  v_fields jsonb; v_field text; v_val text; v_added jsonb; v_sourced jsonb; v_source whimwren_private.priority_source_v1;
  v_kind text;
  v_filled integer:=0; v_occupied integer:=0; v_boards integer:=0; v_scored integer:=0;
begin
  if whimwren_private.priority_merge_live_v1() then return '{"outcome":"already_on"}'::jsonb; end if;
  -- The lock every record write takes, so that nothing is written half way through.
  for v_owner in select distinct m.user_id from public.whimwren_memories m where m.record_type='task' order by 1 loop
    perform whimwren_private.currentness_user_lock(v_owner);
  end loop;
  update whimwren_private.priority_merge_flag_v1 set live=true,switched_at=pg_catalog.clock_timestamp();

  for v_owner in select distinct m.user_id from public.whimwren_memories m where m.record_type='task' order by 1 loop
    select min(s.updated_at) into v_since from whimwren_private.task_board_policy_v1 s where s.user_id=v_owner and s.live;

    -- A value that stands is recorded as it is and locked; a missing one takes the default, which may be
    -- changed once (plan section 6).
    perform pg_catalog.set_config('whimwren.priority_system','on',true);
    for t in select m.id,m.title,m.content,m.created_at,coalesce(m.type_fields,'{}'::jsonb) as tf
      from public.whimwren_memories m
      where m.user_id=v_owner and m.record_type='task' and m.archived_at is null and m.merged_into_record_id is null
        and whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)='active' order by m.id for update loop
      v_fields:=t.tf; v_added:='[]'::jsonb; v_sourced:='[]'::jsonb;
      foreach v_field in array array['board_lane','board_level'] loop
        v_source:=null;
        select s.* into v_source from whimwren_private.priority_source_v1 s where s.task_id=t.id and s.field=v_field;
        v_val:=t.tf->>v_field;
        if v_val is null then
          v_val:=coalesce(v_source.value,case when v_field='board_level' then 'P2'
            when t.tf->>'execution_bucket'='now' then 'queue' else 'later' end);
          v_fields:=v_fields||jsonb_build_object(v_field,v_val);
          v_added:=v_added||to_jsonb(v_field);
          if v_source.task_id is null then
            insert into whimwren_private.priority_source_v1(user_id,task_id,field,value,source)
              values(v_owner,t.id,v_field,v_val,'server_default');
            v_sourced:=v_sourced||to_jsonb(v_field);
          end if;
        elsif v_source.task_id is null then
          insert into whimwren_private.priority_source_v1(user_id,task_id,field,value,source)
            values(v_owner,t.id,v_field,v_val,case when t.created_at>v_since then 'agent_create' else 'migrated' end);
          v_sourced:=v_sourced||to_jsonb(v_field);
        elsif v_source.value<>v_val then
          update whimwren_private.priority_source_v1 s set value=v_val,source='migrated',used=0,set_at=now()
            where s.task_id=t.id and s.field=v_field;
        end if;
      end loop;
      if v_fields<>t.tf then
        perform whimwren_private.priority_write_fields_v1(t.id,v_fields,null);
        v_filled:=v_filled+1;
      end if;
      insert into whimwren_private.priority_switch_log_v1(kind,ref,user_id,detail)
        values('task',t.id,v_owner,jsonb_build_object('added',v_added,'sourced',v_sourced,'title',t.title,'content',t.content));
    end loop;
    perform pg_catalog.set_config('whimwren.priority_system','',true);

    -- From now on a claim needs the task held first, in every project: whoever holds a live claim goes on holding it.
    for c in select distinct on (w.task_id) w.*,coalesce(r.effective_project_id,m.project_id) as project
      from whimwren_private.work_claims_v1 w
      join public.whimwren_memories m on m.id=w.task_id and m.user_id=w.user_id
      left join public.whimwren_project_resolution_v2 r on r.user_id=m.user_id and r.source_project_id=m.project_id
      where w.user_id=v_owner and w.status in ('ACTIVE','DRAINING') and w.expires_at>pg_catalog.clock_timestamp()
        and w.holder_binding_id is not null and w.holder_session_ref is not null and m.project_id is not null
        and whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)='active'
      order by w.task_id,w.expires_at desc loop
      update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),
          end_reason=case when o.confirmed_at is null then 'unconfirmed' else 'expired' end
        where o.user_id=v_owner and o.task_id=c.task_id and o.ended_at is null
          and not exists(select 1 from whimwren_private.task_occupancies_live_v1(v_owner) x where x.id=o.id);
      if exists(select 1 from whimwren_private.task_occupancies_v1 o
        where o.user_id=v_owner and o.task_id=c.task_id and o.ended_at is null) then continue; end if;
      select s.kind into v_kind from whimwren_private.board_states_v1(v_owner,c.project,null) s where s.id=c.task_id;
      if v_kind is null then continue; end if;
      insert into whimwren_private.task_occupancies_v1(user_id,task_id,project_id,binding_id,session_ref,holder_label,
        holder_client,holder_session_title,kind,idempotency_key,request_hash,confirmed_at,expires_at,last_active_at)
      values(v_owner,c.task_id,c.project,c.holder_binding_id,c.holder_session_ref,c.holder_label,c.holder_client,
        c.holder_session_title,v_kind,'switch:'||pg_catalog.gen_random_uuid(),
        pg_catalog.encode(extensions.digest(pg_catalog.convert_to(c.claim_id::text,'UTF8'),'sha256'),'hex'),
        pg_catalog.clock_timestamp(),
        greatest(c.expires_at,pg_catalog.clock_timestamp()+interval '7200 seconds'),pg_catalog.clock_timestamp());
      v_occupied:=v_occupied+1;
    end loop;

    -- The text boards can be edited on the web again; their rows stay as they are. While the order is on the
    -- board writer takes only the Owner's column edits, so the state is set here the way set_state sets it.
    for b in select p.project_id from whimwren_private.project_boards_v1 p
      join whimwren_private.task_board_policy_v1 s on s.project_id=p.project_id and s.user_id=p.user_id
      where p.user_id=v_owner and s.live and p.view_kind='sections' and p.board_state='read_only' for update of p loop
      update whimwren_private.project_boards_v1 x set board_state='open',content_version=x.content_version+1,
        updated_at=pg_catalog.clock_timestamp() where x.project_id=b.project_id;
      insert into whimwren_private.priority_switch_log_v1(kind,ref,user_id,detail) values('board',b.project_id,v_owner,'{}'::jsonb);
      v_boards:=v_boards+1;
    end loop;

    -- 山川夜语 keeps its later column undispatched, so that its parked tasks do not start by themselves.
    insert into whimwren_private.project_board_rule_v1(project_id,default_columns)
      select p.id,'{"later":{"dispatched":false}}'::jsonb from public.whimwren_projects p
      where p.id='c82af215-8ba7-464a-8b4e-1ffb0e30074d' and p.user_id=v_owner
      on conflict (project_id) do nothing;
    if found then
      insert into whimwren_private.priority_switch_log_v1(kind,ref,user_id,detail)
        values('rule','c82af215-8ba7-464a-8b4e-1ffb0e30074d',v_owner,'{}'::jsonb);
    end if;

    -- The automatic score of every unfinished task becomes its level points.
    select v_scored+count(whimwren_private.mtpe_sync_record(m.id)) into v_scored from public.whimwren_memories m
      where m.user_id=v_owner and m.record_type='task' and whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)='active';
  end loop;
  return jsonb_build_object('outcome','on','filled',v_filled,'occupied',v_occupied,'boards',v_boards,'scored',v_scored);
end $fn$;
revoke all on function whimwren_private.priority_switch_on_v1() from public,anon,authenticated,service_role;

-- Turns it on where the board switch of 2026-12-31 is in place; an empty database stays off.
do $on$ begin
  if exists(select 1 from whimwren_private.task_board_policy_v1 s where s.live) then
    raise notice 'priority switch: %',whimwren_private.priority_switch_on_v1();
  end if;
end $on$;
