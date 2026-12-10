-- 托管列车的队列只有一处（PLAN-train-queue-chain-20261202 §3.1 方案 W）。
-- 队列 = ci_train_work_v2 里托管入队、认领存活、head 授权未变、硬期限还够长、不在已落地批里的待办行，
-- 按 (queued_at, pr) 排；原生车头位时钟不再是托管路的判据。节点路（原生队列）一行不动。
-- 可重入：列 add column if not exists，函数 create or replace，替换器遇锚点次数不符即抛。

-- S1 入队时刻列（托管入队行的 expires_at 就是入队时刻，M/20261130150000:230）。
alter table clued_private.ci_train_work_v2 add column if not exists queued_at timestamptz;
update clued_private.ci_train_work_v2 set queued_at=expires_at where action='merge_queue_join' and queued_at is null;

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.queue_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_hosted_queue_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 两处必须同时改才语法成立的替换（例如开一层 if 和关它）。
create function pg_temp.queue_patch_pair(sig text, a1 text, r1 text, a2 text, r2 text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,a1,'')))<>length(a1) or (length(body)-length(replace(body,a2,'')))<>length(a2) then
    raise exception 'train_hosted_queue_patch_anchor_mismatch: % / %',sig,left(a1,80); end if;
  body:=replace(replace(body,a1,r1),a2,r2);
  execute body;
end $$;

-- 队列来源：托管＝待办行队列（第 1 行 head，其余 waiting）；非托管＝原生队列条目原样。
-- hosted 由调用方显式传入，函数里不自己判。
create or replace function clued_private.ci_train_queue_entries_v1(
  hosted boolean,u uuid,p uuid,repo_id bigint,repo text,branch text) returns jsonb
language plpgsql volatile set search_path='' as $$
begin
  if not hosted then
    return clued_private.work_claim_merge_queue_current_v1(u,'merge:'||repo||':'||branch)->'entries';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('work_key',r.work_key,'claim_id',r.claim_id,
      'state',case when r.n=1 then 'head' else 'waiting' end) order by r.n)
    from (
      select q.work_key,q.claim_id,row_number() over (order by coalesce(q.queued_at,q.expires_at),q.pr) n
      from clued_private.ci_train_work_v2 q
      join clued_private.work_claims_v1 c on c.user_id=q.user_id and c.claim_id=q.claim_id
      where q.user_id=u and q.project_id=p and q.repository_id=repo_id and q.target_branch=branch
        and q.action='merge_queue_join' and q.state='completed'
        and q.queue_settlement->>'admitted_by'='hosted'
        and q.queue_settlement->>'disposition' is distinct from 'discard'
        and c.status='ACTIVE' and c.expires_at>clock_timestamp()
        and c.hard_deadline_at>clock_timestamp()+interval '120 minutes'
        and clued_private.ci_train_head_claim_v2(q,repo) is not null
        and not exists(select 1 from clued_private.ci_train_batches_v2 b
          where b.user_id=q.user_id and b.project_id=q.project_id and b.repository_id=q.repository_id
            and b.target_branch=q.target_branch and b.state in ('landed','completed')
            and b.members @> jsonb_build_array(jsonb_build_object('pr',q.pr,'headSha',q.head_sha,
              'claimId',q.claim_id,'fence',q.claim_fence,'epoch',q.execution_epoch)))
    ) r),'[]'::jsonb);
end $$;

-- S2 0：batch_reserve 的候选批带上节点号，成员核对里才认得出托管执行者（不带则 batch.node_id 为空，又走回原生名次）。
select pg_temp.queue_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$candidate.user_id:=n.user_id; candidate.project_id:=n.project_id; candidate.repository_id:=repo_id;$a$,
$r$candidate.node_id:=n.node_id; candidate.user_id:=n.user_id; candidate.project_id:=n.project_id; candidate.repository_id:=repo_id;$r$);

-- S2 1：成员核对的队列来源与名次查找（托管条目带 work_key 就按它对；原生条目没有这个键，照旧只按认领）。
select pg_temp.queue_patch('clued_private.ci_train_batch_members_v2(clued_private.ci_train_batches_v2,text,boolean)',
$a$clued_private.work_claim_merge_queue_current_v1(batch.user_id,'merge:'||repo||':'||batch.target_branch)->'entries'$a$,
$r$clued_private.ci_train_queue_entries_v1(clued_private.ci_train_is_executor_v1(batch.node_id),batch.user_id,batch.project_id,batch.repository_id,repo,batch.target_branch)$r$);
select pg_temp.queue_patch('clued_private.ci_train_batch_members_v2(clued_private.ci_train_batches_v2,text,boolean)',
$a$where e->>'claim_id'=member->>'claimId' and e->>'state' in ('head','waiting');$a$,
$r$where e->>'claim_id'=member->>'claimId' and coalesce(e->>'work_key',w.work_key)=w.work_key and e->>'state' in ('head','waiting');$r$);

-- S2 2：work_pending 的队列子查询。
select pg_temp.queue_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$clued_private.work_claim_merge_queue_current_v1(n.user_id,'merge:'||repo||':'||branch)->'entries')
            with ordinality as native(entry,rank)$a$,
$r$clued_private.ci_train_queue_entries_v1(hosted,n.user_id,n.project_id,repo_id,repo,branch))
            with ordinality as native(entry,rank)$r$);
select pg_temp.queue_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$join clued_private.ci_train_work_v2 q on q.claim_id::text=entry->>'claim_id'$a$,
$r$join clued_private.ci_train_work_v2 q on q.claim_id::text=entry->>'claim_id' and q.work_key=coalesce(entry->>'work_key',q.work_key)$r$);

-- S2 3：批命令里的成员复核，托管执行者不再要求名次（名次只在 batch_reserve 核）。
select pg_temp.queue_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$clued_private.ci_train_batch_members_v2(batch,repo,op not in ('landing_reconcile','landing_invalidate'))$a$,
$r$clued_private.ci_train_batch_members_v2(batch,repo,op not in ('landing_reconcile','landing_invalidate') and not clued_private.ci_train_is_executor_v1(n.node_id))$r$);


-- S3 入队以待办行为准：原生入队不再是判据（失败只当没入，待办行照写），行在即在队；
-- 同 head 早退时补老行的入队时刻（不改次序）；新入队与换代重入队写 queued_at=t（排队尾）；答 not_queued 带原因。
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$      return verdict||jsonb_build_object('train_queue','queued','work_key',k); end if;$a$,
$r$      update clued_private.ci_train_work_v2 set queued_at=coalesce(queued_at,expires_at) where work_key=k;
      return verdict||jsonb_build_object('train_queue','queued','work_key',k); end if;$r$);
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$    insert into clued_private.ci_train_call_v2 values (pg_current_xact_id(),u,b.id,p,'merge_queue_join');
    joined:=clued_private.work_claim_ci_queue_join_v1(b,jsonb_build_object('action','merge_queue_join',
      'scope',p_input->>'scope','pr_ref',p_input->>'pr_ref','head_sha',head));
    delete from clued_private.ci_train_call_v2 where transaction_id=pg_current_xact_id();
    if joined->'joined' is distinct from 'true'::jsonb and joined->>'reason' is distinct from 'already_queued' then
      return verdict||jsonb_build_object('train_queue','not_queued','reason',coalesce(joined->>'reason',joined->>'error_code')); end if;$a$,
$r$    begin
      insert into clued_private.ci_train_call_v2 values (pg_current_xact_id(),u,b.id,p,'merge_queue_join');
      joined:=clued_private.work_claim_ci_queue_join_v1(b,jsonb_build_object('action','merge_queue_join',
        'scope',p_input->>'scope','pr_ref',p_input->>'pr_ref','head_sha',head));
      delete from clued_private.ci_train_call_v2 where transaction_id=pg_current_xact_id();
    exception when others then joined:='{}'::jsonb; end;$r$);
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$      key_version,expires_at,deadline_at,state,queue_settlement,receipt_id)$a$,
$r$      key_version,expires_at,deadline_at,state,queue_settlement,receipt_id,queued_at)$r$);
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$jsonb_build_object('disposition','join','admitted_by','hosted'),r)$a$,
$r$jsonb_build_object('disposition','join','admitted_by','hosted'),r,t)$r$);
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$queue_settlement=excluded.queue_settlement,receipt_id=excluded.receipt_id;$a$,
$r$queue_settlement=excluded.queue_settlement,receipt_id=excluded.receipt_id,queued_at=excluded.queued_at;$r$);
select pg_temp.queue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$      return verdict||jsonb_build_object('train_queue','not_queued'); end if;$a$,
$r$      return verdict||jsonb_build_object('train_queue','not_queued','reason',
        case when n.node_id is null then 'executor_missing' when repo_id is null then 'repository_unregistered'
          else 'claim_missing' end); end if;$r$);

-- S4 退回成员只写待办行：原生退回答复判定对托管豁免（防原生答复以后变化）；退回成员的待办行置 released 才会离队。
select pg_temp.queue_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$if subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required' then$a$,
$r$if not clued_private.ci_train_is_executor_v1(n.node_id) and (subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required') then$r$,2);
select pg_temp.queue_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_cleanup',k,$a$,
$r$    if reason in ('FRONT_NEEDS_MAIN_MERGE','OWNER_REVIEW_REQUIRED','TRAIN_LANDING_CHECK_FAILED') and member is not null
      and clued_private.ci_train_is_executor_v1(n.node_id) then
      update clued_private.ci_train_work_v2 q set state='released',expires_at=least(t,q.deadline_at),queue_settlement=null
        where q.user_id=n.user_id and q.project_id=n.project_id and q.repository_id=repo_id
          and q.target_branch=batch.target_branch and q.action='merge_queue_join'
          and q.pr=(member->>'pr')::bigint and q.head_sha=member->>'headSha';
    end if;
    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_cleanup',k,$r$);
select pg_temp.queue_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    if verification->>'status'='ok' then$a$,
$r$    if verification->>'status'='ok' or hosted and op='merge_slot_return' then$r$);

-- S5 落地后收尾不拒：落地是事实，收尾只是记账。认领已不在、已被别的路径结清、读不到授权 head、原生收尾答不 ok，
-- 一律记 adoption_state=claim_gone 并让批走到 completed（节点路也走这个函数，落地后收尾不拒对两条路都对）。
select pg_temp.queue_patch('clued_private.ci_train_batch_adopt_v2(clued_private.ci_nodes_v1,text,text,clued_private.ci_train_batches_v2,jsonb)',
$a$  elsif current_head is null then
    return clued_private.ci_train_reject_v2('ci_work_lease_stale');$a$,
$r$  elsif current_head is null then
    adoption_state:='claim_gone';$r$);
select pg_temp.queue_patch('clued_private.ci_train_batch_adopt_v2(clued_private.ci_nodes_v1,text,text,clued_private.ci_train_batches_v2,jsonb)',
$a$    if answer->>'status' is distinct from 'ok' or answer->>'reason'='admission_binding_required' then return answer; end if;$a$,
$r$    if answer->>'reason'='admission_binding_required' then return answer; end if;
    if answer->>'status' is distinct from 'ok' then adoption_state:='claim_gone'; end if;$r$);
select pg_temp.queue_patch_pair('clued_private.ci_train_batch_adopt_v2(clued_private.ci_nodes_v1,text,text,clued_private.ci_train_batches_v2,jsonb)',
$a$  if c.claim_id is null then return clued_private.ci_train_reject_v2('ci_work_lease_stale'); end if;
  select a.head_sha into current_head$a$,
$r$  if c.claim_id is null then adoption_state:='claim_gone'; end if;
  if c.claim_id is not null then
  select a.head_sha into current_head$r$,
$a$    or c.released_evidence_ref is distinct from target_pr||'@'||member_merge_sha then
    return clued_private.ci_train_reject_v2('ci_work_lease_stale');
  end if;$a$,
$r$    or c.released_evidence_ref is distinct from target_pr||'@'||member_merge_sha then
    adoption_state:='claim_gone';
  end if;
  end if;$r$);

-- S6 1：托管执行者入口白名单放行 claim_lease_extend（ci_train_command_v2 里的分支是现成的）。
select pg_temp.queue_patch('clued_private.ci_train_executor_command_v1(text,jsonb)',
$a$'queue_action_acquire','merge_slot_return','work_release')$a$,
$r$'queue_action_acquire','merge_slot_return','claim_lease_extend','work_release')$r$);

-- S7 3：换版时旧版本、尚在组装/等检查且没有在途落地与暂存的未结批，由服务端作废（回执原因 TRAIN_POLICY_CHANGED）；
-- 成员待办行不动，下一拍在新版本下重新成批。
create or replace function clued_private.ci_train_policy_invalidate_v1(
  n clued_private.ci_nodes_v1,repo_id bigint,branch text,source text,policy text) returns void
language plpgsql volatile set search_path='' as $$
declare b clued_private.ci_train_batches_v2; r uuid; t timestamptz:=clock_timestamp();
begin
  for b in select * from clued_private.ci_train_batches_v2 d
    where d.user_id=n.user_id and d.project_id=n.project_id and d.repository_id=repo_id and d.target_branch=branch
      and d.state in ('forming','sealed','waiting_checks')
      and (d.source_manifest_sha256,d.policy_version) is distinct from (source,policy)
      and coalesce(d.staging_state,'') not in ('sent','unknown')
      and not exists(select 1 from clued_private.ci_train_landing_v2 l
        where l.batch_id=d.batch_id and l.state in ('reserved','sent','unknown','settled'))
    for update
  loop
    r:=clued_private.ci_receipt_v1(n.user_id,n.project_id,'ci_train_batch_cleanup',b.batch_id,
      jsonb_build_object('generation',b.generation,'state',b.state,'reason','TRAIN_POLICY_CHANGED','testSha',b.test_sha));
    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r where batch_id=b.batch_id;
  end loop;
end $$;
revoke all on function clued_private.ci_train_policy_invalidate_v1(clued_private.ci_nodes_v1,bigint,text,text,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- S7 1：每拍 work_pending 把“托管入队、completed、不在未结批里”的待办行盖成现行 source/policy 版本（托管路上准入是服务端判的，
-- 与列车代码版本无关）；批行自己记着成批时的版本，批命令照旧按批行核。
select pg_temp.queue_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    return projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$a$,
$r$    if hosted then
      perform clued_private.ci_train_policy_invalidate_v1(n,repo_id,branch,source,cfg->>'policy_version');
      update clued_private.ci_train_work_v2 q set source_manifest_sha256=source,policy_version=cfg->>'policy_version'
        where q.user_id=n.user_id and q.project_id=n.project_id and q.repository_id=repo_id and q.target_branch=branch
          and q.action='merge_queue_join' and q.state='completed' and q.queue_settlement->>'admitted_by'='hosted'
          and (q.source_manifest_sha256,q.policy_version) is distinct from (source,cfg->>'policy_version')
          and not exists(select 1 from clued_private.ci_train_batches_v2 ub
            where ub.user_id=q.user_id and ub.project_id=q.project_id and ub.repository_id=q.repository_id
              and ub.target_branch=q.target_branch and ub.state not in ('completed','invalidated')
              and ub.members @> jsonb_build_array(jsonb_build_object('pr',q.pr,'headSha',q.head_sha,'claimId',q.claim_id,
                'fence',q.claim_fence,'epoch',q.execution_epoch)));
    end if;
    return projection||jsonb_build_object('status','ok','policy_version',cfg->>'policy_version',$r$);

-- S8 2：work_pending 另给 held 清单（托管入队、认领存活、硬期限不足 120 分钟、列车不开批的成员），列车据此在 PR 上提示重新认领。
select pg_temp.queue_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$'queue',coalesce(($a$,
$r$'held',case when hosted then coalesce((select jsonb_agg(jsonb_build_object('pr',q.pr,'headSha',q.head_sha,
        'hardDeadlineAt',c.hard_deadline_at) order by q.pr)
        from clued_private.ci_train_work_v2 q join clued_private.work_claims_v1 c on c.user_id=q.user_id and c.claim_id=q.claim_id
        where q.user_id=n.user_id and q.project_id=n.project_id and q.repository_id=repo_id and q.target_branch=branch
          and q.action='merge_queue_join' and q.state='completed' and q.queue_settlement->>'admitted_by'='hosted'
          and c.status='ACTIVE' and c.expires_at>clock_timestamp()
          and c.hard_deadline_at<=clock_timestamp()+interval '120 minutes'),'[]'::jsonb) else '[]'::jsonb end,
      'queue',coalesce(($r$);

-- C3 4：batch_cleanup 的原因白名单加入 TRAIN_CHAIN_MISMATCH（与 RESIDENT_BASE_MOVED 同样处理：不带 blockedMember、不退回成员）。
select pg_temp.queue_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED'))$a$,
$r$'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED','TRAIN_CHAIN_MISMATCH'))$r$);
revoke all on function clued_private.ci_train_queue_entries_v1(boolean,uuid,uuid,bigint,text,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;
