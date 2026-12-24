-- 任务 a1710ee1：四条旧定时作业改为每 10 分钟、分钟错开（尾数 1、2、3、4）。
-- 到期凭据不再靠清扫生效：存活判定与存储连接查询直接读到期时间。
-- 接班与租约回收在真有活时仍由节点心跳及时触发；没活时只读，不写、不锁行。
-- 不建表、不建索引、不增列。发布时整个文件在一个事务里执行。

-- 1. 到期即拒。只会让可用时间变短：原条件一字不减，另加两个到期条件。
create or replace function whimwren_private.binding_live_v1(b public.whimwren_agent_bindings)
returns boolean language sql stable set search_path to '' as $$
  select b.revoked_at is null
    and coalesce((to_jsonb(b)->>'expires_at')::timestamptz>clock_timestamp(),true)
    and not exists(select 1 from whimwren_private.authorizations_v12 a
      where a.binding_id=b.id and a.issuance='headless' and a.expires_at<=clock_timestamp())
    and not exists(select 1 from whimwren_private.binding_retirements_v1 r
      where r.binding_id=b.id and r.retire_at<=clock_timestamp())
$$;

-- 2. 心跳触发。谓词只读；有活且看门狗超过 1 分钟没跑，才锁看门狗行并调用原入口。
-- 接班谓词须覆盖 ci_admission_failover_owner_v1 与 fleet_maintenance_tick_v1 的触发分支（宁可多报）；
-- 持有者从未心跳与 12 小时混版告警留给 10 分钟定时兜底。
create function whimwren_private.ci_failover_due_v1()
returns boolean language plpgsql stable set search_path to '' as $$
declare rules jsonb:=whimwren_private.ci_failover_rules_v1(); t timestamptz:=clock_timestamp();
  u uuid; h uuid; holders uuid[]; mx whimwren_private.ci_failover_members_v1%rowtype;
  s whimwren_private.ci_failover_settings_v1%rowtype; xn whimwren_private.ci_node_liveness_v1%rowtype;
begin
  -- 维护中、待还列车、待恢复重装。
  if exists(select 1 from whimwren_private.fleet_maintenance_v1 m join whimwren_private.ci_nodes_v1 n using(node_id,user_id)
      where m.binding_generation=n.binding_generation and n.revoked_at is null
        and (m.state<>'returned' or m.restore_train_generation is not null))
    or exists(select 1 from whimwren_private.fleet_maintenance_v1 m
      where m.reinstall_peers is not null and m.reinstall_resume_receipt_id is null) then
    return true; end if;
  for u in select distinct user_id from whimwren_private.ci_failover_members_v1 loop
    continue when whimwren_private.ci_duty_account_phase_v1(u)>=4;
    select array_agg((x->>'binding_id')::uuid) into holders
      from jsonb_array_elements(whimwren_private.binding_role_holders_v1(u,'ci-admission','{}'::uuid[])) x
      where x->>'purpose' in ('resident-node','unspecified');
    continue when coalesce(cardinality(holders),0)<>1;
    h:=holders[1];
    select * into mx from whimwren_private.ci_failover_members_v1 x where x.user_id=u and x.binding_id=h;
    continue when not found;
    select * into s from whimwren_private.ci_failover_settings_v1 x where x.user_id=u;
    xn:=whimwren_private.ci_failover_node_v1(u,h);
    continue when xn.node_id is null or xn.last_heartbeat_at is null
      or xn.last_heartbeat_at<=greatest(mx.marked_at,case when s.enabled then s.enabled_at end);
    -- 静默、服务停、HALTED。
    if xn.last_heartbeat_at<=t-make_interval(mins=>(rules->>'silence_minutes')::integer)
      or xn.unhealthy_since<=t-make_interval(mins=>(rules->>'unhealthy_minutes')::integer)
      or (xn.readable_state='HALTED' and xn.halted_since<=t-make_interval(mins=>(rules->>'halted_minutes')::integer)) then
      return true; end if;
    -- 当班上报节点故障（当前这一次心跳的投递证据）。
    if xn.reported_mode='ACTIVE' and xn.reported_state='NORMAL' and exists(
      select 1 from whimwren_private.fleet_node_delivery_evidence_v1 e
      join whimwren_private.ci_nodes_v1 n using(user_id,node_id)
      cross join lateral jsonb_array_elements(e.runtime->'failures') f
      where e.user_id=u and e.node_id=xn.node_id and n.binding_id=h
        and e.binding_generation=n.binding_generation and e.registration_version=n.version
        and e.heartbeat_sequence=xn.heartbeat_sequence and e.observed_at=xn.last_heartbeat_at
        and whimwren_private.fleet_node_fault_v1(f->>'code')
        and whimwren_private.fleet_time_v1(f->>'at') between t-interval '5 minutes' and e.observed_at) then
      return true; end if;
    -- 滚动升级：现在就能交给下一台（含发新版本后的首台和上一台归队后的下一台）。
    if s.enabled and exists(select 1 from whimwren_private.fleet_promotion_target_v1(u,h)) then
      if coalesce(whimwren_private.fleet_node_package_v1(u,xn.node_id)->>'classification','') not in ('current','previous')
        or whimwren_private.fleet_idle_v1(u,xn.node_id) then return true; end if;
    end if;
  end loop;
  return false;
end $$;
revoke all on function whimwren_private.ci_failover_due_v1() from public,anon,authenticated,service_role;

-- 每支各在子事务里：出错、超时、等锁都只回滚这一支，不影响心跳本身。
create function whimwren_private.ci_heartbeat_due_v1()
returns void language plpgsql security definer set search_path to '' set lock_timeout to '1s' as $$
begin
  begin
    if exists(select 1 from whimwren_private.ci_job_leases_v1 where state='current' and expires_at<=clock_timestamp()) then
      perform 1 from whimwren_private.ci_lease_sweep_watchdog_v1
        where singleton and last_tick_at<=clock_timestamp()-interval '1 minute' for update skip locked;
      if found then perform whimwren_private.ci_job_lease_sweep_v1(); end if;
    end if;
  exception when query_canceled or others then null;
  end;
  begin
    if whimwren_private.ci_failover_due_v1() then
      perform 1 from whimwren_private.ci_failover_watchdog_v1
        where singleton and last_tick_at<=clock_timestamp()-interval '1 minute' for update skip locked;
      if found then perform whimwren_private.ci_admission_failover_tick_v1(); end if;
    end if;
  exception when query_canceled or others then null;
  end;
end $$;
revoke all on function whimwren_private.ci_heartbeat_due_v1() from public,anon,authenticated,service_role;

-- 3. 按锚点改现行定义：心跳调用（存活记录写完、组回复之前）、存储连接的到期判定、
--    看门狗过期阈值（定时改为 10 分钟后，5 分钟会误报）。
--    空闲证据上界：心跳内写下的证据晚于语句起点，按语句时刻截断时刚上报的节点永远不算空闲，
--    两个节点时哪一次心跳都交接不了下一台；上界改为当前时刻。
do $patch$
declare p record; def text;
begin
  for p in select * from (values
    ('whimwren_private.ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)',
      $a$return jsonb_build_object('status','ok','received_at',v_now,$a$,
      $a$perform whimwren_private.ci_heartbeat_due_v1();
  return jsonb_build_object('status','ok','received_at',v_now,$a$),
    ('public.whimwren_storage_connections_v1(text)',
      $a$if not found or b.revoked_at is not null$a$,
      $a$if not found or not whimwren_private.binding_live_v1(b)$a$),
    ('whimwren_private.ci_failover_watchdog_view_v1()',
      $a$interval '5 minutes'$a$, $a$interval '15 minutes'$a$),
    ('whimwren_private.ci_failover_rules_v1()',
      $a$'watchdog_stale_minutes',5$a$, $a$'watchdog_stale_minutes',15$a$),
    ('whimwren_private.fleet_idle_v1(uuid,uuid)',
      $a$interval '5 minutes' and statement_timestamp()$a$, $a$interval '5 minutes' and clock_timestamp()$a$)
  ) v(signature,anchor,replacement) loop
    def:=replace(pg_get_functiondef(p.signature::regprocedure),E'\r\n',E'\n');
    if (length(def)-length(replace(def,p.anchor,'')))/length(p.anchor)<>1 then
      raise exception 'cron_budget_patch_anchor_missed: %',p.signature; end if;
    execute replace(def,p.anchor,p.replacement);
  end loop;
end $patch$;

-- 4. 存储隔离的调度守卫随新节拍。
create or replace function whimwren_private.storage_conflict_require_scheduler_v1()
returns void language plpgsql security definer set search_path to '' as $$
declare scheduler_ready boolean; cron_table regclass;
begin
  cron_table:=to_regclass('cron.job');
  if to_regprocedure('cron.schedule(text,text,text)') is null or cron_table is null then
    raise exception 'storage_conflict_scheduler_required'; end if;
  execute format($query$select exists(select 1 from %s where jobname='clued-storage-i9-conflict' and active
    and schedule='4-59/10 * * * *' and command='select whimwren_private.storage_conflict_sweep_v1()'
    and database=current_database() and username=pg_get_userbyid(
     (select proowner from pg_proc where oid='whimwren_private.storage_conflict_sweep_v1()'::regprocedure)))$query$,cron_table)
    into scheduler_ready;
  if scheduler_ready is distinct from true then
    raise exception 'storage_conflict_scheduler_unconfirmed'; end if;
end $$;

-- 5. 改节拍（同名 cron.schedule 覆盖原作业）并确认每个作业名恰好一行。
do $schedule$
declare wrong integer;
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null and to_regclass('cron.job') is not null then
    perform cron.schedule('clued-ci-lease-sweep','1-59/10 * * * *','select whimwren_private.ci_job_lease_sweep_v1()');
    perform cron.schedule('clued-ci-admission-failover','2-59/10 * * * *','select whimwren_private.ci_admission_failover_tick_v1()');
    perform cron.schedule('clued-binding-expiry-sweep','3-59/10 * * * *','select whimwren_private.binding_expiry_sweep_v1()');
    perform cron.schedule('clued-storage-i9-conflict','4-59/10 * * * *','select whimwren_private.storage_conflict_sweep_v1()');
    select count(*) into wrong from (values
      ('clued-ci-lease-sweep','1-59/10 * * * *'),('clued-ci-admission-failover','2-59/10 * * * *'),
      ('clued-binding-expiry-sweep','3-59/10 * * * *'),('clued-storage-i9-conflict','4-59/10 * * * *')) w(jobname,schedule)
    where (select count(*) from cron.job j where j.jobname=w.jobname)<>1
      or not exists(select 1 from cron.job j where j.jobname=w.jobname and j.schedule=w.schedule and j.active);
    if wrong<>0 then raise exception 'cron_budget_schedule_unconfirmed'; end if;
    perform whimwren_private.storage_conflict_require_scheduler_v1();
  end if;
end $schedule$;
