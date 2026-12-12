-- 合并排队页“托管列车”段分三组（任务 5fb01d08，PLAN-5fb01d08-queue-page-20261213）：已上车、待上车（写缺什么）、已合入（近 24 小时）。
-- 缺的两样数据：
--   1. 待上车每个 PR 一行要写“缺什么”。列车一拍已经为每个排队 PR 算好了 PR 上列车状态检查的 title，这里让一拍报告带上
--      members:[{pr,state,title}]（同一份产物，不另算），存进 clued_private.ci_train_beat_v1.members（可空 jsonb）。
--      老报告、旧节拍没有 members：列为 null，页面写“未报”，不推测。
--   2. 已合入：clued_private.ci_train_settled_v1 本来就给出近 24 小时随批落地的成员（state='landed'，mainSha 是该批的 S，at 是落地时刻），
--      视图直接读它，不另开口径。
-- 改动：加列；beat_report 校验与写入各加一处（锚点文本与 20261204200000 逐字相同，已改过就跳过）；整体替换
-- public.clued_merge_train_view_v1，函数体与 20261212020000 逐字相同，只在每个列车目标里加 'members'、'landed'。授权不变：只给 authenticated。

alter table clued_private.ci_train_beat_v1
  add column if not exists members jsonb check (jsonb_typeof(members)='array');

create function pg_temp.members_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,replacement,'')))=length(replacement) then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'merge_train_members_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- beat_report 校验：members 缺省或 null，或是至多 200 项的数组，每项 pr 为正整数、state 为 1..64 字符串、title 为至多 200 字符串。
-- 类型先在原来的条件里判；逐项检查放在单独的 if 里（plpgsql 的 if 条件遇到第一个 then 就结束，不能用 case when … then）。
select pg_temp.members_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$      or coalesce(length(payload#>>'{report,park}'),1) not between 1 and 200 then
$a$,
$r$      or coalesce(length(payload#>>'{report,park}'),1) not between 1 and 200
      or coalesce(jsonb_typeof(payload#>'{report,members}'),'null') not in ('array','null') then
$r$);
select pg_temp.members_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$    insert into clued_private.ci_train_beat_v1(user_id,project_id,repository_id,repository,target_branch,at,outcome,visibility,
$a$,
$r$    if jsonb_typeof(payload#>'{report,members}')='array' then
      if jsonb_array_length(payload#>'{report,members}')>200
        or exists(select 1 from jsonb_array_elements(payload#>'{report,members}') e(v)
          where jsonb_typeof(e.v) is distinct from 'object'
            or jsonb_typeof(e.v->'pr') is distinct from 'number' or coalesce(e.v->>'pr','') !~ '^[1-9][0-9]{0,15}$'
            or jsonb_typeof(e.v->'state') is distinct from 'string' or length(e.v->>'state') not between 1 and 64
            or jsonb_typeof(e.v->'title') is distinct from 'string' or length(e.v->>'title')>200) then
        raise exception 'ci_train_beat_report_invalid' using errcode='22023'; end if;
    end if;
    insert into clued_private.ci_train_beat_v1(user_id,project_id,repository_id,repository,target_branch,at,outcome,visibility,
$r$);

-- beat_report 写入：列、值、冲突更新各加 members。
select pg_temp.members_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$        placement,runners,runners_reason,hosted_refused,park)
$a$,
$r$        placement,runners,runners_reason,hosted_refused,park,members)
$r$);
select pg_temp.members_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$(payload#>>'{report,hosted_refused}')::boolean,payload#>>'{report,park}')
$a$,
$r$(payload#>>'{report,hosted_refused}')::boolean,payload#>>'{report,park}',
        nullif(payload#>'{report,members}','null'::jsonb))
$r$);
select pg_temp.members_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$hosted_refused=excluded.hosted_refused,park=excluded.park;
$a$,
$r$hosted_refused=excluded.hosted_refused,park=excluded.park,
        members=excluded.members;
$r$);

create or replace function public.clued_merge_train_view_v1(p_input jsonb) returns jsonb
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
      'members',b.members,
      'landed',(select coalesce(jsonb_agg(jsonb_build_object('pr',(s.v->>'pr')::bigint,'test_sha',s.v->>'mainSha','at',s.v->>'at')
          order by (s.v->>'at')::timestamptz desc,(s.v->>'pr')::bigint),'[]'::jsonb)
        from jsonb_array_elements(clued_private.ci_train_settled_v1(v_owner,t.project_id,t.repository_id,t.target_branch)) s(v)
        where s.v->>'state'='landed'),
      'batches',(select coalesce(jsonb_agg(jsonb_build_object('batch_id',d.batch_id,'test_sha',d.test_sha,'state',d.state,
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
