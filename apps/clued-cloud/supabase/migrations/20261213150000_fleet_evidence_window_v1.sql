-- clued-release: fix 回岗与维护准入的证据窗口：fleet_selfcheck_v1 的 broker、Linux、自检三处节点证据新鲜度窗口从硬写 5 分钟改读 clued_private.fleet_evidence_max_age_v1()（20 分钟，≥ 2 × 最慢 10 分钟刷新周期）；心跳行 observed_at 的 5 分钟与各处 since_at 下限 greatest(since_at, now - 窗口) 原样保留
-- 任务 b684bc4d（PLAN-b684bc4d-return-window-20261213 §2 修法 A）。三项节点证据各按约 10 分钟刷新
-- （SwapBroker.cs WaitOne(TimeSpan.FromMinutes(10))、selfcheck.mjs SELFCHECK_REFRESH_MS、upgrade-mailbox.mjs VERSION_FACTS_REFRESH_MS），
-- 相位彼此独立，5 分钟窗口只能靠相位重叠：轮询回岗空等，cancel 与 repair_complete 的一次性判定直接误拒。
-- 20 分钟窗口下回岗最长空等约一个 broker 周期，一定通过；首装转合格、恢复租约、reserve 释放同样受益。
-- 窗口收成一处，契约测试 fleet-evidence-window-contract.test.mjs 锁住“窗口 ≥ 2 × 最大刷新周期”。

create or replace function clued_private.fleet_evidence_max_age_v1() returns interval
language sql immutable set search_path='' as $$ select interval '20 minutes' $$;
-- 私有辅助：与 clued_private 其余内部函数一致，不对任何角色开放（定义者身份的调用方不受影响）；发布探针据此核对。
revoke all on function clued_private.fleet_evidence_max_age_v1() from public,anon,authenticated,service_role,clued_worker_gateway;

-- 重定义 fleet_selfcheck_v1：只有 brokerObservedAt、linuxObservedAt、runtime.selfcheckAt 三处窗口改读函数；
-- 心跳行 e.observed_at 仍是 5 分钟（心跳每 60 秒一拍，5 分钟有 5 倍余量）；每个 since_at 下限原样保留。
create or replace function clued_private.fleet_selfcheck_v1(u uuid,node uuid,since_at timestamptz) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from clued_private.ci_nodes_v1 n
    join clued_private.ci_node_liveness_v1 l using(user_id,node_id)
    join clued_private.fleet_node_delivery_evidence_v1 e using(user_id,node_id)
    where n.user_id=u and n.node_id=node and e.binding_generation=n.binding_generation and e.registration_version=n.version
      and e.heartbeat_sequence=l.heartbeat_sequence and e.observed_at=l.last_heartbeat_at
      and e.observed_at between greatest(since_at,statement_timestamp()-interval '5 minutes') and statement_timestamp()
      and clued_private.fleet_time_v1(e.evidence->>'brokerObservedAt') between greatest(since_at,statement_timestamp()-clued_private.fleet_evidence_max_age_v1()) and statement_timestamp()
      and clued_private.fleet_time_v1(e.evidence->>'linuxObservedAt') between greatest(since_at,statement_timestamp()-clued_private.fleet_evidence_max_age_v1()) and statement_timestamp()
      and l.reported_state='NORMAL' and l.reported_service_running and e.evidence->>'windowsSourceSha256'=l.reported_source_sha256
      and e.evidence->>'linuxSourceSha256'=l.reported_source_sha256
      and e.evidence @> '{"linuxReady":true,"linuxConsistent":true,"acl":true,"connectionCarry":true,"operations":true,"processClearance":true}'
      and (case when e.runtime->>'selfcheckAt' ~ '^[0-9T:.Z+-]{20,40}$'
        then clued_private.fleet_time_v1(e.runtime->>'selfcheckAt') between greatest(since_at,statement_timestamp()-clued_private.fleet_evidence_max_age_v1()) and statement_timestamp()
        else false end))
$$;

-- 照 20261212040000_pr_c_queue_view_off_v1.sql §③ 的 pg_get_functiondef 复制法从主函数重建 inline 版
-- （换名 + statement_timestamp() 换 clock_timestamp()），心跳语句里首装转合格的内联自检判定跟主函数一致。
do $evidence_window_inline_rebuild$
declare body text:=pg_get_functiondef('clued_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)'::regprocedure);
begin
  if position('statement_timestamp()' in body)=0 or position('clued_private.fleet_selfcheck_v1' in body)=0 then
    raise exception 'evidence_window_selfcheck_anchor_mismatch'; end if;
  if position('clued_private.fleet_evidence_max_age_v1' in body)=0 then
    raise exception 'evidence_window_anchor_missing'; end if;
  execute replace(replace(body,'clued_private.fleet_selfcheck_v1','clued_private.fleet_selfcheck_inline_v1'),
    'statement_timestamp()','clock_timestamp()');
end $evidence_window_inline_rebuild$;

notify pgrst,'reload schema';
