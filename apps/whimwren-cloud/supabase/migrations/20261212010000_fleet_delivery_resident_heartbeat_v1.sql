-- 登记快照的节点行带最后心跳时刻（任务 25282558 返修；设计 D:/w/tmp/PLAN-25282558-gate-fix-20261211.md「一、心跳新鲜判据」）。
-- 出包前逐环演算（delivery-preflight.mjs fleetRingwalk）要判“这台节点的心跳新不新鲜”：不能拿 facts.receivedAt 当心跳时刻——
-- 节点照发心跳却不带 facts 时（Broker 的 facts 读不出），receivedAt 停在旧拍。这里把 ci_node_liveness_v1.last_heartbeat_at
-- 带出为 lastHeartbeatAt（库时钟，与名册 observedAt 同源；没有 liveness 行为 null）。
-- 20261210200000 已上生产，故另写本迁移：同签名、同 stable/非 definer，原有 residentSeen、packageVersion、facts 三项原样，只多一项。

create or replace function clued_private.fleet_delivery_resident_rows_v1(p_owner uuid,recipients jsonb)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(r.node||jsonb_build_object(
      'residentSeen',l.node_id is not null,
      'lastHeartbeatAt',l.last_heartbeat_at,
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
