-- 批号加成批序号 round（PLAN-train-batch-round-20261204 §3 方案 1，任务 677be0ed）：
-- 批号 ci_train_batch_key_v2 只含 base、成员（pr, headSha, claimId, fence, epoch）、源、策略，同一 base、同一组成员（认领没换）
-- 第二次成批就与第一次作废的批同号，组批（batch_reserve）与无结论二分（batch_bisect）的子批被拒 ci_head_lease_completed，
-- 列车原地打转（12-04 S=67026f439497）。
-- 改法：ci_train_batches_v2 加列 round（默认 1，现有行都是 1）；批号仅在 round>1 时把 round 接在输入末尾（现有批号不变）。
-- 组批、二分两子批、子批改基后继三处建批点：候选批号被已作废的批占用时 round+1 重试到无冲突（ci_train_batch_round_v1）；
-- 被未结批占用照旧 ci_head_lease_held，被已完成或已落地的批占用照旧 ci_head_lease_completed（改基后继照旧：插入撞主键抛错、整笔回滚）。
-- 批视图带出 round；客户端 trainBatchKey 接受可缺省的 round，核对批号处从回复视图读（视图没有 round 的旧服务端按 1）。
-- 无限重组由“同一成员第二次无结论按红收敛”（M/20261203200000）兜住。
-- 只多收、不改旧客户端已有命令的结果。可重入：列 add column if not exists、函数 create or replace，替换器见已替换过即跳过，
-- 锚点次数不符即抛。

alter table clued_private.ci_train_batches_v2 add column if not exists round integer not null default 1 check (round>=1);

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖上一份迁移是否同会话）。已替换过（替换文本恰有 times 处）即跳过：
-- 只看替换文本、不看锚点——声明行、批视图两处替换文本本身含锚点原文。
create function pg_temp.round_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_batch_round_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 批号：round>1 时接在末尾；round 为空（jsonb_populate_record 造的行）按 1。
select pg_temp.round_patch('clued_private.ci_train_batch_key_v2(clued_private.ci_train_batches_v2)',
$a$),batch.source_manifest_sha256,batch.policy_version))$a$,
$r$),batch.source_manifest_sha256,batch.policy_version)
    ||case when coalesce(batch.round,1)>1 then jsonb_build_array(batch.round) else '[]'::jsonb end)$r$);

-- 候选批从 round 1 起找第一个没被占用的批号：被已作废（且没有落地记录）的批占用就 round+1；被未结批占用答 ci_head_lease_held；
-- 被已完成、已落地的批占用答 ci_head_lease_completed。-> {"round": n} 或 ci_train_reject_v2 的拒绝。
create or replace function clued_private.ci_train_batch_round_v1(candidate clued_private.ci_train_batches_v2) returns jsonb
language plpgsql stable set search_path='' as $$
declare held clued_private.ci_train_batches_v2;
begin
  candidate.round:=1;
  loop
    select * into held from clued_private.ci_train_batches_v2 d where d.batch_id=clued_private.ci_train_batch_key_v2(candidate);
    if held.batch_id is null then return jsonb_build_object('round',candidate.round); end if;
    if held.state not in ('completed','invalidated','landed') then
      return clued_private.ci_train_reject_v2('ci_head_lease_held'); end if;
    if held.state<>'invalidated' or exists(select 1 from clued_private.ci_train_landing_v2 l where l.batch_id=held.batch_id
        and l.state in ('reserved','sent','unknown','settled')) then
      return clued_private.ci_train_reject_v2('ci_head_lease_completed'); end if;
    candidate.round:=candidate.round+1;
  end loop;
end $$;
revoke all on function clued_private.ci_train_batch_round_v1(clued_private.ci_train_batches_v2)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 批视图带出 round（插在 checksStartedAt 之前，M/20261203200000 那处替换文本保持原样，它的重入判定不受影响）。
select pg_temp.round_patch('clued_private.ci_train_batch_view_v2(clued_private.ci_train_batches_v2)',
$a$'checksStartedAt',batch.checks_started_at,$a$,
$r$'round',batch.round,'checksStartedAt',batch.checks_started_at,$r$);

-- 批命令：声明一个变量接 ci_train_batch_round_v1 的答复（锚点 M/20261126174100:600，此后没有改过）。
select pg_temp.round_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$  reason text:=payload->>'reason'; subject_proof jsonb;$a$,
$r$  reason text:=payload->>'reason'; subject_proof jsonb; batch_round jsonb;$r$);

-- 组批：批号已被占用不再一律拒，按 round 找（锚点 M/20261126174100:653-654，此后没有改过）。前面的未结批检查不动：
-- 有任何未结批照旧 ci_head_lease_held。
select pg_temp.round_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    if exists(select 1 from clued_private.ci_train_batches_v2 d where d.batch_id=k) then
      return clued_private.ci_train_reject_v2('ci_head_lease_completed'); end if;$a$,
$r$    batch_round:=clued_private.ci_train_batch_round_v1(candidate);
    if batch_round->>'status'='rejected' then return batch_round; end if;
    candidate.round:=(batch_round->>'round')::integer;
    k:=clued_private.ci_train_batch_key_v2(candidate);$r$);

-- 组批插入带 round（锚点 M/20261126174100:693-697，此后没有改过）。
select pg_temp.round_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$        source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id)
      values(k,n.user_id,n.project_id,repo_id,dest,candidate.base_sha,candidate.source_manifest_sha256,candidate.policy_version,
        candidate.members,'forming',n.node_id,n.binding_id,n.binding_generation,n.key_version,
        least(t+interval '90 seconds',expiry,n.qualification_expires_at,n.eligible_until),r) returning * into batch;$a$,
$r$        source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id,
        round)
      values(k,n.user_id,n.project_id,repo_id,dest,candidate.base_sha,candidate.source_manifest_sha256,candidate.policy_version,
        candidate.members,'forming',n.node_id,n.binding_id,n.binding_generation,n.key_version,
        least(t+interval '90 seconds',expiry,n.qualification_expires_at,n.eligible_until),r,candidate.round) returning * into batch;$r$);

-- 子批改基后继（RESIDENT_BASE_MOVED，M/20261201170000 写入的那段）：按 round 找批号；占用者不是作废批时 round 留 1，
-- 插入撞主键抛错、整笔回滚，与改前相同。
select pg_temp.round_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      candidate.base_sha:=payload->>'observedBaseSha';
      candidate.batch_id:=clued_private.ci_train_batch_key_v2(candidate);$a$,
$r$      candidate.base_sha:=payload->>'observedBaseSha';
      batch_round:=clued_private.ci_train_batch_round_v1(candidate);
      candidate.round:=coalesce((batch_round->>'round')::integer,1);
      candidate.batch_id:=clued_private.ci_train_batch_key_v2(candidate);$r$);
select pg_temp.round_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$        parent_batch_id,receipt_id)
      values(candidate.batch_id,candidate.user_id,candidate.project_id,candidate.repository_id,candidate.target_branch,
        candidate.base_sha,candidate.source_manifest_sha256,candidate.policy_version,candidate.members,'forming',candidate.node_id,
        candidate.binding_id,candidate.binding_generation,candidate.key_version,candidate.expires_at,candidate.parent_batch_id,
        candidate.receipt_id);$a$,
$r$        parent_batch_id,receipt_id,round)
      values(candidate.batch_id,candidate.user_id,candidate.project_id,candidate.repository_id,candidate.target_branch,
        candidate.base_sha,candidate.source_manifest_sha256,candidate.policy_version,candidate.members,'forming',candidate.node_id,
        candidate.binding_id,candidate.binding_generation,candidate.key_version,candidate.expires_at,candidate.parent_batch_id,
        candidate.receipt_id,candidate.round);$r$);

-- 并行二分的两个子批（M/20261201170000 的 ci_train_batch_bisect_parallel_v1，此后没有改过）：各自按 round 找批号，
-- 任一半被未结批或已完成批占用即拒（拒在任何写之前），两次插入带 round。
select pg_temp.round_patch('clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
$a$  r uuid; expiry_at timestamptz;$a$,
$r$  r uuid; expiry_at timestamptz; first_round jsonb; second_round jsonb;$r$);
select pg_temp.round_patch('clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
$a$  first.batch_id:=clued_private.ci_train_batch_key_v2(first);
  second.batch_id:=clued_private.ci_train_batch_key_v2(second);
  if exists(select 1 from clued_private.ci_train_batches_v2 d
      where d.batch_id in (first.batch_id,second.batch_id)) then
    return clued_private.ci_train_reject_v2('ci_head_lease_completed'); end if;$a$,
$r$  first_round:=clued_private.ci_train_batch_round_v1(first);
  if first_round->>'status'='rejected' then return first_round; end if;
  second_round:=clued_private.ci_train_batch_round_v1(second);
  if second_round->>'status'='rejected' then return second_round; end if;
  first.round:=(first_round->>'round')::integer;
  second.round:=(second_round->>'round')::integer;
  first.batch_id:=clued_private.ci_train_batch_key_v2(first);
  second.batch_id:=clued_private.ci_train_batch_key_v2(second);$r$);
select pg_temp.round_patch('clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
$a$    parent_batch_id,receipt_id)
  values(first.batch_id,first.user_id,first.project_id,first.repository_id,first.target_branch,first.base_sha,
    first.source_manifest_sha256,first.policy_version,first.members,'forming',first.node_id,first.binding_id,
    first.binding_generation,first.key_version,expiry_at,k,r) returning * into first;$a$,
$r$    parent_batch_id,receipt_id,round)
  values(first.batch_id,first.user_id,first.project_id,first.repository_id,first.target_branch,first.base_sha,
    first.source_manifest_sha256,first.policy_version,first.members,'forming',first.node_id,first.binding_id,
    first.binding_generation,first.key_version,expiry_at,k,r,first.round) returning * into first;$r$);
select pg_temp.round_patch('clued_private.ci_train_batch_bisect_parallel_v1(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)',
$a$    parent_batch_id,receipt_id)
  values(second.batch_id,second.user_id,second.project_id,second.repository_id,second.target_branch,second.base_sha,
    second.source_manifest_sha256,second.policy_version,second.members,'forming',second.node_id,second.binding_id,
    second.binding_generation,second.key_version,expiry_at,k,r) returning * into second;$a$,
$r$    parent_batch_id,receipt_id,round)
  values(second.batch_id,second.user_id,second.project_id,second.repository_id,second.target_branch,second.base_sha,
    second.source_manifest_sha256,second.policy_version,second.members,'forming',second.node_id,second.binding_id,
    second.binding_generation,second.key_version,expiry_at,k,r,second.round) returning * into second;$r$);

drop function pg_temp.round_patch(text,text,text,integer);
