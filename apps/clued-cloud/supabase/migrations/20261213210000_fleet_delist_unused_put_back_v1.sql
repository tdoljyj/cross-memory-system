-- clued-release: fix 摘牌后升级或重装被拒、无人推进的节点由服务端 tick 放回在岗并告警：摘牌满 2 小时仍未启动验证、现装包回执未变、包分类 current/previous、自检通过且 STANDBY 未持有时放回（FLEET_DELIST_RETURNED_UNUSED）；放不回发 FLEET_DELIST_STUCK；放回只一个实现 fleet_delist_put_back_v1，cancel 与 tick 共用
-- 任务 d218dd64（PLAN-d218dd64-delist-put-back-20261213 §2）。节点被摘牌后升级（SwapBroker 原地路径）或重装（package-lifecycle before-remove）
-- 中途被拒，节点侧没有任何客户端发 cancel，verify_started_at 恒为 null，45 分钟验证告警永不触发，只剩 24 小时后的 FLEET_MAINTENANCE_TIMEOUT。
-- 服务端 tick 是唯一覆盖全部被拒原因且不碰冻结通道的一处。
--
-- 为什么 tick 放回是安全的（DESK 复核点）：cancel 命令的清理许可要“发送意图、工作租约或准入安静期答复”之一，三者都带时间窗
-- （landing 5 分钟、安静期若干秒），摘牌 2 小时后必不满足，tick 不能复用。替代证据三条同时成立才放回：
--   ① 现装包回执（fleet_node_delivery_evidence_v1.installReceiptSha256）仍等于摘牌时的 initial_receipt：节点上没有任何安装发生过，没有半装状态；
--   ② fleet_node_package_v1 分类为 current/previous，且 fleet_selfcheck_v1(u,node,started_at) 为真（20 分钟窗内 broker/Linux/自检证据新鲜、心跳新鲜）、
--      liveness 为 STANDBY 且 not-held：节点此刻活着、健康、没有在跑工作；
--   ③ 摘牌满 2 小时（沿用 drainMaxMinutes=120 与 reinstall_pause_until 的 2 小时），verify_started_at is null（没有任何一方在推进）。
-- 回执一旦变了（有安装发生）走原有 verify_started 分支，不在此放回。不满足时不动状态，只发一次 FLEET_DELIST_STUCK。
-- 另：规划写的“把 45 分钟 FLEET_VERIFY_TIMEOUT 的 t-verify_started_at 改成 coalesce”未采用：从未验证的行已由本迁移的 2 小时 STUCK 覆盖，
-- 改 45 分钟条件会让被拒行在 45 分钟即告警，与 2 小时阈值冲突。

create function clued_private.fleet_delist_put_back_v1(u uuid,pr uuid,node uuid,payload jsonb) returns uuid
language plpgsql volatile set search_path='' as $$
declare r uuid;
begin
  r:=clued_private.ci_receipt_v1(u,pr,'fleet_delist_cancel',node::text,payload);
  update clued_private.fleet_maintenance_v1 set state='returned',receipt_id=r where node_id=node;
  return r;
end $$;
revoke all on function clued_private.fleet_delist_put_back_v1(uuid,uuid,uuid,jsonb) from public,anon,authenticated,service_role,clued_worker_gateway;

create function pg_temp.put_back_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'fleet_delist_put_back_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- cancel 分支：放回改调共用函数。
select pg_temp.put_back_patch('clued_private.fleet_maintenance_request_v1(uuid,uuid,jsonb)',
$a$        r:=clued_private.ci_receipt_v1(u,n.project_id,'fleet_delist_cancel',n.node_id::text,input);
        update clued_private.fleet_maintenance_v1 set state='returned',receipt_id=r where node_id=n.node_id;$a$,
$r$        r:=clued_private.fleet_delist_put_back_v1(u,n.project_id,n.node_id,input);$r$);

-- tick：摘牌后无人推进的放回与告警，插在“已验证后回岗”分支之前（回执已变的行先走原 verify_started 分支）。
select pg_temp.put_back_patch('clued_private.fleet_maintenance_tick_v1(uuid)',
$a$    elsif m.state='delisted' and not m.owner_repair_required and m.verify_started_at is not null$a$,
$r$    elsif m.state='delisted' and m.verify_started_at is null and not m.owner_repair_required
      and m.method in ('in_place','reinstall') and t-m.started_at>=interval '2 hours' then
      select project_id into pr from clued_private.ci_nodes_v1 where node_id=m.node_id;
      if m.initial_receipt is not null
        and exists(select 1 from clued_private.fleet_node_delivery_evidence_v1 e where e.node_id=m.node_id
          and e.binding_generation=m.binding_generation and e.evidence->>'installReceiptSha256'=m.initial_receipt)
        and clued_private.fleet_node_package_v1(u,m.node_id)->>'classification' in ('current','previous')
        and clued_private.fleet_selfcheck_v1(u,m.node_id,m.started_at)
        and exists(select 1 from clued_private.ci_node_liveness_v1 l where l.node_id=m.node_id
          and l.reported_mode='STANDBY' and l.reported_probe='not-held') then
        perform clued_private.fleet_delist_put_back_v1(u,pr,m.node_id,
          jsonb_build_object('operation_id',m.operation_id,'grant_id',m.grant_id,'principal','server_watchdog'));
        r:=clued_private.ci_failover_alert_v1(u,'FLEET_DELIST_RETURNED_UNUSED',m.operation_id::text,jsonb_build_object('node',m.node_id));
        if r is not null then perform clued_private.ci_failover_note_v1(u,r,'FLEET_DELIST_RETURNED_UNUSED','摘牌后无人推进，已放回在岗',
          '节点 '||m.node_id||' 摘牌后 2 小时无人推进，已放回在岗。'); end if;
      elsif not exists(select 1 from public.clued_audit_receipts a where a.user_id=u and a.operation='ci_admission_failover_alert'
          and a.metadata->>'receipt_kind'='FLEET_DELIST_STUCK' and a.metadata->>'reason'=m.operation_id::text) then
        r:=clued_private.ci_failover_alert_v1(u,'FLEET_DELIST_STUCK',m.operation_id::text,jsonb_build_object('node',m.node_id));
        if r is not null then perform clued_private.ci_failover_note_v1(u,r,'FLEET_DELIST_STUCK','摘牌后无人推进且放不回',
          '节点 '||m.node_id||' 摘牌后 2 小时无人推进，自检或回执不满足放回条件，需要处理。'); end if;
      end if;
    elsif m.state='delisted' and not m.owner_repair_required and m.verify_started_at is not null$r$);

notify pgrst,'reload schema';
