-- 节点安装事实随心跳上云，登记快照带出（任务 25282558 第 2 块；设计 D:/w/tmp/PLAN-ringwalk-20261210.md §2「现场状态从哪来：
-- 新增上报」与 §8「服务端」行；框架修订 28）。节点侧契约在 work/independent-ci-resident-v1/src/fleet-facts.mjs 顶部
-- （clued.independent-ci.fleet-facts/1）：Broker 以 SYSTEM 用已装代码采集，伴随进程心跳带可选键 fleet_facts。
-- 1. 心跳 ci_node_heartbeat_v1 收可选键 fleet_facts；其余键不变，未知键照旧拒。
-- 2. fleet_facts 是辅助观测：不是对象、contract 不对、observedAt 读不出都只是不存（整拍照收），门看到的就是“没有事实”。
--    不另设字节上限（规则「限值用通行默认」）；完整性由 facts_sha256 标定。
-- 3. 每节点只留最新一行（clued_private.fleet_node_facts_v1，主键 node_id）：心跳序号更新的一拍才覆盖；节点或用户删除时级联删。
--    只有一台节点的心跳（cardinality(v_nodes)=1）才存，事实不跨节点复制。
-- 4. 登记快照 fleet_delivery_registry_v1 的节点行（由 fleet_delivery_resident_rows_v1 生成）加 facts：{ value, observedAt, receivedAt, heartbeatSequence, factsSha256,
--    currentHeartbeat（是不是该节点最新一拍带来的）} 或 null（从没报过）。facts 是运行观测，与 residentSeen/packageVersion 同样
--    只加在输出的 nodes 上；快照令牌仍按原收件人行计算，发布 CAS 不变。锚点缺失或不唯一即整份迁移回滚。

-- 1. 每节点最新一行 -------------------------------------------------------------------------------

create table clued_private.fleet_node_facts_v1 (
  node_id uuid primary key references clued_private.ci_nodes_v1(node_id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  heartbeat_sequence bigint not null,
  received_at timestamptz not null,
  observed_at timestamptz not null,
  collector_version integer not null,
  facts_sha256 text not null check (facts_sha256 ~ '^[0-9a-f]{64}$'),
  facts jsonb not null check (jsonb_typeof(facts)='object')
);
alter table clued_private.fleet_node_facts_v1 enable row level security;
revoke all on clued_private.fleet_node_facts_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 2. 心跳收 fleet_facts ---------------------------------------------------------------------------

create function pg_temp.facts_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if length(anchor)=0 or (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'fleet_node_facts_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.facts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$v_runtime jsonb:=p_input->'fleet_runtime'; v_alerts jsonb:=p_input->'alerts';$a$,
$r$v_runtime jsonb:=p_input->'fleet_runtime'; v_alerts jsonb:=p_input->'alerts'; v_facts jsonb:=p_input->'fleet_facts';$r$);

select pg_temp.facts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  p_input:=p_input-'fleet_delivery'-'fleet_runtime'-'alerts';$a$,
$r$  p_input:=p_input-'fleet_delivery'-'fleet_runtime'-'alerts'-'fleet_facts';$r$);

select pg_temp.facts_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$a$,
$r$  if jsonb_typeof(v_facts)='object' and cardinality(v_nodes)=1
      and v_facts->>'contract'='clued.independent-ci.fleet-facts/1'
      and jsonb_typeof(v_facts->'collectorVersion')='number' and v_facts->>'collectorVersion' ~ '^[0-9]{1,9}$'
      and jsonb_typeof(v_facts->'observedAt')='string' and clued_private.fleet_time_v1(v_facts->>'observedAt') is not null then
    insert into clued_private.fleet_node_facts_v1 as existing
      (node_id,user_id,heartbeat_sequence,received_at,observed_at,collector_version,facts_sha256,facts)
    select n.node_id,b.user_id,l.heartbeat_sequence,v_now,clued_private.fleet_time_v1(v_facts->>'observedAt'),
      (v_facts->>'collectorVersion')::integer,encode(extensions.digest(v_facts::text,'sha256'),'hex'),v_facts
      from clued_private.ci_nodes_v1 n join clued_private.ci_node_liveness_v1 l using (node_id,user_id)
      where n.node_id=v_nodes[1] and n.user_id=b.user_id and n.revoked_at is null
    on conflict (node_id) do update set user_id=excluded.user_id,heartbeat_sequence=excluded.heartbeat_sequence,
      received_at=excluded.received_at,observed_at=excluded.observed_at,collector_version=excluded.collector_version,
      facts_sha256=excluded.facts_sha256,facts=excluded.facts
      where existing.heartbeat_sequence<=excluded.heartbeat_sequence;
  end if;
  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$r$);

-- 3. 登记快照的节点行带 facts --------------------------------------------------------------------
-- 改写节点行函数 fleet_delivery_resident_rows_v1（同签名、同 stable/非 definer），登记函数本体不动：发布门的接口探针
-- （release-migrations.mjs deliveryResidentRows）认的就是登记本体里调用这一函数的那一句。原两项原样保留，只多 facts。

create or replace function clued_private.fleet_delivery_resident_rows_v1(p_owner uuid,recipients jsonb)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(r.node||jsonb_build_object(
      'residentSeen',l.node_id is not null,
      'packageVersion',clued_private.fleet_node_package_v1(p_owner,(r.node->>'id')::uuid)->>'version',
      'facts',case when f.node_id is null then null else jsonb_build_object(
        'value',f.facts,'observedAt',f.observed_at,'receivedAt',f.received_at,'heartbeatSequence',f.heartbeat_sequence,
        'factsSha256',f.facts_sha256,'currentHeartbeat',l.heartbeat_sequence is not distinct from f.heartbeat_sequence) end)
    order by r.ord),'[]'::jsonb)
  from jsonb_array_elements(recipients) with ordinality r(node,ord)
  left join clued_private.ci_node_liveness_v1 l on l.user_id=p_owner and l.node_id=(r.node->>'id')::uuid
  left join clued_private.fleet_node_facts_v1 f on f.user_id=p_owner and f.node_id=(r.node->>'id')::uuid
$$;
revoke all on function clued_private.fleet_delivery_resident_rows_v1(uuid,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

drop function pg_temp.facts_patch(text,text,text);
