-- 合并排队页的批号写 S（任务 5fb01d08，PLAN-5fb01d08-queue-display-20261211 §三 A）。
-- 页面原来只拿到 batch_id（64 位哈希，不是任何 git sha），PR 上给人看的是该批的 test_sha（S），两者永远对不上。
-- 整体替换 public.clued_merge_train_view_v1，函数体与 20261204200000 逐字相同，只在批 JSON 里加 'test_sha',d.test_sha；
-- 还在组批、S 未定的批 test_sha 为 null。授权不变：只给 authenticated。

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
