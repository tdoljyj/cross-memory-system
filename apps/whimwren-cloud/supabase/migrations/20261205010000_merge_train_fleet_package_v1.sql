-- 合并排队页节点代号取通用包代号（任务 02bdc70a，PLAN-merge-queue-generation-20261204 §2.2 PR-A）。
-- M/20261204200000 的 ci_train_fleet_v1 从交付证据直接读 packageGeneration：那一行按 node_id 覆盖写，join 只按 node_id、user_id，
-- 不核登记版本与心跳，节点重装后会显示上一次登记的代号，有封存包可对上却没发证据时又显示空。“节点装的是哪个通用包”
-- 服务端只有一处判定：clued_private.fleet_node_package_v1（派活、接班、续期目标都读它），这里改读它的 version。
-- 只换 generation 一列；签名、security definer、search_path、其余字段与 M/20261204200000 相同。交付证据的 join 只为 selfcheck_at 保留。
-- 给不出代号即 null：页面写“代号未核实”，不显示本机升级计数（重装归 1），也不猜。
create or replace function clued_private.ci_train_fleet_v1(u uuid,p uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('name',f.name,'project_id',f.project_id,'status',f.status,
      'in_shift',f.status='in_shift','heartbeat_at',f.last_heartbeat_at,'silent',not clued_private.ci_node_live_v1(f.node_id),
      'generation',f.generation,'selfcheck_at',f.selfcheck_at) order by f.name,f.node_id),'[]'::jsonb)
  from (
    select n.node_id,n.project_id,n.name,l.last_heartbeat_at,
      nullif(clued_private.fleet_package_generation_v1(
        clued_private.fleet_node_package_v1(n.user_id,n.node_id)->>'version'),0) generation,
      case when jsonb_typeof(e.runtime->'selfcheckAt')='string' then e.runtime->>'selfcheckAt' end selfcheck_at,
      case when m.state in ('delisted','repair') then 'delisted'
        when n.state='pending' then 'not_installed'
        when n.state='active' and n.qualification_source is not null then 'in_shift'
        else 'off' end status
    from clued_private.ci_nodes_v1 n
    left join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id and l.user_id=n.user_id
    left join clued_private.fleet_node_delivery_evidence_v1 e on e.node_id=n.node_id and e.user_id=n.user_id
    left join clued_private.fleet_maintenance_v1 m on m.node_id=n.node_id and m.user_id=n.user_id
      and m.binding_generation=n.binding_generation
    where n.user_id=u and (p is null or n.project_id=p) and n.state not in ('retired','revoked') and n.revoked_at is null
      and not clued_private.ci_train_is_executor_v1(n.node_id)
  ) f
$$;
revoke all on function clued_private.ci_train_fleet_v1(uuid,uuid) from public,anon,authenticated,service_role,clued_worker_gateway;
