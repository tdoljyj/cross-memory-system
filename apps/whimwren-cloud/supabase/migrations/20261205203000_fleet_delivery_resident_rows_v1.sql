-- 登记快照（fleet_delivery_registry_v1）的节点行加两项，供发布预检判断“节点入口资产超过旧常驻下载上限时，登记里还有没有老节点”
-- （任务 c8e981aa；D:/w/tmp/PLAN-fleet-asset-size-cap-20261205.md §2.4 第二层）：
--   residentSeen    该节点的常驻是否上报过（有没有心跳行）。从未上报的节点没有旧常驻，首装直接是新代码，不计。
--   packageVersion  节点持有的包代号，取自唯一判定 fleet_node_package_v1 的 version；判不出为 null。
-- 两项是运行观测，只加在快照输出的 nodes 上；快照令牌仍按原收件人行计算，发布 CAS 不变。锚点缺失或不唯一即整份迁移回滚。

create function clued_private.fleet_delivery_resident_rows_v1(p_owner uuid,recipients jsonb)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(r.node||jsonb_build_object(
      'residentSeen',l.node_id is not null,
      'packageVersion',clued_private.fleet_node_package_v1(p_owner,(r.node->>'id')::uuid)->>'version')
    order by r.ord),'[]'::jsonb)
  from jsonb_array_elements(recipients) with ordinality r(node,ord)
  left join clued_private.ci_node_liveness_v1 l on l.user_id=p_owner and l.node_id=(r.node->>'id')::uuid
$$;
revoke all on function clued_private.fleet_delivery_resident_rows_v1(uuid,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

create function pg_temp.resident_rows_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if length(anchor)=0 or (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'fleet_delivery_resident_rows_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.resident_rows_patch('clued_private.fleet_delivery_registry_v1(jsonb)',
$a$'observedAt',now_at,'complete',true,'nodes',recipients,$a$,
$r$'observedAt',now_at,'complete',true,'nodes',clued_private.fleet_delivery_resident_rows_v1(identity.user_id,recipients),$r$);

drop function pg_temp.resident_rows_patch(text,text,text);
