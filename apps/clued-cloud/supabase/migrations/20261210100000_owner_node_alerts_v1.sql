-- 节点告警随心跳上云，并入 Owner 确认请求的同一条 Web Push（任务 d324c74e；设计 D:/w/tmp/PLAN-notify-delivery-20261210.md
-- 方案乙第二节第 2、3 条；框架修订 27）。节点侧与本迁移照同一份契约：
-- 1. 心跳 ci_node_heartbeat_v1 的载荷加可选键 alerts：数组，元素恰为 {kind,key,text,at}，四个都是非空字符串，at 是 ISO 时间
--    （fleet_time_v1 读得出）。缺省或空数组 = 没有告警；其余键不变，未知键照旧拒。坏的 alerts 整拍拒（同 fleet_runtime）。
-- 2. 告警行按 (节点, kind, key) 去重：同一件事节点每拍都报，只写一行、只推一次。
-- 3. 节点失联不由节点报：云端照 ci_failover_rules_v1() 的 silence_minutes（合并队列视图的 silent 同一判法：
--    now-last_heartbeat_at>silence_minutes）判，Worker 每一拍取待通知时写成 kind='node-silent' 的告警行，
--    key 是最后一次心跳的时刻，所以同一段失联只一行；节点回来了（最后心跳变了）这一行就不再推。
--    'node-silent' 留给云端，节点报这个 kind 被拒。
-- 4. clued_owner_notify_due_v1 把未送达的告警行并进同一个 requests 数组（同一形状 {request_id,notice,devices}），
--    Worker（owner-notify.ts）与 service worker 都不改；送达照记 owner_notify_deliveries_v1（新列 alert_id）。
--    notice 只用 service worker 读的 what（标题：哪台节点、什么事）与 expires_text（正文：北京时间几点）。
-- 5. 推送窗口：告警行与失联都只推 source_window_hours（规则里节点在线窗口）之内的，Owner 晚开设备也不会被旧事刷屏。
-- 6. 保留（retention-classes.json 里 class=rule）：每段失联、每个新 key 各一行，只增，由每日清理 retention_sweep_v1 调
--    retention_rule_owner_node_alerts_v1 删。推送按 created_at 判窗口；清理删 last_seen_at（节点最后一次报这件事的时刻，
--    心跳每拍照报即刷新）已在同一窗口外的行。created_at<=last_seen_at，删的行早已不在推送窗口里；节点每拍还在报的行不删，
--    所以不会删掉又插成新行、再推一次（节点给的 at 每拍可以不同，不拿它判）。送达记录随告警行级联删。

-- 1. 告警行 -------------------------------------------------------------------------------------

create table clued_private.owner_node_alerts_v1 (
  id uuid primary key default extensions.gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  node_id uuid not null references clued_private.ci_nodes_v1(node_id) on delete cascade,
  kind text not null check (kind<>''),
  key text not null check (key<>''),
  text text not null check (text<>''),
  reported_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  -- 节点最后一次报这件事的时刻（失联行就是写入时刻）；不建索引，心跳每拍刷新它是 HOT 更新。
  last_seen_at timestamptz not null default clock_timestamp(),
  unique (node_id,kind,key)
);
create index owner_node_alerts_v1_created_idx on clued_private.owner_node_alerts_v1(created_at,id);
alter table clued_private.owner_node_alerts_v1 enable row level security;
revoke all on clued_private.owner_node_alerts_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 2. 送达照记一张表：一行要么是确认请求，要么是告警行 ------------------------------------------

alter table clued_private.owner_notify_deliveries_v1 drop constraint owner_notify_deliveries_v1_pkey;
alter table clued_private.owner_notify_deliveries_v1 alter column request_id drop not null;
alter table clued_private.owner_notify_deliveries_v1 add constraint owner_notify_deliveries_v1_request_id_key unique (request_id);
alter table clued_private.owner_notify_deliveries_v1
  add column alert_id uuid references clued_private.owner_node_alerts_v1(id) on delete cascade;
alter table clued_private.owner_notify_deliveries_v1 add constraint owner_notify_deliveries_v1_alert_id_key unique (alert_id);
alter table clued_private.owner_notify_deliveries_v1 add constraint owner_notify_deliveries_v1_subject_check
  check (num_nonnulls(request_id,alert_id)=1);

-- 3. 心跳收 alerts ------------------------------------------------------------------------------

create function pg_temp.alerts_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'owner_node_alerts_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.alerts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$v_runtime jsonb:=p_input->'fleet_runtime';$a$,
$r$v_runtime jsonb:=p_input->'fleet_runtime'; v_alerts jsonb:=p_input->'alerts';$r$);

select pg_temp.alerts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  p_input:=p_input-'fleet_delivery'-'fleet_runtime';$a$,
$r$  if p_input ? 'alerts' and (jsonb_typeof(v_alerts) is distinct from 'array'
      or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(v_alerts)='array' then v_alerts else '[]'::jsonb end) e
        where jsonb_typeof(e) is distinct from 'object'
          or (select array_agg(k order by k collate "C") from jsonb_object_keys(
              case when jsonb_typeof(e)='object' then e else '{}'::jsonb end) k) is distinct from array['at','key','kind','text']
          or jsonb_typeof(e->'kind') is distinct from 'string' or e->>'kind'='' or e->>'kind'='node-silent'
          or jsonb_typeof(e->'key') is distinct from 'string' or e->>'key'=''
          or jsonb_typeof(e->'text') is distinct from 'string' or e->>'text'=''
          or jsonb_typeof(e->'at') is distinct from 'string' or clued_private.fleet_time_v1(e->>'at') is null)) then
    raise exception 'ci_node_alerts_invalid' using errcode='22023'; end if;
  p_input:=p_input-'fleet_delivery'-'fleet_runtime'-'alerts';$r$);

select pg_temp.alerts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$a$,
$r$  if jsonb_typeof(v_alerts)='array' and jsonb_array_length(v_alerts)>0 then
    insert into clued_private.owner_node_alerts_v1(user_id,node_id,kind,key,text,reported_at)
      select distinct on (n.node_id,e->>'kind',e->>'key')
        b.user_id,n.node_id,e->>'kind',e->>'key',e->>'text',clued_private.fleet_time_v1(e->>'at')
      from unnest(v_nodes) n(node_id) cross join jsonb_array_elements(v_alerts) e
      on conflict (node_id,kind,key) do update set last_seen_at=v_now;
  end if;
  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$r$);

-- 4. 待通知并入告警行与失联 -----------------------------------------------------------------------

-- 一条告警行的提醒：标题说清是哪台节点、什么事；正文写北京时间。service worker 只读 what 与 expires_text。
create function clued_private.owner_node_alert_notice_v1(a clued_private.owner_node_alerts_v1) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'what','节点 '||n.name||case when a.kind='node-silent' then ' 失联：' else '：' end||a.text,
    'expires_text',case when a.kind='node-silent' then '最后一次心跳：北京时间 ' else '节点报于北京时间 ' end
      ||to_char((a.reported_at at time zone 'UTC')+interval '8 hours','YYYY-MM-DD HH24:MI'),
    'kind',a.kind,'node',n.name)
  from clued_private.ci_nodes_v1 n where n.node_id=a.node_id
$$;

create or replace function public.clued_owner_notify_due_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  bearer text := nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_vapid clued_private.owner_notify_vapid_v1%rowtype;
  v_now timestamptz:=clock_timestamp();
  v_silence interval:=make_interval(mins=>(clued_private.ci_failover_rules_v1()->>'silence_minutes')::integer);
  v_window interval:=make_interval(hours=>(clued_private.ci_failover_rules_v1()->>'source_window_hours')::integer);
begin
  if current_setting('role',true) is distinct from 'clued_worker_gateway'
     or bearer is null or bearer !~* '^Bearer [^[:space:]]+$'
     or p_token_hash is distinct from encode(sha256(convert_to(substr(bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501';
  end if;
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k
        where k not in ('vapid','wake_url'))
      or (jsonb_typeof(p_input)='object' and p_input ? 'wake_url' and (jsonb_typeof(p_input->'wake_url') is distinct from 'string'
        or p_input->>'wake_url' !~ '^https://[a-z0-9.-]+/api/owner-notify/wake$'))
      or (jsonb_typeof(p_input)='object' and p_input ? 'vapid' and (jsonb_typeof(p_input->'vapid') is distinct from 'object'
        or (select array_agg(k order by k collate "C") from jsonb_object_keys(
            case when jsonb_typeof(p_input->'vapid')='object' then p_input->'vapid' else '{}'::jsonb end) k)
          is distinct from array['private_key','public_key']
        or jsonb_typeof(p_input->'vapid'->'public_key') is distinct from 'string'
        or p_input->'vapid'->>'public_key' !~ '^B[A-Za-z0-9_-]{86}$'
        or jsonb_typeof(p_input->'vapid'->'private_key') is distinct from 'string'
        or p_input->'vapid'->>'private_key' !~ '^[A-Za-z0-9_-]{43}$')) then
    raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  if p_input ? 'vapid' then
    insert into clued_private.owner_notify_vapid_v1(id,public_key,private_key)
      values(true,p_input->'vapid'->>'public_key',p_input->'vapid'->>'private_key')
      on conflict (id) do nothing;
  end if;
  -- The Worker's own address, as it last handed it in: the wake trigger below posts to it.
  if p_input ? 'wake_url' then
    insert into clued_private.owner_notify_wake_url_v1(id,wake_url) values(true,p_input->>'wake_url')
      on conflict (id) do update set wake_url=excluded.wake_url,updated_at=clock_timestamp();
  end if;
  -- 失联：在册节点的最后一次心跳已过沉默线、仍在在线窗口内，这一段失联写成一行（key=最后心跳时刻）。
  insert into clued_private.owner_node_alerts_v1(user_id,node_id,kind,key,text,reported_at)
    select n.user_id,n.node_id,'node-silent',
      to_char(l.last_heartbeat_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      '超过 '||(clued_private.ci_failover_rules_v1()->>'silence_minutes')||' 分钟没收到心跳',l.last_heartbeat_at
    from clued_private.ci_nodes_v1 n join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id and l.user_id=n.user_id
    where n.state not in ('retired','revoked') and v_now-l.last_heartbeat_at>v_silence and v_now-l.last_heartbeat_at<v_window
    on conflict (node_id,kind,key) do nothing;
  select * into v_vapid from clued_private.owner_notify_vapid_v1 where id;
  return jsonb_build_object('status','ok',
    'vapid',case when v_vapid.id is null then null
      else jsonb_build_object('public_key',v_vapid.public_key,'private_key',v_vapid.private_key) end,
    'requests',coalesce((select jsonb_agg(jsonb_build_object('request_id',r.id,
        'notice',clued_private.owner_request_notice_v1(r),
        'devices',(select jsonb_agg(jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth)
            order by s.created_at,s.endpoint)
          from clued_private.owner_notify_subscriptions_v1 s where s.user_id=r.user_id)) order by r.created_at,r.id)
      from clued_private.owner_requests_v1 r
      where r.status='pending' and r.expires_at>clock_timestamp()
        and exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=r.user_id)
        and not exists(select 1 from clued_private.owner_notify_deliveries_v1 d
          where d.request_id=r.id and d.first_sent_at is not null)),'[]'::jsonb)
    ||coalesce((select jsonb_agg(jsonb_build_object('request_id',a.id,
        'notice',clued_private.owner_node_alert_notice_v1(a),
        'devices',(select jsonb_agg(jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth)
            order by s.created_at,s.endpoint)
          from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)) order by a.created_at,a.id)
      from clued_private.owner_node_alerts_v1 a
      where a.created_at>v_now-v_window
        and exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id)
        and not exists(select 1 from clued_private.owner_notify_deliveries_v1 d
          where d.alert_id=a.id and d.first_sent_at is not null)
        -- 失联那一行只在这一段失联还没结束时推：节点回来了（最后心跳变了）或退役了就不推。
        and (a.kind<>'node-silent' or exists(select 1 from clued_private.ci_nodes_v1 n
          join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id and l.user_id=n.user_id
          where n.node_id=a.node_id and n.state not in ('retired','revoked') and l.last_heartbeat_at=a.reported_at))),
      '[]'::jsonb));
end $$;

-- 5. 回报送达：请求号要么是确认请求，要么是告警行 ---------------------------------------------------

create or replace function public.clued_owner_notify_report_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  bearer text := nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_item jsonb; v_user uuid; v_sent integer; v_recorded integer:=0; v_at timestamptz:=clock_timestamp();
  v_id uuid; v_alert boolean;
begin
  if current_setting('role',true) is distinct from 'clued_worker_gateway'
     or bearer is null or bearer !~* '^Bearer [^[:space:]]+$'
     or p_token_hash is distinct from encode(sha256(convert_to(substr(bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501';
  end if;
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k
        where k<>'results')
      or jsonb_typeof(p_input->'results') is distinct from 'array' then
    raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    if jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
    if (select array_agg(k order by k collate "C") from jsonb_object_keys(v_item) k)
          is distinct from array['error','gone','ok','request_id']
        or jsonb_typeof(v_item->'request_id') is distinct from 'string'
        or v_item->>'request_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or jsonb_typeof(v_item->'ok') is distinct from 'array' or jsonb_typeof(v_item->'gone') is distinct from 'array'
        or exists(select 1 from jsonb_array_elements(
            case when jsonb_typeof(v_item->'ok')='array' then v_item->'ok' else '[]'::jsonb end
            ||case when jsonb_typeof(v_item->'gone')='array' then v_item->'gone' else '[]'::jsonb end) x
          where jsonb_typeof(x) is distinct from 'string')
        or jsonb_typeof(v_item->'error') not in ('string','null') then
      raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  end loop;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    v_id:=(v_item->>'request_id')::uuid; v_alert:=false;
    select r.user_id into v_user from clued_private.owner_requests_v1 r where r.id=v_id;
    if not found then
      select a.user_id into v_user from clued_private.owner_node_alerts_v1 a where a.id=v_id;
      if not found then continue; end if;
      v_alert:=true;
    end if;
    perform clued_private.owner_grant_lock_v1(v_user);
    delete from clued_private.owner_notify_subscriptions_v1 s
      where s.user_id=v_user and s.endpoint in (select jsonb_array_elements_text(v_item->'gone'));
    update clued_private.owner_notify_subscriptions_v1 s set last_ok_at=v_at
      where s.user_id=v_user and s.endpoint in (select jsonb_array_elements_text(v_item->'ok'));
    get diagnostics v_sent=row_count;
    if v_alert then
      insert into clued_private.owner_notify_deliveries_v1 as d(alert_id,first_sent_at,devices,last_error,updated_at)
        values(v_id,case when v_sent>0 then v_at end,v_sent,v_item->>'error',v_at)
        on conflict (alert_id) do update set first_sent_at=coalesce(d.first_sent_at,excluded.first_sent_at),
          devices=greatest(d.devices,excluded.devices),last_error=excluded.last_error,updated_at=excluded.updated_at;
    else
      insert into clued_private.owner_notify_deliveries_v1 as d(request_id,first_sent_at,devices,last_error,updated_at)
        values(v_id,case when v_sent>0 then v_at end,v_sent,v_item->>'error',v_at)
        on conflict (request_id) do update set first_sent_at=coalesce(d.first_sent_at,excluded.first_sent_at),
          devices=greatest(d.devices,excluded.devices),last_error=excluded.last_error,updated_at=excluded.updated_at;
    end if;
    v_recorded:=v_recorded+1;
  end loop;
  return jsonb_build_object('status','ok','recorded',v_recorded);
end $$;

-- 6. 保留规则 ----------------------------------------------------------------------------------

-- 每日清理按名字找到它：删节点最后一次报已在推送窗口（source_window_hours）外的告警行，每次至多 5000 行，返回行数。
-- 条件也写在 delete 自己的 where 里：清理与心跳刷新撞上时按刷新后的行再判一次，刚报过的不删。
create function clued_private.retention_rule_owner_node_alerts_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with due as (
    select p_at-make_interval(hours=>(clued_private.ci_failover_rules_v1()->>'source_window_hours')::integer) as line),
  removed as (
    delete from clued_private.owner_node_alerts_v1 a using due
     where a.last_seen_at<due.line
       and a.id in (select x.id from clued_private.owner_node_alerts_v1 x where x.last_seen_at<due.line limit 5000)
    returning 1)
  select count(*)::integer from removed
$$;

revoke all on function clued_private.owner_node_alert_notice_v1(clued_private.owner_node_alerts_v1)
  from public,anon,authenticated,service_role,clued_worker_gateway;
revoke all on function clued_private.retention_rule_owner_node_alerts_v1(timestamptz)
  from public,anon,authenticated,service_role,clued_worker_gateway;
