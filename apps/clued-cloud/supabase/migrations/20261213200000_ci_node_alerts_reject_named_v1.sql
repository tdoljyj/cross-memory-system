-- 心跳 alerts 被拒不点名（任务 c15fd2d4；设计 D:/w/tmp/PLAN-c15fd2d4-heartbeat-reject-20261213.md 最小改法第 1–3 条）。
-- 20261210100000_owner_node_alerts_v1 的契约第 1 条改为逐元素判定：alerts 不是数组仍整拍拒 ci_node_alerts_invalid；
-- 单条元素坏只跳过该条，合法条照收照落库、心跳活性照落，status:'ok' 回执加 alerts_rejected 数组
-- （按 index 排序、至多 20 条，每条 {index,kind,key,reason}；原因码 not_object/keys_mismatch/kind_empty/
-- kind_reserved/key_empty/text_empty/at_invalid）。拒绝另落 clued_private.ci_node_alert_reject_log_v1，
-- 清理并进 owner_node_alerts 的同一保留窗口；public.clued_ci_nodes_v1 每节点附 recent_alert_rejects（最近 10 条）。
-- 旧节点忽略回执多出的 alerts_rejected；旧服务端没有该字段时节点端保留原有隔离回退。

-- 1. 拒绝日志表 -------------------------------------------------------------------------------------

create table clued_private.ci_node_alert_reject_log_v1 (
  node_id uuid not null references clued_private.ci_nodes_v1(node_id) on delete cascade,
  beat_at timestamptz not null,
  idx integer not null,
  kind text,
  key text,
  reason text not null check (reason<>'')
);
create index ci_node_alert_reject_log_v1_node_idx on clued_private.ci_node_alert_reject_log_v1(node_id,beat_at desc);
alter table clued_private.ci_node_alert_reject_log_v1 enable row level security;
revoke all on clued_private.ci_node_alert_reject_log_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 2. 单条元素的判定：合法返回 null，否则返回 {kind?,key?,reason}（kind/key 只在读得出时给） ------------

create function clued_private.ci_node_alert_reject_v1(e jsonb) returns jsonb
language sql stable set search_path='' as $$
  select case
    when jsonb_typeof(e) is distinct from 'object' then
      jsonb_build_object('kind',case when jsonb_typeof(e->'kind')='string' then e->>'kind' end,
        'key',case when jsonb_typeof(e->'key')='string' then e->>'key' end,'reason','not_object')
    when (select array_agg(k order by k collate "C") from jsonb_object_keys(e) k)
        is distinct from array['at','key','kind','text'] then
      jsonb_build_object('kind',case when jsonb_typeof(e->'kind')='string' then e->>'kind' end,
        'key',case when jsonb_typeof(e->'key')='string' then e->>'key' end,'reason','keys_mismatch')
    when jsonb_typeof(e->'kind') is distinct from 'string' or e->>'kind'='' then
      jsonb_build_object('kind',e->>'kind','key',e->>'key','reason','kind_empty')
    when e->>'kind'='node-silent' then
      jsonb_build_object('kind',e->>'kind','key',e->>'key','reason','kind_reserved')
    when jsonb_typeof(e->'key') is distinct from 'string' or e->>'key'='' then
      jsonb_build_object('kind',e->>'kind','key',e->>'key','reason','key_empty')
    when jsonb_typeof(e->'text') is distinct from 'string' or e->>'text'='' then
      jsonb_build_object('kind',e->>'kind','key',e->>'key','reason','text_empty')
    when jsonb_typeof(e->'at') is distinct from 'string' or clued_private.fleet_time_v1(e->>'at') is null then
      jsonb_build_object('kind',e->>'kind','key',e->>'key','reason','at_invalid')
  end
$$;
revoke all on function clued_private.ci_node_alert_reject_v1(jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 3. 心跳：逐元素判定 ------------------------------------------------------------------------------

create function pg_temp.reject_named_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_node_alerts_reject_named_patch_anchor_mismatch: %',anchor; end if;
  execute replace(body,anchor,replacement);
end $$;

-- 3a. 校验块：只有 alerts 不是数组才整拍拒（raise 文本保留）。
select pg_temp.reject_named_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  if p_input ? 'alerts' and (jsonb_typeof(v_alerts) is distinct from 'array'
      or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(v_alerts)='array' then v_alerts else '[]'::jsonb end) e
        where jsonb_typeof(e) is distinct from 'object'
          or (select array_agg(k order by k collate "C") from jsonb_object_keys(
              case when jsonb_typeof(e)='object' then e else '{}'::jsonb end) k) is distinct from array['at','key','kind','text']
          or jsonb_typeof(e->'kind') is distinct from 'string' or e->>'kind'='' or e->>'kind'='node-silent'
          or jsonb_typeof(e->'key') is distinct from 'string' or e->>'key'=''
          or jsonb_typeof(e->'text') is distinct from 'string' or e->>'text'=''
          or jsonb_typeof(e->'at') is distinct from 'string' or clued_private.fleet_time_v1(e->>'at') is null)) then
    raise exception 'ci_node_alerts_invalid' using errcode='22023'; end if;$a$,
$r$  if p_input ? 'alerts' and jsonb_typeof(v_alerts) is distinct from 'array' then
    raise exception 'ci_node_alerts_invalid' using errcode='22023'; end if;$r$);

-- 3b. 落库块：合法条照收；坏条跳过并进拒绝日志表（告警 insert 的列清单文本保留）。
select pg_temp.reject_named_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$      select distinct on (n.node_id,e->>'kind',e->>'key')
        b.user_id,n.node_id,e->>'kind',e->>'key',e->>'text',clued_private.fleet_time_v1(e->>'at')
      from unnest(v_nodes) n(node_id) cross join jsonb_array_elements(v_alerts) e
      on conflict (node_id,kind,key) do update set last_seen_at=v_now,text=excluded.text;$a$,
$r$      select distinct on (n.node_id,e.value->>'kind',e.value->>'key')
        b.user_id,n.node_id,e.value->>'kind',e.value->>'key',e.value->>'text',clued_private.fleet_time_v1(e.value->>'at')
      from unnest(v_nodes) n(node_id)
      cross join lateral (select e.value from jsonb_array_elements(v_alerts) with ordinality e(value,ord)
        where clued_private.ci_node_alert_reject_v1(e.value) is null) e
      on conflict (node_id,kind,key) do update set last_seen_at=v_now,text=excluded.text;
    insert into clued_private.ci_node_alert_reject_log_v1(node_id,beat_at,idx,kind,key,reason)
      select n.node_id,v_now,r.ord-1,r.reject->>'kind',r.reject->>'key',r.reject->>'reason'
      from unnest(v_nodes) n(node_id)
      cross join lateral (select e.ord,clued_private.ci_node_alert_reject_v1(e.value) as reject
        from jsonb_array_elements(v_alerts) with ordinality e(value,ord)
        where clued_private.ci_node_alert_reject_v1(e.value) is not null) r;$r$);

-- 3c. 回执：status:'ok' 加 alerts_rejected（按 index 排序、至多 20 条；没有拒绝时为空数组）。
select pg_temp.reject_named_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$a$,
$r$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),
    'alerts_rejected',coalesce((select jsonb_agg(s.reject) from (
        select x.reject from (
          select e.ord,clued_private.ci_node_alert_reject_v1(e.value)||jsonb_build_object('index',e.ord-1) as reject
          from jsonb_array_elements(case when jsonb_typeof(v_alerts)='array' then v_alerts else '[]'::jsonb end) with ordinality e(value,ord)
          where clued_private.ci_node_alert_reject_v1(e.value) is not null) x
        order by x.ord limit 20) s),'[]'::jsonb),$r$);

-- 4. 节点列表：每节点附 recent_alert_rejects（最近 10 条，最新的在前） -------------------------------

select pg_temp.reject_named_patch('public.clued_ci_nodes_v1(jsonb)',
$a$    'nodes',coalesce((select jsonb_agg(clued_private.ci_node_view_v1(n) order by n.created_at,n.node_id)$a$,
$r$    'nodes',coalesce((select jsonb_agg(clued_private.ci_node_view_v1(n)||jsonb_build_object('recent_alert_rejects',coalesce((select jsonb_agg(s.reject) from (
          select jsonb_build_object('at',x.beat_at,'index',x.idx,'kind',x.kind,'key',x.key,'reason',x.reason) as reject
          from clued_private.ci_node_alert_reject_log_v1 x where x.node_id=n.node_id
          order by x.beat_at desc,x.idx desc limit 10) s),'[]'::jsonb))
      order by n.created_at,n.node_id)$r$);

-- 5. 保留：拒绝行并进 owner_node_alerts 的同一窗口（beat_at 在推送窗口之外的删；返回行数仍只数告警行） ----

create or replace function clued_private.retention_rule_owner_node_alerts_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with due as (
    select p_at-make_interval(hours=>(clued_private.ci_failover_rules_v1()->>'source_window_hours')::integer) as line),
  rejects_removed as (
    delete from clued_private.ci_node_alert_reject_log_v1 x using due where x.beat_at<due.line),
  removed as (
    delete from clued_private.owner_node_alerts_v1 a using due
     where a.last_seen_at<due.line
       and a.id in (select x.id from clued_private.owner_node_alerts_v1 x where x.last_seen_at<due.line limit 5000)
    returning 1)
  select count(*)::integer from removed
$$;

notify pgrst,'reload schema';
