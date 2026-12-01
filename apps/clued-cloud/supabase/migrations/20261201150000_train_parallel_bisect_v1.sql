-- 己″ 批级重试＋并行二分（PLAN-cicd-endstate-v3-20261130 §2.2）：放开批目标唯一索引为“同一父批最多两个未结子批”，
-- 并把 batch_bisect 从“只拆前半”改为一次拆出前后两半两个子批：主结果仍是前半，后半放在 sibling 字段里。
-- 只做局部改动（drop/create index、create function、对旧函数体做锚点替换），不整体替换旧迁移。

-- 顶层批（没有父批）每个目标仍最多一个未结；子批每个父批最多两个未结（两半的首成员号不同，用首成员号区分）。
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

-- 待办里的 batch_acquire 带上父批号与“是否前半”，供列车先取前半；recovery_actor_id 交给列车发重跑登记。
select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$        select jsonb_build_object('action','batch_acquire','batchId',d.batch_id,'state',d.state,
          'member_count',jsonb_array_length(d.members)),$a$,
$r$        select jsonb_build_object('action','batch_acquire','batchId',d.batch_id,'state',d.state,
          'member_count',jsonb_array_length(d.members),
          'parentBatchId',d.parent_batch_id,
          'isPrefix',coalesce((select p.bisection->>'prefixBatchId'=d.batch_id from clued_private.ci_train_batches_v2 p where p.batch_id=d.parent_batch_id),false)),$r$);

select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$      'batch_max',coalesce((cfg->>'batch_max')::integer,1),$a$,
$r$      'batch_max',coalesce((cfg->>'batch_max')::integer,1),
      'recovery_actor_id',cfg->>'recovery_actor_id',$r$);

-- 两个子批未结时，新顶层批的 batch_reserve 只看未结顶层批，不再被仍开着的子批挡住。
select pg_temp.bisect_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    select * into batch from clued_private.ci_train_batches_v2 d where d.user_id=n.user_id and d.project_id=n.project_id
      and d.repository_id=repo_id and d.target_branch=dest and d.state not in ('completed','invalidated') for update;$a$,
$r$    select * into batch from clued_private.ci_train_batches_v2 d where d.user_id=n.user_id and d.project_id=n.project_id
      and d.repository_id=repo_id and d.target_branch=dest and d.parent_batch_id is null
      and d.state not in ('completed','invalidated') for update;$r$);

select pg_temp.bisect_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    select jsonb_agg(todo order by urgency,due,stable_key) from ($a$,
$r$    select jsonb_agg(todo order by urgency,case when todo->>'isPrefix'='true' then 0 else 1 end,due,stable_key) from ($r$);

revoke all on function clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
