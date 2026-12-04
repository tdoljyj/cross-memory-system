-- 合并排队页终态视图（任务 68ca9952，PLAN-merge-queue-endstate-20261204 §4.2 PR-B）。
-- 服务端原来读不到列车最近一拍的时间与结果、仓库可见性、runner 在线、托管兜底是否被拒（§1.5），也没有对 authenticated 开放的
-- 列车读函数。这里补三样，不动任何现有判定：
--   1. clued_private.ci_train_beat_v1：每个列车目标一行，列车一拍每拍末报一次（停放、待命、抛错也报），时刻取服务端时钟。
--   2. ci_train_executor_command_v1 的 op 清单加 beat_report：同一入口、同一套托管连接鉴权（resolve_binding → 托管连接 →
--      仓库登记找项目）；核过后只写报告行即答，不占执行者行、不走批命令。role_probe 的答复另带本项目节点的在班状态（fleet），
--      一拍用它和 runner 列表判“合格节点 runner”（scripts/ci/allocation.mjs#qualifiedNodeRunners）。
--   3. public.clued_merge_train_view_v1({})：读一拍报告、未结批、托管排队成员、节点在班状态；排除托管执行者那一行
--      （ci_train_executor_v1），只授权 authenticated。
-- 在班：state='active'、有 qualification_source、资格已核验（qualification_status='verified'）、未吊销、当前登记代次没有
-- delisted 或 repair 的维护行（reserve 仍在班）。静默用派活的同一判定 ci_node_live_v1（20 分钟无心跳）。
-- 在班合格节点 N：在班、且最近一拍报的合格 runner 里有它（按服务端节点名）。待批准、摘牌、不在班的节点即使被报了也不计。
-- 函数体局部替换同 20261204120000：已替换过即跳过，锚点次数不符即抛。

create table clued_private.ci_train_beat_v1 (
  user_id uuid not null references auth.users on delete cascade,
  project_id uuid not null,
  repository_id bigint not null,
  repository text not null,
  target_branch text not null,
  at timestamptz not null,
  outcome text not null check (length(outcome) between 1 and 200),
  visibility text check (visibility in ('public','private','internal')),
  placement jsonb check (jsonb_typeof(placement)='object'),
  runners jsonb check (jsonb_typeof(runners)='object'),
  runners_reason text check (length(runners_reason) between 1 and 200),
  hosted_refused boolean,
  park text check (length(park) between 1 and 200),
  primary key (user_id,project_id,repository_id,target_branch)
);
alter table clued_private.ci_train_beat_v1 enable row level security;
revoke all on clued_private.ci_train_beat_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 节点在班状态，一处定义：role_probe 的 fleet 与视图的节点列表都读它。p 为空即该账号全部项目。
create function clued_private.ci_train_fleet_v1(u uuid,p uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('name',f.name,'project_id',f.project_id,'status',f.status,
      'in_shift',f.status='in_shift','heartbeat_at',f.last_heartbeat_at,'silent',not clued_private.ci_node_live_v1(f.node_id),
      'generation',f.generation,'selfcheck_at',f.selfcheck_at) order by f.name,f.node_id),'[]'::jsonb)
  from (
    select n.node_id,n.project_id,n.name,l.last_heartbeat_at,
      case when jsonb_typeof(e.evidence->'packageGeneration')='number' then (e.evidence->>'packageGeneration')::bigint end generation,
      case when jsonb_typeof(e.runtime->'selfcheckAt')='string' then e.runtime->>'selfcheckAt' end selfcheck_at,
      case when m.state in ('delisted','repair') then 'delisted'
        when n.state='pending' then 'not_installed'
        when n.state='active' and n.qualification_source is not null and n.qualification_status='verified' then 'in_shift'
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

create function pg_temp.beat_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,replacement,'')))=length(replacement) then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'merge_train_view_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- op 清单（M/20261202120000 的现行写法）加 beat_report。
select pg_temp.beat_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$'queue_action_acquire','merge_slot_return','claim_lease_extend','work_release')$a$,
$r$'queue_action_acquire','merge_slot_return','claim_lease_extend','work_release',
      -- 列车一拍报告（M/20261204200000）：拍末一次，只写报告行。
      'beat_report')$r$);

-- 核过连接与项目之后、建执行者行之前：beat_report 只写报告行即答。
select pg_temp.beat_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$  payload:=payload-'scope'-'repository';
$a$,
$r$  payload:=payload-'scope'-'repository';
  if op='beat_report' then
    if jsonb_typeof(payload->'report') is distinct from 'object'
      or coalesce(payload->>'target_branch','') !~ '^[A-Za-z0-9._/-]{1,200}$'
      or jsonb_typeof(payload#>'{report,outcome}') is distinct from 'string'
      or length(payload#>>'{report,outcome}') not between 1 and 200
      or coalesce(jsonb_typeof(payload#>'{report,visibility}'),'null') not in ('string','null')
      or coalesce(payload#>>'{report,visibility}','public') not in ('public','private','internal')
      or coalesce(jsonb_typeof(payload#>'{report,placement}'),'null') not in ('object','null')
      or coalesce(jsonb_typeof(payload#>'{report,runners}'),'null') not in ('object','null')
      or (jsonb_typeof(payload#>'{report,runners}')='object'
        and jsonb_typeof(payload#>'{report,runners,qualified}') is distinct from 'array')
      or coalesce(jsonb_typeof(payload#>'{report,runners_reason}'),'null') not in ('string','null')
      or coalesce(length(payload#>>'{report,runners_reason}'),1) not between 1 and 200
      or coalesce(jsonb_typeof(payload#>'{report,hosted_refused}'),'null') not in ('boolean','null')
      or coalesce(jsonb_typeof(payload#>'{report,park}'),'null') not in ('string','null')
      or coalesce(length(payload#>>'{report,park}'),1) not between 1 and 200 then
      raise exception 'ci_train_beat_report_invalid' using errcode='22023'; end if;
    insert into clued_private.ci_train_beat_v1(user_id,project_id,repository_id,repository,target_branch,at,outcome,visibility,
        placement,runners,runners_reason,hosted_refused,park)
      values(u,p,repo_id,p_input->>'repository',payload->>'target_branch',clock_timestamp(),payload#>>'{report,outcome}',
        payload#>>'{report,visibility}',nullif(payload#>'{report,placement}','null'::jsonb),nullif(payload#>'{report,runners}','null'::jsonb),
        payload#>>'{report,runners_reason}',(payload#>>'{report,hosted_refused}')::boolean,payload#>>'{report,park}')
      on conflict (user_id,project_id,repository_id,target_branch) do update set repository=excluded.repository,at=excluded.at,
        outcome=excluded.outcome,visibility=excluded.visibility,placement=excluded.placement,runners=excluded.runners,
        runners_reason=excluded.runners_reason,hosted_refused=excluded.hosted_refused,park=excluded.park;
    return jsonb_build_object('status','ok');
  end if;
$r$);

-- role_probe 的答复带本项目节点的在班状态。
select pg_temp.beat_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$res:=res||jsonb_build_object('tenant_id',u,'project_id',p,'source_manifest_sha256',src);$a$,
$r$res:=res||jsonb_build_object('tenant_id',u,'project_id',p,'source_manifest_sha256',src,
      'fleet',clued_private.ci_train_fleet_v1(u,p));$r$);

-- 页面读的唯一函数。列车目标：报过一拍的目标，加上有执行者行的项目里登记的每个仓库的 main。
create function public.clued_merge_train_view_v1(p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=clued_private.authorization_owner_v12();
  v_now timestamptz:=clock_timestamp();
  v_fleet jsonb;
  v_latest clued_private.ci_train_beat_v1;
  v_qualified text[];
  v_nodes jsonb;
  v_trains jsonb;
begin
  if p_input is distinct from '{}'::jsonb then
    raise exception 'merge_train_view_input_invalid' using errcode='22023';
  end if;
  v_fleet:=clued_private.ci_train_fleet_v1(v_owner,null);
  select * into v_latest from clued_private.ci_train_beat_v1 b where b.user_id=v_owner order by b.at desc limit 1;
  select array_agg(distinct q->>'node') into v_qualified
    from jsonb_array_elements(case when jsonb_typeof(v_latest.runners->'qualified')='array'
      then v_latest.runners->'qualified' else '[]'::jsonb end) q
    where jsonb_typeof(q->'node')='string';
  select coalesce(jsonb_agg(f.value||jsonb_build_object(
      'runner_online',case when v_latest.runners is null then null else coalesce(f.value->>'name'=any(v_qualified),false) end,
      'qualified',f.value->'in_shift'='true'::jsonb and coalesce(f.value->>'name'=any(v_qualified),false))
      -'project_id'-'in_shift' order by f.ordinality),'[]'::jsonb)
    into v_nodes from jsonb_array_elements(v_fleet) with ordinality f(value,ordinality);
  select coalesce(jsonb_agg(jsonb_build_object(
      'repository',t.repository,'target_branch',t.target_branch,
      'beat',case when b.user_id is null then null else jsonb_build_object('at',b.at,'outcome',b.outcome,'visibility',b.visibility,
        'placement',b.placement,'runners_read',b.runners is not null,'runners_reason',b.runners_reason,
        'hosted_refused',b.hosted_refused,'park',b.park) end,
      'batches',(select coalesce(jsonb_agg(jsonb_build_object('batch_id',d.batch_id,'state',d.state,
          'members',(select coalesce(jsonb_agg(jsonb_build_object('pr',(m->>'pr')::bigint)),'[]'::jsonb)
            from jsonb_array_elements(d.members) m),
          'checks_started_at',d.checks_started_at) order by d.checks_started_at nulls last,d.batch_id),'[]'::jsonb)
        from clued_private.ci_train_batches_v2 d
        where d.user_id=v_owner and d.project_id=t.project_id and d.repository_id=t.repository_id
          and d.target_branch=t.target_branch and d.state in ('forming','sealed','waiting_checks')),
      'queue',(select coalesce(jsonb_agg(jsonb_build_object('pr',w.pr,'state',e.value->>'state','queued_at',w.queued_at)
          order by e.ordinality),'[]'::jsonb)
        from jsonb_array_elements(clued_private.ci_train_queue_entries_v1(true,v_owner,t.project_id,t.repository_id,
            t.repository,t.target_branch)) with ordinality e(value,ordinality)
        join clued_private.ci_train_work_v2 w on w.work_key=e.value->>'work_key' and w.user_id=v_owner))
      order by t.repository,t.target_branch),'[]'::jsonb)
    into v_trains
    from (
      select x.project_id,x.repository_id,x.repository,x.target_branch from clued_private.ci_train_beat_v1 x where x.user_id=v_owner
      union
      select q.project_id,q.repository_id,q.repository_name,'main' from clued_private.ci_quota_counters_v1 q
        join clued_private.ci_train_executor_v1 x on x.user_id=q.user_id and x.project_id=q.project_id
        where q.user_id=v_owner and q.row_kind='repo_registration'
          and not exists(select 1 from clued_private.ci_train_beat_v1 y where y.user_id=q.user_id and y.project_id=q.project_id
            and y.repository_id=q.repository_id and y.target_branch='main')
    ) t
    left join clued_private.ci_train_beat_v1 b on b.user_id=v_owner and b.project_id=t.project_id
      and b.repository_id=t.repository_id and b.target_branch=t.target_branch;
  return jsonb_build_object('status','ok','observed_at',v_now,
    'qualified_nodes',case when v_latest.runners is null then null
      else (select count(*) from jsonb_array_elements(v_nodes) n where n->'qualified'='true'::jsonb) end,
    'trains',v_trains,'nodes',v_nodes);
end $$;

revoke all on function public.clued_merge_train_view_v1(jsonb) from public,anon,authenticated,service_role,clued_worker_gateway;
grant execute on function public.clued_merge_train_view_v1(jsonb) to authenticated;
notify pgrst,'reload schema';
