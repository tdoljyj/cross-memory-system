-- 重装复查当场读服务端：status 回包带 Broker 缓存里的同两项（fleet_target 取 fleet_update，on_duty 同续期的当班判定），
-- 调用方不再读 Broker 约每 10 分钟写一次的 renew-ci.json。只加字段，老客户端只取认识的键。
create function clued_private.ci_node_on_duty_v1(u uuid,p uuid,node uuid,binding uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select 1 from clued_private.ci_duty_holder_v1(u,p) h where h.node_id=node and h.binding_id=binding)
$$;
revoke all on function clued_private.ci_node_on_duty_v1(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role,clued_worker_gateway;

do $$
declare
  maintenance text:=pg_get_functiondef('clued_private.fleet_maintenance_request_v1(uuid,uuid,jsonb)'::regprocedure);
  maintenance_anchor text:=$a$'drain_confirmed_at',case when ready then clock_timestamp() end);$a$;
  renewal text:=pg_get_functiondef('public.clued_ci_connection_renew_v1(jsonb)'::regprocedure);
  renewal_anchor text:=$a$exists(select 1 from clued_private.ci_duty_holder_v1(u,p) h where h.node_id=n.node_id and h.binding_id=old.id)$a$;
begin
  if length(maintenance)-length(replace(maintenance,maintenance_anchor,''))<>length(maintenance_anchor)
    or length(renewal)-length(replace(renewal,renewal_anchor,''))<>length(renewal_anchor) then
    raise exception 'fleet_maintenance_status_live_target_anchor_mismatch';
  end if;
  execute replace(maintenance,maintenance_anchor,$r$'drain_confirmed_at',case when ready then clock_timestamp() end,
    'fleet_target',clued_private.fleet_probe_targets_v1(u,n.node_id)->'fleet_update',
    'on_duty',clued_private.ci_node_on_duty_v1(u,n.project_id,n.node_id,n.binding_id));$r$);
  execute replace(renewal,renewal_anchor,$r$clued_private.ci_node_on_duty_v1(u,p,n.node_id,old.id)$r$);
end $$;
