-- Priority merge, second part (plan v14 section 9 step 2): what the web page needs to show and edit a board that
-- changes parts of the default one, and the connection's way to write a board. Everything here is dormant while the
-- switch is off: the web and the new tool refuse changes, and the board read answers live:false.

set local lock_timeout = '5s';

-- 1. What a board changes about the two default task columns and the status columns.
alter table whimwren_private.project_board_rule_v1
  add column default_columns jsonb not null default '{}'::jsonb check (jsonb_typeof(default_columns)='object'),
  add column hidden_status text[] not null default '{}'::text[]
    check (hidden_status <@ array['waiting_owner','waiting_dependency','paused','completed']);

-- One step back for a change of columns or rules. Section texts keep their own versions.
create table whimwren_private.project_board_layout_history_v1 (
  id bigint generated always as identity primary key,
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null,
  snapshot jsonb not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);
create index project_board_layout_history_v1_project on whimwren_private.project_board_layout_history_v1(project_id,id desc);
alter table whimwren_private.project_board_layout_history_v1 enable row level security;
revoke all on table whimwren_private.project_board_layout_history_v1 from public,anon,authenticated,service_role;

-- Agreed for Whimwren: tasks that stand in no row are listed and not dispatched, so turning the switch on does not
-- hand out the old unplaced work. The Owner can change it on the page.
insert into whimwren_private.project_board_rule_v1(project_id,dispatch_unplaced)
select p.id,false from public.whimwren_projects p where p.id='0597aa60-9b98-4da6-a4ab-63d7705b632f'
on conflict (project_id) do update set dispatch_unplaced=false;

-- 2. The columns of one board as the page shows them: the stored sections and the two default task columns, in order.
-- '~now' and '~later' cannot be section keys. A default column without a stored position stands right after the last
-- dispatched task column, else at the end.
create function whimwren_private.project_board_columns_v1(p_project uuid)
returns table(key text, ordinal bigint, is_default boolean, kind text, dispatched boolean, title text, emoji text,
  locked boolean)
language sql stable set search_path to '' as $fn$
  with rule as (
    select coalesce(r.default_columns,'{}'::jsonb) as d,coalesce(r.dispatch_unplaced,true) as unplaced
    from (select 1) one left join whimwren_private.project_board_rule_v1 r on r.project_id=p_project
  ), stored as (
    select s.section_key as key,s.position::numeric as at,false as is_default,
      coalesce(c.kind,case when s.section_key in ('queue','later','tool_backlog') then 'tasks' else 'text' end) as kind,
      coalesce(c.dispatched,s.section_key='queue') as dispatched,s.title,s.emoji,s.locked
    from whimwren_private.project_board_sections_v1 s
    left join whimwren_private.project_board_column_v1 c on c.project_id=s.project_id and c.section_key=s.section_key
    where s.project_id=p_project
  ), defaults as (
    select '~'||k.name as key,
      coalesce((rule.d->k.name->>'position')::numeric,
        coalesce((select max(s.at) from stored s where s.kind='tasks' and s.dispatched),1000000)+k.n*0.1) as at,
      true as is_default,'tasks'::text as kind,coalesce((rule.d->k.name->>'dispatched')::boolean,rule.unplaced) as dispatched,
      coalesce(rule.d->k.name->>'title',k.title) as title,coalesce(rule.d->k.name->>'emoji','') as emoji,false as locked
    from rule cross join (values ('now','现在做',1),('later','以后',2)) k(name,title,n)
    where not coalesce((rule.d->k.name->>'removed')::boolean,false)
  )
  select x.key,row_number() over (order by x.at,x.key)-1,x.is_default,x.kind,
    x.kind='tasks' and x.dispatched,x.title,x.emoji,x.locked
  from (select * from stored union all select * from defaults) x
$fn$;

-- The order and the place of each column are written together, so that what the page shows is what orders.
create function whimwren_private.project_board_renumber_v1(p_project uuid, p_keys text[])
returns void language plpgsql volatile set search_path to '' as $fn$
declare v_key text; v_n integer:=0;
begin
  update whimwren_private.project_board_sections_v1 s set position=s.position+1000000 where s.project_id=p_project;
  foreach v_key in array p_keys loop
    if v_key like '~%' then
      update whimwren_private.project_board_rule_v1 r set default_columns=pg_catalog.jsonb_set(r.default_columns,
        array[substr(v_key,2)],coalesce(r.default_columns->substr(v_key,2),'{}'::jsonb)||jsonb_build_object('position',v_n))
        where r.project_id=p_project;
    else
      update whimwren_private.project_board_sections_v1 s set position=v_n
        where s.project_id=p_project and s.section_key=v_key;
    end if;
    v_n:=v_n+1;
  end loop;
end $fn$;

create function whimwren_private.project_board_snapshot_v1(p_project uuid)
returns jsonb language sql stable set search_path to '' as $fn$
  select jsonb_build_object(
    'view_kind',coalesce((select b.view_kind from whimwren_private.project_boards_v1 b where b.project_id=p_project),'generic'),
    'board_state',coalesce((select b.board_state from whimwren_private.project_boards_v1 b where b.project_id=p_project),'read_only'),
    'rule',(select to_jsonb(r) from whimwren_private.project_board_rule_v1 r where r.project_id=p_project),
    'columns',coalesce((select jsonb_agg(to_jsonb(c) order by c.section_key)
      from whimwren_private.project_board_column_v1 c where c.project_id=p_project),'[]'::jsonb),
    'sections',coalesce((select jsonb_agg(to_jsonb(s) order by s.position)
      from whimwren_private.project_board_sections_v1 s where s.project_id=p_project),'[]'::jsonb))
$fn$;

-- A section that appears (again) takes the next version of its key, and that version is kept.
create function whimwren_private.project_board_add_section_v1(p_project uuid, p_key text, p_position integer,
  p_emoji text, p_title text, p_body text, p_locked boolean, p_whole_file boolean, p_note text)
returns void language plpgsql volatile set search_path to '' as $fn$
declare v_version integer;
begin
  select coalesce(max(v.version),0)+1 into v_version from whimwren_private.project_board_versions_v1 v
    where v.project_id=p_project and v.section_key=p_key;
  insert into whimwren_private.project_board_sections_v1(project_id,section_key,position,emoji,title,body,locked,
    whole_file,version,updated_by)
  values(p_project,p_key,p_position,p_emoji,p_title,p_body,p_locked,p_whole_file,v_version,'owner');
  insert into whimwren_private.project_board_versions_v1(project_id,section_key,version,body,position,emoji,title,
    locked,whole_file,kind,actor,note)
  values(p_project,p_key,v_version,p_body,p_position,p_emoji,p_title,p_locked,p_whole_file,'edit','owner',p_note);
end $fn$;

-- 3. The Owner changes columns and rules on the web. Nothing else can.
create function public.whimwren_project_board_layout_set_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path to '' as $fn$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_requested text;
  v_answer jsonb;
  v_project uuid;
  v_action text;
  b whimwren_private.project_boards_v1;
  s whimwren_private.project_board_sections_v1;
  c record;
  v_key text;
  v_name text;
  v_keys text[];
  v_to integer;
  v_at integer;
  v_kind text;
  v_snapshot jsonb;
  v_history bigint;
  v_item jsonb;
  v_fields text[];
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or not whimwren_private.project_board_int_v1(p_input->'expected_version')
    or jsonb_typeof(p_input->'action') is distinct from 'string'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_action:=p_input->>'action';
  v_fields:=case v_action when 'add' then array['title','emoji','kind','dispatched']
    when 'edit' then array['section_key','title','emoji','kind','dispatched']
    when 'remove' then array['section_key'] when 'move' then array['section_key','to']
    when 'rules' then array['ordering','dispatch_unplaced','hidden_status']
    when 'restore_default' then '{}'::text[] when 'undo' then '{}'::text[] end;
  if v_fields is null
    or exists(select 1 from jsonb_object_keys(p_input) k
      where k not in ('project_id','expected_version','action') and not k=any(v_fields))
    or (p_input ? 'title' and (jsonb_typeof(p_input->'title') is distinct from 'string'
      or length(btrim(p_input->>'title')) not between 1 and 60 or p_input->>'title' ~ '[\r\n]'))
    or (p_input ? 'emoji' and (jsonb_typeof(p_input->'emoji') is distinct from 'string'
      or length(p_input->>'emoji')>8 or p_input->>'emoji' ~ '[\r\n]'))
    or (p_input ? 'kind' and coalesce(p_input->>'kind','') not in ('text','tasks'))
    or (p_input ? 'dispatched' and jsonb_typeof(p_input->'dispatched') is distinct from 'boolean')
    or (p_input ? 'dispatch_unplaced' and jsonb_typeof(p_input->'dispatch_unplaced') is distinct from 'boolean')
    or (p_input ? 'ordering' and coalesce(p_input->>'ordering','') not in ('rows','default'))
    or (p_input ? 'to' and not whimwren_private.project_board_int_v1(p_input->'to'))
    or (p_input ? 'section_key' and coalesce(p_input->>'section_key','') !~ '^(~now|~later|[a-z][a-z0-9_]*)$')
    or (v_action='add' and not (p_input ? 'title' and p_input ? 'kind'))
    or (v_action in ('edit','remove','move') and not p_input ? 'section_key')
    or (v_action='move' and not p_input ? 'to')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  if p_input ? 'hidden_status' then
    if jsonb_typeof(p_input->'hidden_status') is distinct from 'array' then
      raise exception 'invalid_input' using errcode='22023'; end if;
    if exists(select 1 from jsonb_array_elements(p_input->'hidden_status') x
      where x#>>'{}' not in ('waiting_owner','waiting_dependency','paused','completed'))
    then raise exception 'invalid_input' using errcode='22023'; end if;
  end if;
  v_requested:=lower(p_input->>'project_id');
  v_answer:=whimwren_private.project_board_owned_v1(v_owner,v_requested);
  if v_answer is not null then return v_answer; end if;
  v_project:=v_requested::uuid;
  if not whimwren_private.priority_merge_live_v1() then
    return jsonb_build_object('status','rejected','error_code','priority_not_live');
  end if;

  insert into whimwren_private.project_boards_v1(project_id,user_id) values(v_project,v_owner)
    on conflict (project_id) do nothing;
  select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=v_project for update;
  if (p_input->>'expected_version')::integer<>b.content_version then
    return jsonb_build_object('status','rejected','error_code','version_conflict','content_version',b.content_version);
  end if;
  v_snapshot:=whimwren_private.project_board_snapshot_v1(v_project);
  v_key:=p_input->>'section_key';
  v_name:=substr(coalesce(v_key,''),2);
  select coalesce(array_agg(x.key order by x.ordinal),'{}') into v_keys
    from whimwren_private.project_board_columns_v1(v_project) x;

  if v_action in ('edit','remove','move') then
    select x.* into c from whimwren_private.project_board_columns_v1(v_project) x where x.key=v_key;
    -- A removed default column can be edited back.
    if not found and not (v_action='edit' and v_key like '~%') then
      return jsonb_build_object('status','rejected','error_code','section_not_found');
    end if;
    select x.* into s from whimwren_private.project_board_sections_v1 x
      where x.project_id=v_project and x.section_key=v_key;
    if v_action='remove' and s.locked then
      return jsonb_build_object('status','rejected','error_code','section_locked');
    end if;
    if v_action='edit' and v_key like '~%' and p_input ? 'kind' then
      raise exception 'invalid_input' using errcode='22023'; end if;
  end if;

  if v_action<>'undo' then
    insert into whimwren_private.project_board_layout_history_v1(project_id,user_id,action,snapshot)
    values(v_project,v_owner,v_action,v_snapshot);
    delete from whimwren_private.project_board_layout_history_v1 h where h.project_id=v_project and h.id not in (
      select k.id from whimwren_private.project_board_layout_history_v1 k where k.project_id=v_project
      order by k.id desc limit 20);
  end if;
  -- The rule row is the record that this project changed its board.
  if v_action not in ('undo','restore_default') then
    insert into whimwren_private.project_board_rule_v1(project_id) values(v_project) on conflict (project_id) do nothing;
  end if;

  if v_action='add' then
    v_key:='c'||substr(replace(pg_catalog.gen_random_uuid()::text,'-',''),1,11);
    v_kind:=p_input->>'kind';
    perform whimwren_private.project_board_add_section_v1(v_project,v_key,
      (select coalesce(max(x.position),-1)+1 from whimwren_private.project_board_sections_v1 x where x.project_id=v_project),
      coalesce(p_input->>'emoji',''),btrim(p_input->>'title'),
      case when v_kind='tasks' then '| 编号 | 事项 |'||chr(10)||'|---|---|'||chr(10) else '' end,false,false,'新增栏');
    insert into whimwren_private.project_board_column_v1(project_id,section_key,kind,dispatched)
    values(v_project,v_key,v_kind,v_kind='tasks' and coalesce((p_input->>'dispatched')::boolean,false));
    -- A new column stands before the default task columns.
    v_at:=coalesce((select min(i) from pg_catalog.generate_subscripts(v_keys,1) i where v_keys[i] like '~%'),
      coalesce(pg_catalog.array_length(v_keys,1),0)+1);
    perform whimwren_private.project_board_renumber_v1(v_project,v_keys[1:v_at-1]||v_key||v_keys[v_at:]);
    update whimwren_private.project_boards_v1 x set view_kind='sections',board_state='open' where x.project_id=v_project;
  elsif v_action='edit' then
    if v_key like '~%' then
      v_item:=(select coalesce(r.default_columns->v_name,'{}'::jsonb) from whimwren_private.project_board_rule_v1 r
        where r.project_id=v_project)-'removed';
      if p_input ? 'title' then v_item:=v_item||jsonb_build_object('title',btrim(p_input->>'title')); end if;
      if p_input ? 'emoji' then v_item:=v_item||jsonb_build_object('emoji',p_input->>'emoji'); end if;
      if p_input ? 'dispatched' then v_item:=v_item||jsonb_build_object('dispatched',p_input->'dispatched'); end if;
      update whimwren_private.project_board_rule_v1 r set default_columns=r.default_columns||jsonb_build_object(v_name,v_item)
        where r.project_id=v_project;
    else
      update whimwren_private.project_board_sections_v1 x set
        title=coalesce(btrim(p_input->>'title'),x.title),emoji=coalesce(p_input->>'emoji',x.emoji)
        where x.project_id=v_project and x.section_key=v_key;
      insert into whimwren_private.project_board_column_v1(project_id,section_key,kind,dispatched)
      values(v_project,v_key,coalesce(p_input->>'kind',c.kind),
        coalesce(p_input->>'kind',c.kind)='tasks' and coalesce((p_input->>'dispatched')::boolean,c.dispatched))
      on conflict (project_id,section_key) do update set kind=excluded.kind,dispatched=excluded.dispatched,updated_at=now();
    end if;
  elsif v_action='remove' then
    if v_key like '~%' then
      update whimwren_private.project_board_rule_v1 r set default_columns=r.default_columns||jsonb_build_object(v_name,
        coalesce(r.default_columns->v_name,'{}'::jsonb)||'{"removed":true}'::jsonb) where r.project_id=v_project;
    else
      -- The text stays in the section's versions; its unfinished tasks are unplaced again.
      delete from whimwren_private.project_board_sections_v1 x where x.project_id=v_project and x.section_key=v_key;
      delete from whimwren_private.project_board_column_v1 x where x.project_id=v_project and x.section_key=v_key;
      update whimwren_private.project_boards_v1 x set view_kind='generic',board_state='read_only'
        where x.project_id=v_project and not exists(select 1 from whimwren_private.project_board_sections_v1 y
          where y.project_id=v_project);
    end if;
  elsif v_action='move' then
    v_to:=least((p_input->>'to')::integer,pg_catalog.array_length(v_keys,1)-1);
    v_keys:=pg_catalog.array_remove(v_keys,v_key);
    perform whimwren_private.project_board_renumber_v1(v_project,v_keys[1:v_to]||v_key||v_keys[v_to+1:]);
  elsif v_action='rules' then
    update whimwren_private.project_board_rule_v1 r set ordering=coalesce(p_input->>'ordering',r.ordering),
      dispatch_unplaced=coalesce((p_input->>'dispatch_unplaced')::boolean,r.dispatch_unplaced),
      hidden_status=case when p_input ? 'hidden_status'
        then array(select distinct x from jsonb_array_elements_text(p_input->'hidden_status') x)
        else r.hidden_status end,updated_at=now()
      where r.project_id=v_project;
  elsif v_action='restore_default' then
    delete from whimwren_private.project_board_sections_v1 x where x.project_id=v_project;
    delete from whimwren_private.project_board_column_v1 x where x.project_id=v_project;
    delete from whimwren_private.project_board_rule_v1 x where x.project_id=v_project;
    update whimwren_private.project_boards_v1 x set view_kind='generic',board_state='read_only' where x.project_id=v_project;
  else
    select h.id,h.snapshot into v_history,v_snapshot from whimwren_private.project_board_layout_history_v1 h
      where h.project_id=v_project order by h.id desc limit 1;
    if v_history is null then return jsonb_build_object('status','rejected','error_code','nothing_to_undo'); end if;
    -- A section that is still there keeps its text; only its title, icon and place go back.
    delete from whimwren_private.project_board_sections_v1 x where x.project_id=v_project and not exists(
      select 1 from jsonb_array_elements(v_snapshot->'sections') y where y->>'section_key'=x.section_key);
    update whimwren_private.project_board_sections_v1 x set position=x.position+1000000 where x.project_id=v_project;
    for v_item in select y from jsonb_array_elements(v_snapshot->'sections') y loop
      update whimwren_private.project_board_sections_v1 x set position=(v_item->>'position')::integer,
        title=v_item->>'title',emoji=v_item->>'emoji'
        where x.project_id=v_project and x.section_key=v_item->>'section_key';
      if not found then
        perform whimwren_private.project_board_add_section_v1(v_project,v_item->>'section_key',
          (v_item->>'position')::integer,v_item->>'emoji',v_item->>'title',v_item->>'body',
          (v_item->>'locked')::boolean,(v_item->>'whole_file')::boolean,'撤销删除');
      end if;
    end loop;
    delete from whimwren_private.project_board_column_v1 x where x.project_id=v_project;
    insert into whimwren_private.project_board_column_v1
      select y.* from jsonb_populate_recordset(null::whimwren_private.project_board_column_v1,v_snapshot->'columns') y;
    delete from whimwren_private.project_board_rule_v1 x where x.project_id=v_project;
    if jsonb_typeof(v_snapshot->'rule')='object' then
      insert into whimwren_private.project_board_rule_v1
        select y.* from jsonb_populate_record(null::whimwren_private.project_board_rule_v1,v_snapshot->'rule') y;
    end if;
    update whimwren_private.project_boards_v1 x set view_kind=v_snapshot->>'view_kind',
      board_state=v_snapshot->>'board_state' where x.project_id=v_project;
    delete from whimwren_private.project_board_layout_history_v1 h where h.id=v_history;
  end if;

  update whimwren_private.project_boards_v1 x set content_version=x.content_version+1,
    updated_at=pg_catalog.clock_timestamp() where x.project_id=v_project returning x.content_version into v_to;
  return jsonb_build_object('status','ok','content_version',v_to);
end $fn$;

-- 4. The board as it orders: the columns, and every task in the shared order with the column it stands in.
create function public.whimwren_project_board_layout_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path to '' as $fn$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_requested text;
  v_answer jsonb;
  v_project uuid;
  v_tasks jsonb;
  v_completed integer;
  r whimwren_private.project_board_rule_v1;
  b whimwren_private.project_boards_v1;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','completed','preview'))
    or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or (p_input ? 'preview' and jsonb_typeof(p_input->'preview') is distinct from 'boolean')
    or (p_input ? 'completed' and jsonb_typeof(p_input->'completed') is distinct from 'boolean')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_requested:=lower(p_input->>'project_id');
  v_answer:=whimwren_private.project_board_owned_v1(v_owner,v_requested);
  if v_answer is not null then return v_answer; end if;
  v_project:=v_requested::uuid;
  if not whimwren_private.priority_merge_live_v1() then
    if not coalesce((p_input->>'preview')::boolean,false) then return '{"status":"ok","live":false}'::jsonb; end if;
    -- Lets the order below compute this one project while the switch is off. Nothing is written.
    perform pg_catalog.set_config('whimwren.priority_preview',v_project::text,true);
  end if;
  select x.* into r from whimwren_private.project_board_rule_v1 x where x.project_id=v_project;
  select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=v_project;

  with ordered as materialized (
    select o.* from whimwren_private.priority_order_v1(v_owner) o where o.project_id=v_project
  ), shown as (
    select o.*,row_number() over (order by o.rank) as n,
      count(*) filter (where o.state='completed') over (order by o.rank) as done_n
    from ordered o
  ), waiting as (
    select distinct q.task_id from whimwren_private.project_board_requests_v1(v_owner) q where q.task_id is not null
  ), live as (
    select c.task_id,string_agg(distinct coalesce(c.holder_label,c.holder_client,'某个会话') collate "C",'、') as label
    from whimwren_private.work_claims_v1 c
    where c.user_id=v_owner and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    group by c.task_id
  ), held as (
    select h.task_id,string_agg(coalesce(h.holder_label,h.holder_session_title,h.holder_client,'某个会话'),'、'
      order by h.issued_at,h.id)||'（占着，还没认领）' as label
    from whimwren_private.task_occupancies_live_v1(v_owner) h group by h.task_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'title',m.title,'state',s.state,'dispatch',(s.reason->>'dispatch')::integer,
      -- A finished task is listed as finished; a placed one stays in its row; a waiting one goes to its status column.
      'column',case when s.state='completed' then 'completed' when s.reason->>'column' is not null then s.reason->>'column'
        when s.state in ('waiting_owner','waiting_dependency','paused') then s.state else s.reason->>'lane' end,
      'level',s.reason->>'level','priority',coalesce(m.priority,0),'reason',s.reason,
      'owner',coalesce(l.label,h.label),'owner_waiting',w.task_id is not null) order by s.rank)
      filter (where s.state<>'completed' or (coalesce((p_input->>'completed')::boolean,false) and s.done_n<=50)),'[]'::jsonb),
    count(*) filter (where s.state='completed')
  into v_tasks,v_completed
  from shown s join public.whimwren_memories m on m.id=s.id and m.user_id=v_owner
  left join live l on l.task_id=s.id left join held h on h.task_id=s.id left join waiting w on w.task_id=s.id;
  perform pg_catalog.set_config('whimwren.priority_preview','',true);

  return jsonb_build_object('status','ok','live',whimwren_private.priority_merge_live_v1(),
    'preview',not whimwren_private.priority_merge_live_v1(),
    'custom',r.project_id is not null or coalesce(b.view_kind,'generic')='sections',
    'content_version',coalesce(b.content_version,0),'board_state',coalesce(b.board_state,'read_only'),
    'ordering',coalesce(r.ordering,'rows'),'dispatch_unplaced',coalesce(r.dispatch_unplaced,true),
    'hidden_status',to_jsonb(coalesce(r.hidden_status,'{}'::text[])),
    'can_undo',whimwren_private.priority_merge_live_v1() and exists(select 1 from whimwren_private.project_board_layout_history_v1 h where h.project_id=v_project),
    'columns',coalesce((select jsonb_agg(jsonb_build_object('key',c.key,'is_default',c.is_default,'kind',c.kind,
        'dispatched',c.dispatched,'title',c.title,'emoji',c.emoji,'locked',c.locked) order by c.ordinal)
      from whimwren_private.project_board_columns_v1(v_project) c),'[]'::jsonb),
    'tasks',v_tasks,'completed_total',v_completed);
end $fn$;

-- 5. A connection writes a board: the text of an unlocked text column, or one more row at the end of a task column
-- when the Owner asked for that task to go there.
create function public.whimwren_board_write_v1(p_token_hash text, p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path to '' as $fn$
declare
  a public.whimwren_agent_bindings%rowtype;
  v_project uuid;
  v_key text;
  v_words text;
  v_task record;
  v_body text;
  v_column record;
  b whimwren_private.project_boards_v1;
  s whimwren_private.project_board_sections_v1;
  v_cells text[];
  v_head text;
  v_row text:='';
  v_cell text;
  v_label text;
  v_version integer;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k
      where k not in ('project_id','section_key','expected_version','body','task_id','owner_words'))
    or coalesce(p_input->>'project_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or coalesce(p_input->>'section_key','') !~ '^[a-z][a-z0-9_]*$'
    or not whimwren_private.project_board_int_v1(p_input->'expected_version')
    or (p_input ? 'body')=(p_input ? 'task_id')
    or (p_input ? 'body' and jsonb_typeof(p_input->'body') is distinct from 'string')
    or (p_input ? 'task_id' and (coalesce(p_input->>'task_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or length(btrim(coalesce(p_input->>'owner_words',''))) not between 1 and 500))
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_project:=(p_input->>'project_id')::uuid;
  v_key:=p_input->>'section_key';
  a:=whimwren_private.resolve_binding(p_token_hash,'context:write','project:'||v_project::text);
  if not whimwren_private.priority_merge_live_v1() then
    return jsonb_build_object('status','rejected','error_code','priority_not_live');
  end if;
  select x.* into b from whimwren_private.project_boards_v1 x
    where x.project_id=v_project and x.user_id=a.user_id for update;
  select x.* into s from whimwren_private.project_board_sections_v1 x
    where x.project_id=v_project and x.section_key=v_key;
  if b.project_id is null or s.project_id is null then
    return jsonb_build_object('status','rejected','error_code','section_not_found');
  end if;
  if b.board_state<>'open' then return jsonb_build_object('status','rejected','error_code','board_read_only'); end if;
  if s.locked then return jsonb_build_object('status','rejected','error_code','section_locked'); end if;
  if (p_input->>'expected_version')::integer<>s.version then
    return jsonb_build_object('status','rejected','error_code','version_conflict','version',s.version,'body',s.body);
  end if;
  select c.* into v_column from whimwren_private.project_board_columns_v1(v_project) c where c.key=v_key;

  if p_input ? 'body' then
    if v_column.kind<>'text' then return jsonb_build_object('status','rejected','error_code','task_column'); end if;
    v_body:=replace(p_input->>'body',chr(13)||chr(10),chr(10));
    if v_body<>'' and right(v_body,1)<>chr(10) then v_body:=v_body||chr(10); end if;
  else
    if v_column.kind<>'tasks' then return jsonb_build_object('status','rejected','error_code','text_column'); end if;
    select m.id,m.title into v_task from public.whimwren_memories m
      left join public.whimwren_project_resolution_v2 v on v.user_id=m.user_id and v.source_project_id=m.project_id
      where m.id=(p_input->>'task_id')::uuid and m.user_id=a.user_id and m.record_type='task'
        and coalesce(v.effective_project_id,m.project_id)=v_project;
    if not found then return jsonb_build_object('status','rejected','error_code','task_not_found'); end if;
    v_label:=left(v_task.id::text,8);
    if exists(select 1 from whimwren_private.priority_rows_v1(a.user_id) r
      where r.project_id=v_project and r.short_id=v_label) then
      return jsonb_build_object('status','rejected','error_code','task_already_placed');
    end if;
    -- The row takes the shape of the column's last table that has a 编号 cell.
    select btrim(l.line) into v_head from unnest(string_to_array(s.body,E'\n')) with ordinality l(line,n)
      where btrim(l.line) like '|%' and exists(select 1 from unnest(string_to_array(btrim(l.line),'|')) h(v)
        where btrim(h.v) in ('编号','任务号')) order by l.n desc limit 1;
    if v_head is null then return jsonb_build_object('status','rejected','error_code','task_table_missing'); end if;
    v_cells:=string_to_array(btrim(v_head,'|'),'|');
    foreach v_cell in array v_cells loop
      v_row:=v_row||'| '||case when btrim(v_cell) in ('编号','任务号') then v_label
        when btrim(v_cell) in ('事项','任务') then replace(regexp_replace(v_task.title,'[\r\n]+',' ','g'),'|','／')
        else '' end||' ';
    end loop;
    v_row:=v_row||'|';
    -- It goes right under the last line of that table, which is the last table of the column.
    select string_agg(x.line,E'\n' order by x.n) into v_body from (
      select l.line,l.n::numeric from unnest(string_to_array(s.body,E'\n')) with ordinality l(line,n)
      union all
      select v_row,(select max(l.n)+0.5 from unnest(string_to_array(s.body,E'\n')) with ordinality l(line,n)
        where btrim(l.line) like '|%')
    ) x;
  end if;
  if not whimwren_private.project_board_body_ok_v1(v_body,s.whole_file) then
    return jsonb_build_object('status','rejected','error_code','section_body_invalid');
  end if;
  v_version:=whimwren_private.project_board_edit_v1(v_project,v_key,v_body,s.locked,'agent:'||a.agent_name,
    case when p_input ? 'task_id' then 'Owner：'||btrim(p_input->>'owner_words') else '' end);
  update whimwren_private.project_boards_v1 x set content_version=x.content_version+1,
    updated_at=pg_catalog.clock_timestamp() where x.project_id=v_project;
  return jsonb_build_object('status','ok','section_key',v_key,'version',v_version);
end $fn$;

revoke all on function whimwren_private.project_board_columns_v1(uuid),
  whimwren_private.project_board_renumber_v1(uuid,text[]),whimwren_private.project_board_snapshot_v1(uuid),
  whimwren_private.project_board_add_section_v1(uuid,text,integer,text,text,text,boolean,boolean,text),
  public.whimwren_project_board_layout_set_v1(jsonb),public.whimwren_project_board_layout_v1(jsonb),
  public.whimwren_board_write_v1(text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.whimwren_project_board_layout_set_v1(jsonb),
  public.whimwren_project_board_layout_v1(jsonb) to authenticated;
-- Whoever may read the board over a connection may write it: the Worker gateway, under the name this database has for it.
do $grant$ declare v_role name; begin
  for v_role in select r.rolname from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(p.proacl) a join pg_catalog.pg_roles r on r.oid=a.grantee
    where p.oid='public.whimwren_board_read_v1(text,jsonb)'::pg_catalog.regprocedure and a.grantee<>p.proowner
  loop execute pg_catalog.format('grant execute on function public.whimwren_board_write_v1(text,jsonb) to %I',v_role); end loop;
end $grant$;

-- 6. The shared order reads where each default column stands and whether it is dispatched.
create or replace function whimwren_private.priority_order_v1(p_owner uuid, p_session text default null)
returns table(id uuid, project_id uuid, rank bigint, state text, tier text, hold text, reason jsonb, dispatch_rank bigint)
language sql security definer set search_path to '' set jit to 'off' as $fn$
  with recursive projects as materialized (
    -- Nothing is read while the switch is off.
    select null::uuid as project_id where whimwren_private.priority_merge_live_v1()
    union all
    select p.id from public.whimwren_projects p where (whimwren_private.priority_merge_live_v1()
        or p.id::text=current_setting('whimwren.priority_preview',true))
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
      h.dispatched as row_dispatched
    from own o left join hand h on h.id=o.id
  ), lanes as materialized (
    -- The two default task columns of each project: removed, their place when moved, and whether they are dispatched.
    select p.project_id,x.now_removed,x.later_removed,x.now_at,x.later_at,x.now_auto,x.later_auto,x.unplaced_auto,
      x.now_auto=x.later_auto and not x.now_removed and not x.later_removed and (
        (x.now_at is null and x.later_at is null) or (x.later_at>x.now_at and not exists(
          select 1 from whimwren_private.project_board_columns_v1(p.project_id) c
          join whimwren_private.project_board_sections_v1 s on s.project_id=p.project_id and s.section_key=c.key
          where c.kind='tasks' and s.position>x.now_at and s.position<x.later_at))) as together
    from (select distinct project_id from scored) p
    cross join lateral (
      select coalesce((d->'now'->>'removed')::boolean,false) as now_removed,
        coalesce((d->'later'->>'removed')::boolean,false) as later_removed,
        (d->'now'->>'position')::integer as now_at,(d->'later'->>'position')::integer as later_at,
        coalesce((d->'now'->>'dispatched')::boolean,u) as now_auto,
        coalesce((d->'later'->>'dispatched')::boolean,u) as later_auto,u as unplaced_auto
      from (select coalesce(max(r.default_columns::text)::jsonb,'{}'::jsonb) as d,
          coalesce(bool_and(r.dispatch_unplaced),true) as u
        from whimwren_private.project_board_rule_v1 r where r.project_id=p.project_id) q) x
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
      case when o.segment<>2 then null when b.tier=1 and not a.now_removed then '~now'
        when b.tier<>1 and not a.later_removed then '~later' when not a.now_removed then '~now'
        when not a.later_removed then '~later' else '~pending' end as lane,
      a.now_removed,a.later_removed,a.now_at,a.later_at,a.now_auto,a.later_auto,a.unplaced_auto,a.together,
      (p.id is not null) as focused,
      (o.segment=2 and o.state='todo' and o.kind in ('fix_pr','close_out')) is true as close_out,
      -- A hand-placed Task stays in its row whatever its state.
      case when o.completed then 5 when o.segment<>2 then 1 when o.state='waiting_owner' then 2
        when o.state='waiting_dependency' then 3 when o.state='paused' then 4 else 1 end as state_group
    from scored o join best b on b.id=o.id left join held_count h on h.needs=o.id
    left join lifted l on l.id=o.id left join pin p on p.id=o.id
    join lanes a on a.project_id is not distinct from o.project_id
  ), seated as (
    select q.*,y.auto,
      -- Dispatched columns by their place, then unplaced tasks that wait to be moved, then listed columns.
      case when y.auto then 1 when q.segment=2 then 2 else 3 end as grp,
      case when q.segment<>2 then q.column_position
        when q.together then coalesce(q.now_at,1000000000)
        when q.lane='~now' then coalesce(q.now_at,1000000000)
        when q.lane='~later' then coalesce(q.later_at,1000000000) else 1000000000 end as seat
    from placed q cross join lateral (select case when q.segment<>2 then q.row_dispatched
      when q.lane='~now' then q.now_auto when q.lane='~later' then q.later_auto else q.unplaced_auto end as auto) y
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
      x.n,(q.segment=2 and (q.focused or q.lifted_focus is not null)) desc,q.grp,q.seat,q.line_no,q.item,
      q.close_out desc,q.best_tier,q.score desc,q.manual desc,(q.holds_n>0) desc,q.created_at,q.id) as position
    from seated q join project_order x on x.project_id is not distinct from q.project_id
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
        'focus',nullif(r.focused,false),'column',r.row_column,'lane',r.lane,'dispatch',d.in_project,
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

-- 7. While the switch is on, computer keys read boards and no longer write them.
do $patch$
declare
  v_def text:=replace(pg_catalog.pg_get_functiondef(
    'whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_anchor text:=$a$  select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=p_project for update;
  if not found and p_op='import' then$a$;
begin
  if (length(v_def)-length(replace(v_def,replace(v_anchor,E'\r\n',E'\n'),'')))/length(replace(v_anchor,E'\r\n',E'\n'))<>1 then
    raise exception 'priority_board_patch_anchor';
  end if;
  execute replace(v_def,replace(v_anchor,E'\r\n',E'\n'),$n$  if p_op<>'section' and whimwren_private.priority_merge_live_v1() then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('key_write_retired'));
  end if;
$n$||replace(v_anchor,E'\r\n',E'\n'));
end $patch$;

-- 8. The new tool is answered like the other board tools.
do $patch$
declare
  v_def text:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$;
begin
  if (length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor)<>1 then
    raise exception 'priority_board_patch_anchor';
  end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_board_write' then return public.whimwren_board_write_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
-- 9. The page asks for the board as it orders only once the switch is on.
do $patch$
declare
  v_def text:=replace(pg_catalog.pg_get_functiondef('public.whimwren_project_board_v1(jsonb)'::regprocedure),E'\r\n',E'\n');
  v_anchor text:=$a$  return jsonb_build_object('status','ok','project',$a$;
begin
  if (length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor)<>1 then
    raise exception 'priority_board_patch_anchor';
  end if;
  execute replace(v_def,v_anchor,$r$  return (case when whimwren_private.priority_merge_live_v1() then '{"priority_live":true}'::jsonb
    else '{}'::jsonb end)||jsonb_build_object('status','ok','project',$r$);
end $patch$;
notify pgrst,'reload schema';
