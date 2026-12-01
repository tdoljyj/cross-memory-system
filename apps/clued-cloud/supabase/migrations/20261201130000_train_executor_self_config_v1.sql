-- 托管执行者首次到达时由服务端自建列车配置（任务 18c2645c，PLAN-train-not-configured-20261201 第 2.1 节）。
-- 生产现场：池表整表空，没有仓库登记行，也没有池策略行；甲′（20261130150000）写路由键的那条 UPDATE 只改
-- mode='resident_mirror' 的已有池策略行，而全库没有入口写得出这个 mode，所以托管执行者每次到达都被答 ci_train_v2_not_configured。
-- 这里只在两处让路，手法同甲′（按锚点局部替换函数体，锚点对不上即失败），不新增公开函数，不直接写数据：
--   A1 ci_train_executor_command_v1：仓库还没有登记行、来的是托管连接时，核三项前置（托管连接恰带一个可用项目；账号的 PR 绑定里有
--      该仓库；有现行封版），不满足的一次列全（missing[]），全满足就自建仓库登记、池策略与路由键，再按原判定走。
--   A2 ci_train_command_v2：池策略 mode 必须是 resident_mirror 这一条对托管执行者豁免（与甲′ 对它豁免封版源一致、就绪、
--      封版持有者三项用同一个判别量 hosted）。节点照旧。

create function pg_temp.self_config_patch(sig text,anchor text,replacement text,anchor2 text default null,
  replacement2 text default null) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)
    or (anchor2 is not null and (length(body)-length(replace(body,anchor2,'')))<>length(anchor2)) then
    raise exception 'train_executor_self_config_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  if anchor2 is not null then body:=replace(body,anchor2,replacement2); end if;
  execute body;
end $$;

-- A1。只在该账号对这个仓库号还没有任何登记行时自建：登记行不可改、(账号, 仓库号) 唯一，同一仓库号换了名字再来不自建，
-- 落到原判定被拒。与池 apply 登记仓库用同一把仓库锁，两个首次到达不会各写一份。
-- 项目取托管连接 context_keys 里唯一的 project:<uuid>，可用性与 ci_repo_v1 同一判据。路由键内容与甲′ 那条 UPDATE 相同：
-- 源码摘要与提交取现行封版；批上限与落地资格不在配置里。池 apply 重写策略时由 ci_duty_policy_keep_v1 保住该键。
select pg_temp.self_config_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$  if p is null or (p_input->>'scope' like 'project:%' and p_input->>'scope'<>'project:'||p)$a$,
$r$  if p is null then
    perform pg_advisory_xact_lock(hashtextextended('ci-repo:'||u||':'||repo_id,0));
    if not exists(select 1 from clued_private.ci_quota_counters_v1 q where q.user_id=u and q.repository_id=repo_id
        and q.row_kind='repo_registration') then
      select array_agg(k) into own_projects from unnest(b.context_keys) k
        where k ~ '^project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
      if coalesce(cardinality(own_projects),0)<>1 then missing:=missing||'project_count'::text;
      else
        own:=substr(own_projects[1],9)::uuid;
        if not exists(select 1 from public.clued_projects pr where pr.id=own and pr.user_id=u and pr.merged_into_project_id is null
            and pr.dismissed_at is null and coalesce(pr.lifecycle_status,'active')='active'
            and clued_private.project_is_recognized_v2(u,own)) then missing:=missing||'project_unavailable'::text; end if;
      end if;
      if not exists(select 1 from clued_private.work_claim_pr_task_bindings_v1 t where t.user_id=u
          and t.repo_id=lower(p_input->>'repository')) then missing:=missing||'repo_unbound'::text; end if;
      select s.source,s.source_commit into seal_source,seal_commit from clued_private.fleet_seals_v1(u) s
        where s.classification='current' and s.source ~ '^[0-9a-f]{64}$' and s.source_commit ~ '^[0-9a-f]{40}$' limit 1;
      if seal_source is null then missing:=missing||'no_current_seal'::text; end if;
      if cardinality(missing)>0 then
        return jsonb_build_object('status','rejected','error_code','ci_train_v2_not_configured',
          'reason','ci_train_v2_not_configured:'||array_to_string(missing,','),'missing',to_jsonb(missing)); end if;
      r:=clued_private.ci_receipt_v1(u,own,'ci_repository_register',repo_id::text,jsonb_build_object(
        'accepted_ref','hosted-executor:'||b.id,'binding_id',b.id,'repository',p_input->>'repository'));
      insert into clued_private.ci_quota_counters_v1(user_id,project_id,row_kind,metric,subject_key,unit_key,amount,repository_id,
          repository_name,accepted_ref,receipt_id)
        values(u,own,'repo_registration','repository','repo:'||repo_id,'registration',0,repo_id,p_input->>'repository',
          'hosted-executor:'||b.id,r) on conflict do nothing;
      pool:=clued_private.ci_policy_v1(u,own);
      if not pool.policy ? 'merge_train_v2' then
        update clued_private.ci_quota_counters_v1 q set policy=q.policy||jsonb_build_object('merge_train_v2',jsonb_build_object(
            'source_manifest_sha256',seal_source,'source_commit',seal_commit,'policy_version','merge-train-v2/1','stop_scope','none'))
          where q.counter_id=pool.counter_id;
      end if;
      select q.project_id into p from clued_private.ci_quota_counters_v1 q where q.user_id=u and q.repository_id=repo_id
        and q.row_kind='repo_registration' and lower(q.repository_name)=lower(p_input->>'repository');
    end if;
  end if;
  if p is null or (p_input->>'scope' like 'project:%' and p_input->>'scope'<>'project:'||p)$r$,
$a$  mark text; r uuid; res jsonb; repo_id bigint;$a$,
$r$  mark text; r uuid; res jsonb; repo_id bigint;
  own_projects text[]; own uuid; missing text[]:=array[]::text[]; seal_source text; seal_commit text;
  pool clued_private.ci_quota_counters_v1;$r$);

-- A2。
select pg_temp.self_config_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    or policy->>'mode' is distinct from 'resident_mirror'$a$,
$r$    or (policy->>'mode' is distinct from 'resident_mirror' and not hosted)$r$);

drop function pg_temp.self_config_patch(text,text,text,text,text);
