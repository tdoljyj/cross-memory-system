-- 己″ 批级重试＋并行二分（PLAN-cicd-endstate-v3-20261130 §2.2）：放开批目标唯一索引为“同一父批最多两个未结子批”，
-- 并把 batch_bisect 从“只拆前半”改为一次拆出前后两半两个子批：主结果仍是前半，后半放在 sibling 字段里。
-- 只做局部改动（drop/create index、create function、对旧函数体做锚点替换），不整体替换旧迁移。

-- 顶层批（没有父批）每个目标仍最多一个未结；子批每个父批最多两个未结（两半的首成员号不同，用首成员号区分）。
-- clued-release: breaking 同名索引 ci_train_batches_v2_open_target 在本迁移内立即重建（只把唯一约束收窄到顶层批）；旧 Worker 代码不按名引用它，也没有针对它的 on conflict，删建之间同一事务，旧 Worker 看不到空档
drop index if exists clued_private.ci_train_batches_v2_open_target;
create unique index ci_train_batches_v2_open_target
  on clued_private.ci_train_batches_v2(user_id,project_id,repository_id,target_branch)
  where state not in ('completed','invalidated') and parent_batch_id is null;
create unique index ci_train_batches_v2_open_child_target
  on clued_private.ci_train_batches_v2(user_id,project_id,repository_id,target_branch,parent_batch_id,(members->0->>'pr'))
  where state not in ('completed','invalidated') and parent_batch_id is not null;

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.bisect_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_parallel_bisect_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- batch_bisect 的拆半部分换成一次建两个子批（校验仍留在原函数里）。
create function clued_private.ci_train_batch_bisect_parallel_v1(
  n clued_private.ci_nodes_v1,batch clued_private.ci_train_batches_v2,
  repo_id bigint,repo text,dest text,t timestamptz,expiry timestamptz,k text,payload jsonb) returns jsonb
language plpgsql volatile set search_path='' as $$
declare
  first clued_private.ci_train_batches_v2:=batch;
  second clued_private.ci_train_batches_v2:=batch;
  r uuid; expiry_at timestamptz;
begin
  select jsonb_agg(m.member_value order by m.ordinal) into first.members
    from jsonb_array_elements(batch.members) with ordinality m(member_value,ordinal)
    where m.ordinal<=(jsonb_array_length(batch.members)+1)/2;
  select jsonb_agg(m.member_value order by m.ordinal) into second.members
    from jsonb_array_elements(batch.members) with ordinality m(member_value,ordinal)
    where m.ordinal>(jsonb_array_length(batch.members)+1)/2;
  first.batch_id:=clued_private.ci_train_batch_key_v2(first);
  second.batch_id:=clued_private.ci_train_batch_key_v2(second);
  if exists(select 1 from clued_private.ci_train_batches_v2 d
      where d.batch_id in (first.batch_id,second.batch_id)) then
    return clued_private.ci_train_reject_v2('ci_head_lease_completed'); end if;
  r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_bisect',k,
    jsonb_build_object('generation',batch.generation,'testSha',batch.test_sha,
      'prefixBatchId',first.batch_id,'suffixBatchId',second.batch_id,
      'terminal_failure_evidence_digest',payload->>'evidence_digest','terminal',payload->'terminal',
      'requiredRunsSha256',payload->'requiredRunsSha256'));
  update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r,
    bisection=jsonb_build_object('input',payload,'prefixBatchId',first.batch_id,
      'suffixBatchId',second.batch_id,'receipt_id',r)
    where batch_id=k;
  expiry_at:=least(t+interval '90 seconds',expiry,n.qualification_expires_at,n.eligible_until);
  insert into clued_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
    source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,
    parent_batch_id,receipt_id)
  values(first.batch_id,first.user_id,first.project_id,first.repository_id,first.target_branch,first.base_sha,
    first.source_manifest_sha256,first.policy_version,first.members,'forming',first.node_id,first.binding_id,
    first.binding_generation,first.key_version,expiry_at,k,r) returning * into first;
  insert into clued_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
    source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,
    parent_batch_id,receipt_id)
  values(second.batch_id,second.user_id,second.project_id,second.repository_id,second.target_branch,second.base_sha,
    second.source_manifest_sha256,second.policy_version,second.members,'forming',second.node_id,second.binding_id,
    second.binding_generation,second.key_version,expiry_at,k,r) returning * into second;
  return clued_private.ci_train_batch_view_v2(first)||jsonb_build_object('sibling',clued_private.ci_train_batch_view_v2(second));
end $$;

select pg_temp.bisect_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    candidate:=batch;
    select jsonb_agg(m.member_value order by m.ordinal) into candidate.members
      from jsonb_array_elements(batch.members) with ordinality m(member_value,ordinal)
      where m.ordinal<=(jsonb_array_length(batch.members)+1)/2;
    candidate.batch_id:=clued_private.ci_train_batch_key_v2(candidate);
    if exists(select 1 from clued_private.ci_train_batches_v2 d where d.batch_id=candidate.batch_id)
      then return clued_private.ci_train_reject_v2('ci_head_lease_completed'); end if;
    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_bisect',k,
      jsonb_build_object('generation',batch.generation,'testSha',batch.test_sha,'prefixBatchId',candidate.batch_id,
        'terminal_failure_evidence_digest',payload->>'evidence_digest','terminal',payload->'terminal',
        'requiredRunsSha256',payload->'requiredRunsSha256'));
    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r,
      bisection=jsonb_build_object('input',payload,'prefixBatchId',candidate.batch_id,'receipt_id',r)
      where batch_id=k;
    insert into clued_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
      source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,
      parent_batch_id,receipt_id)
    values(candidate.batch_id,n.user_id,n.project_id,repo_id,dest,batch.base_sha,batch.source_manifest_sha256,batch.policy_version,
      candidate.members,'forming',n.node_id,n.binding_id,n.binding_generation,n.key_version,
      least(t+interval '90 seconds',expiry,n.qualification_expires_at,n.eligible_until),k,r) returning * into batch;$a$,
$r$    return clued_private.ci_train_batch_bisect_parallel_v1(n,batch,repo_id,repo,dest,t,expiry,k,payload);$r$);

-- 两个子批同时未结时，work_pending 的 active_batch_id 标量子查询不能再“恰好一行”。
select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$      'active_batch_id',(select d.batch_id from clued_private.ci_train_batches_v2 d where d.user_id=n.user_id$a$,
$r$      'active_batch_id',(select max(d.batch_id) from clued_private.ci_train_batches_v2 d where d.user_id=n.user_id$r$);
select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$        and d.source_manifest_sha256=source and d.policy_version=cfg->>'policy_version'
        and d.state not in ('completed','invalidated')),
      'queue',coalesce(($a$,
$r$        and d.source_manifest_sha256=source and d.policy_version=cfg->>'policy_version'
        and d.state not in ('completed','invalidated')),
      'active_batch_ids',coalesce((select jsonb_agg(d.batch_id order by d.batch_id) from clued_private.ci_train_batches_v2 d
        where d.user_id=n.user_id and d.project_id=n.project_id and d.repository_id=repo_id and d.target_branch=branch
        and d.source_manifest_sha256=source and d.policy_version=cfg->>'policy_version'
        and d.state not in ('completed','invalidated')),'[]'::jsonb),
      'queue',coalesce(($r$);

-- 待办里的 batch_acquire 带上父批号与“是否前半”，供列车先取前半。是否前半按“本批首成员 PR 号 = 父批首成员 PR 号”判：
-- 改基换了批号后，原来按 bisection.prefixBatchId 的判法会失效。
select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$        select jsonb_build_object('action','batch_acquire','batchId',d.batch_id,'state',d.state,
          'member_count',jsonb_array_length(d.members)),$a$,
$r$        select jsonb_build_object('action','batch_acquire','batchId',d.batch_id,'state',d.state,
          'member_count',jsonb_array_length(d.members),
          'parentBatchId',d.parent_batch_id,
          'isPrefix',coalesce((select p.members->0->>'pr' is not distinct from d.members->0->>'pr'
            from clued_private.ci_train_batches_v2 p where p.batch_id=d.parent_batch_id),false)),$r$);

-- 生产配置行只有四键：托管执行者的运行登记身份在命令入口派生，配置里有就用配置里的，没有就用常量。
-- staging_actor_id=clued-admission[bot]、recovery_actor_id=github-actions[bot]、admission_mode=normal。
select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  if hosted then
    cfg:=cfg||jsonb_build_object('atomic_landing_qualification_ref',coalesce(cfg->>'atomic_landing_qualification_ref',
      (select x.receipt_id::text from clued_private.ci_train_executor_v1 x where x.node_id=n.node_id)));
  end if;$a$,
$r$  if hosted then
    cfg:=jsonb_build_object('staging_actor_id',337003645,'recovery_actor_id',41898282,'admission_mode','normal')
      ||cfg||jsonb_build_object('atomic_landing_qualification_ref',coalesce(cfg->>'atomic_landing_qualification_ref',
      (select x.receipt_id::text from clued_private.ci_train_executor_v1 x where x.node_id=n.node_id)));
  end if;$r$);

-- 子批因 base 已不是当前 main 被清（RESIDENT_BASE_MOVED）时，同一事务插入后继子批：同成员、同父批、base 换成当前 main，
-- forming；答复带 successor 视图。顶层批照旧只作废回队列。
select pg_temp.bisect_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_cleanup',k,
      jsonb_build_object('generation',batch.generation,'state',batch.state,'reason',reason,'testSha',batch.test_sha,
        'blockedMember',payload->'blockedMember','evidence_digest',payload->>'evidence_digest'));
    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r
      where batch_id=k returning * into batch;$a$,
$r$    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_cleanup',k,
      jsonb_build_object('generation',batch.generation,'state',batch.state,'reason',reason,'testSha',batch.test_sha,
        'blockedMember',payload->'blockedMember','evidence_digest',payload->>'evidence_digest'));
    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r
      where batch_id=k returning * into batch;
    if reason='RESIDENT_BASE_MOVED' and batch.parent_batch_id is not null then
      candidate:=batch;
      candidate.base_sha:=payload->>'observedBaseSha';
      candidate.batch_id:=clued_private.ci_train_batch_key_v2(candidate);
      candidate.state:='forming';
      candidate.test_sha:=null;
      candidate.tree_sha:=null;
      candidate.steps:=null;
      candidate.staging_state:=null;
      candidate.staging_intent:=null;
      candidate.staging_observation:=null;
      candidate.checks_policy_version:=null;
      candidate.checks_started_at:=null;
      candidate.bisection:=null;
      candidate.adoption_receipts:=null;
      candidate.expires_at:=least(t+interval '90 seconds',expiry,n.qualification_expires_at,n.eligible_until);
      candidate.receipt_id:=r;
      insert into clued_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
        source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,
        parent_batch_id,receipt_id)
      values(candidate.batch_id,candidate.user_id,candidate.project_id,candidate.repository_id,candidate.target_branch,
        candidate.base_sha,candidate.source_manifest_sha256,candidate.policy_version,candidate.members,'forming',candidate.node_id,
        candidate.binding_id,candidate.binding_generation,candidate.key_version,candidate.expires_at,candidate.parent_batch_id,
        candidate.receipt_id);
      return clued_private.ci_train_batch_view_v2(candidate)
        ||jsonb_build_object('successor',clued_private.ci_train_batch_view_v2(candidate));
    end if;$r$);

-- 有未结子批时，新顶层批的 batch_reserve 回到旧口径：任何未结批都挡（ci_head_lease_held），队列里的 PR 不会插到嫌疑成员前面。

select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    select jsonb_agg(todo order by urgency,due,stable_key) from ($a$,
$r$    select jsonb_agg(todo order by urgency,case when todo->>'isPrefix'='true' then 0 else 1 end,due,stable_key) from ($r$);

revoke all on function clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 己″ 检查 60 分钟无结论 → 未定作废：批进入 waiting_checks 的时刻记在 checks_started_at，视图带出；列车超过时限用
-- TRAIN_CHECK_UNDETERMINED 作废（不算红、不减批上限：ci_train_batch_limited_v1 只对 TRAIN_LANDING_CHECK_FAILED 与 batch_bisect 减）。
alter table clued_private.ci_train_batches_v2 add column if not exists checks_started_at timestamptz;

select pg_temp.bisect_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    update clued_private.ci_train_batches_v2 set state='waiting_checks',staging_state='settled',staging_observation=observation,
      expires_at=t,receipt_id=r where batch_id=k returning * into batch;$a$,
$r$    update clued_private.ci_train_batches_v2 set state='waiting_checks',staging_state='settled',staging_observation=observation,
      checks_started_at=t,expires_at=t,receipt_id=r where batch_id=k returning * into batch;$r$);

select pg_temp.bisect_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$        or expiry is not null and coalesce(reason,'') not in ('PR_NOT_OPEN_OR_CHANGED','FRONT_NEEDS_MAIN_MERGE','OWNER_REVIEW_REQUIRED',
          'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED'))$a$,
$r$        or expiry is not null and coalesce(reason,'') not in ('PR_NOT_OPEN_OR_CHANGED','FRONT_NEEDS_MAIN_MERGE','OWNER_REVIEW_REQUIRED',
          'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED'))$r$);

create or replace function clued_private.ci_train_batch_view_v2(batch clued_private.ci_train_batches_v2) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object('batchId',batch.batch_id,'generation',batch.generation,'baseSha',batch.base_sha,
    'testSha',batch.test_sha,'treeSha',batch.tree_sha,'members',batch.members,'steps',batch.steps,
    'sourceSha256',batch.source_manifest_sha256,'policyVersion',batch.policy_version,
    'checksPolicyVersion',batch.checks_policy_version,'parentBatchId',batch.parent_batch_id,'state',batch.state,
    'checksStartedAt',batch.checks_started_at,
    'adoptionReceipts',batch.adoption_receipts,'bisection',batch.bisection-'input',
    'requiredRuns',clued_private.ci_train_required_runs_view_v2(batch),
    'requiredRunsSha256',clued_private.ci_train_runs_sha_v2(batch),
    'requiredRunRecovery',coalesce((select jsonb_agg(jsonb_build_object(
      'runId',r.run_id,'attempt',r.attempt,'actorId',r.actor_id,'state',r.state,'receipt_id',r.receipt_id)
      order by r.run_id,r.attempt) from clued_private.ci_train_required_recovery_v2 r
      where r.batch_id=batch.batch_id and r.state<>'settled'),'[]'::jsonb),
    'stagingState',batch.staging_state,'stagingIntent',batch.staging_intent,
    'stagingObservation',batch.staging_observation,'expiresAt',batch.expires_at,'receipt_id',batch.receipt_id,
    'landingState',(select d.state from clued_private.ci_train_landing_v2 d
      where d.batch_id=batch.batch_id and d.state in ('reserved','sent','unknown','settled')
      order by d.generation desc limit 1),
    'landingIntent',(
      select jsonb_build_object('effect_key',l.effect_key,'state',l.state,'intent',l.intent,
        'successorRefOid',l.successor_ref_oid,'observation',l.observation,'receipt_id',l.receipt_id)
      from clued_private.ci_train_landing_v2 l where l.batch_id=batch.batch_id
      order by l.generation desc limit 1
    ))
$$;
