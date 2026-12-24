-- clued-release: breaking 删节点常驻队列视图 ci_node_queue_view_v1 表与 clued_merge_queue_resident_v1/ci_queue_report_v1：常驻旧路 PR-A/PR-B 起已关，新版 companion 不再上报
-- Task 53326f79 PR-C 迁移 2：节点队列视图退役。顺序是硬约束：先改写两个判定函数并重建 inline 副本，
-- 再从 CI 命令门去掉 ci_queue_report 分发支，最后才删表、校验函数、上报函数与常驻视图函数。
-- 心跳、续期、fleet 状态机、托管列车承重的一切（ci_failover_watchdog_view_v1、ci_failover_nodes_status_v1、
-- ci_failover_heartbeat_caller_v1、binding_role_handover_core 系、ci_renewal_handover_v1、fleet_role_lock_v1、
-- fleet_restore_resident_duty_v1、ci_node_on_duty_v1 与 ci_duty_* 全部、work_claim_ci_queue_join_v1、
-- work_claim_merge_*、merge_queue_* 底层、merge_slot_*）都不在本迁移里。

-- ① fleet_idle_v1：去掉队列视图回退分支，只留 fleet_node_delivery_evidence_v1.runtime->>'idle' 主判据；
-- 读不到证据行时按不空闲（coalesce 兜底 false），与原判定的“无回退即否”语义一致。
create or replace function clued_private.fleet_idle_v1(u uuid, node uuid) returns boolean
language sql stable set search_path='' as $$
  select not clued_private.fleet_node_busy_v1(node) and coalesce((
    select (e.runtime->>'idle')::boolean from clued_private.fleet_node_delivery_evidence_v1 e
    join clued_private.ci_nodes_v1 n using(node_id,user_id) join clued_private.ci_node_liveness_v1 l using(node_id,user_id)
    where e.node_id=node and e.user_id=u and e.registration_version=n.version and e.binding_generation=n.binding_generation
      and e.heartbeat_sequence=l.heartbeat_sequence and e.observed_at=l.last_heartbeat_at
      and e.observed_at between statement_timestamp()-interval '5 minutes' and statement_timestamp()),
    false)
$$;

-- ② fleet_selfcheck_v1：去掉对 ci_node_queue_view_v1 的 left join 和 (b) 分支（队列视图报的 PASS 不再算自检）。
create or replace function clued_private.fleet_selfcheck_v1(u uuid,node uuid,since_at timestamptz) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from clued_private.ci_nodes_v1 n
    join clued_private.ci_node_liveness_v1 l using(user_id,node_id)
    join clued_private.fleet_node_delivery_evidence_v1 e using(user_id,node_id)
    where n.user_id=u and n.node_id=node and e.binding_generation=n.binding_generation and e.registration_version=n.version
      and e.heartbeat_sequence=l.heartbeat_sequence and e.observed_at=l.last_heartbeat_at
      and e.observed_at between greatest(since_at,statement_timestamp()-interval '5 minutes') and statement_timestamp()
      and clued_private.fleet_time_v1(e.evidence->>'brokerObservedAt') between greatest(since_at,statement_timestamp()-interval '5 minutes') and statement_timestamp()
      and clued_private.fleet_time_v1(e.evidence->>'linuxObservedAt') between greatest(since_at,statement_timestamp()-interval '5 minutes') and statement_timestamp()
      and l.reported_state='NORMAL' and l.reported_service_running and e.evidence->>'windowsSourceSha256'=l.reported_source_sha256
      and e.evidence->>'linuxSourceSha256'=l.reported_source_sha256
      and e.evidence @> '{"linuxReady":true,"linuxConsistent":true,"acl":true,"connectionCarry":true,"operations":true,"processClearance":true}'
      and (case when e.runtime->>'selfcheckAt' ~ '^[0-9T:.Z+-]{20,40}$'
        then clued_private.fleet_time_v1(e.runtime->>'selfcheckAt') between greatest(since_at,statement_timestamp()-interval '5 minutes') and statement_timestamp()
        else false end))
$$;

-- ③ fleet_selfcheck_inline_v1：沿用 20261130150000 的 pg_get_functiondef 复制法，从改写后的 fleet_selfcheck_v1 重建
-- （换名 + statement_timestamp() 换 clock_timestamp()），心跳语句里内联的自检判定跟主函数一致。
do $pr_c_inline_rebuild$
declare body text:=pg_get_functiondef('clued_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)'::regprocedure);
begin
  if position('statement_timestamp()' in body)=0 or position('clued_private.fleet_selfcheck_v1' in body)=0 then
    raise exception 'pr_c_selfcheck_anchor_mismatch'; end if;
  execute replace(replace(body,'clued_private.fleet_selfcheck_v1','clued_private.fleet_selfcheck_inline_v1'),
    'statement_timestamp()','clock_timestamp()');
end $pr_c_inline_rebuild$;

-- ④ CI 命令门只去 ci_queue_report 这一支（b 与 hb 两种绑定形都认），其余一字不动；
-- 去完若体内仍留 ci_queue_report 字样（例如别的 op 名单）则报错停下，不猜。
do $pr_c_command_gate$
declare body text;
begin
  body:=pg_get_functiondef('clued_private.work_claim_ci_command_v1(text,jsonb)'::regprocedure);
  body:=regexp_replace(body, $re$\s*if op='ci_queue_report' then\s+return clued_private\.ci_queue_report_v1\([a-z_]+,p_input\);\s*end if;$re$, '', 'g');
  if position('ci_queue_report' in body)<>0 then
    raise exception 'pr_c_queue_report_branch_unexpected' using errcode='55000';
  end if;
  execute body;
end $pr_c_command_gate$;

-- ⑤ 对象删净：先删读/写队列视图的函数，再删校验函数，最后删表。
drop function if exists public.clued_merge_queue_resident_v1(jsonb);
drop function if exists clued_private.ci_queue_report_v1(public.clued_agent_bindings,jsonb);
drop function if exists clued_private.ci_node_queue_view_valid_v1(jsonb);
drop table if exists clued_private.ci_node_queue_view_v1;
notify pgrst,'reload schema';
