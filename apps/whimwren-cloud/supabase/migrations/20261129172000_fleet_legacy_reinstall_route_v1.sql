-- 探询只提供重装资格提示。实际摘牌仍须核对当前 Grant、操作号和排空状态。
create or replace function clued_private.fleet_reinstall_eligible_v1(m clued_private.fleet_maintenance_v1, target uuid)
returns boolean language sql immutable set search_path='' as $$
  select target is not null and not coalesce((m).owner_repair_required,false) and
    (coalesce((m).state,'available') in ('available','returned') or
      coalesce((m).state='delisted' and ((m).method='reinstall' or
        ((m).method='handover' and (m).grant_id=target)),false))
$$;

-- legacy 也需要 fleet_update 的重装字段。保留 fleet_target 的既有放行条件。
do $$
declare
  probe text:=pg_get_functiondef('clued_private.fleet_probe_targets_v1(uuid,uuid)'::regprocedure);
  anchor text:=$a$  if info->>'classification'='legacy' then return jsonb_build_object('fleet_target',target); end if;$a$;
  patched text:=replace(probe,anchor,'');
begin
  if length(probe)-length(patched)<>length(anchor) then
    raise exception 'fleet_legacy_reinstall_probe_anchor_mismatch';
  end if;
  execute patched;
end $$;

-- 有封存记录即可探询重装目标，列车仍按节点到位情况切换规则。
do $$
declare
  renewal text:=pg_get_functiondef('public.clued_ci_connection_renew_v1(jsonb)'::regprocedure);
  anchor text:=$a$case when clued_private.fleet_sealed_rule_active_v1(u)
          then clued_private.fleet_probe_targets_v1(u,n.node_id)$a$;
  replacement text:=$r$case when exists(select 1 from clued_private.fleet_seals_v1(u))
          then clued_private.fleet_probe_targets_v1(u,n.node_id)$r$;
begin
  if length(renewal)-length(replace(renewal,anchor,''))<>length(anchor) then
    raise exception 'fleet_legacy_reinstall_renew_anchor_mismatch';
  end if;
  execute replace(renewal,anchor,replacement);
end $$;
