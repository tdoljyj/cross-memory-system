-- 块 B 无结论记账与第二次收敛（PLAN-train-missing-file-undetermined-20261203 §2 缺陷 2、§3 块 B）：
-- 同一（PR, head）第一次 TRAIN_CHECK_UNDETERMINED 作废时由服务端记一笔（事实只存这一张表）；
-- 第二次（批视图 priorUndetermined 为真）普通 TRAIN_CHECK_UNDETERMINED 被拒，只能按红收敛：
-- 单成员踢出（新原因 TRAIN_CHECK_UNDETERMINED_REPEATED，与 TRAIN_LANDING_CHECK_FAILED 同处理、含 merge_slot_touch 记 failed）、
-- 多成员无结论二分（batch_bisect 载荷带 undetermined: true，代替终结证据那一条守卫，其余守卫不变）。
-- 清账：成员落地（landing_reconcile 置 landed）或被踢出（…_REPEATED、TRAIN_LANDING_CHECK_FAILED）后那一笔失效。
-- 契约（块 C 按此写客户端）：批视图字段 priorUndetermined（布尔）；原因码 TRAIN_CHECK_UNDETERMINED_REPEATED；
-- 无结论二分的 batch_bisect 载荷带 undetermined: true（可不带 terminal）。
-- 只多收、不改旧客户端已有命令的结果。可重入：表 if not exists、函数 create or replace，替换器见已替换过即跳过，锚点次数不符即抛。

create table if not exists clued_private.ci_train_undetermined_v1 (
  user_id uuid not null references auth.users on delete cascade,
  project_id uuid not null,
  repository_id bigint not null,
  target_branch text not null,
  pr bigint not null check (pr>0),
  head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  recorded_at timestamptz not null default clock_timestamp(),
  receipt_id uuid not null references public.clued_audit_receipts(id),
  primary key (user_id,project_id,repository_id,target_branch,pr,head_sha)
);
alter table clued_private.ci_train_undetermined_v1 enable row level security;
revoke all on clued_private.ci_train_undetermined_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 视图与两处守卫（batch_cleanup、batch_bisect）读的同一个判定：批里任一成员有这一笔即为真。
create or replace function clued_private.ci_train_prior_undetermined_v1(batch clued_private.ci_train_batches_v2) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from jsonb_array_elements(batch.members) m
    join clued_private.ci_train_undetermined_v1 u
      on u.user_id=batch.user_id and u.project_id=batch.project_id and u.repository_id=batch.repository_id
     and u.target_branch=batch.target_branch and u.pr=(m->>'pr')::bigint and u.head_sha=m->>'headSha')
$$;
revoke all on function clued_private.ci_train_prior_undetermined_v1(clued_private.ci_train_batches_v2)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖上一份迁移是否同会话）。
create function pg_temp.undetermined_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处）：重入时什么都不做。只看替换文本、不看锚点——
  -- 有三处替换文本本身包含锚点原文（批视图 checksStartedAt 行、记账块、清账块），锚点还在不等于没替换过。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_undetermined_cap_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 批视图带出 priorUndetermined（锚点是视图里 checksStartedAt 那一行；fleet 探针 trainParallelBisect 的
-- bodyContains('checksStartedAt',batch.checks_started_at) 不受影响）。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_view_v2(clued_private.ci_train_batches_v2)',
$a$'checksStartedAt',batch.checks_started_at,$a$,
$r$'checksStartedAt',batch.checks_started_at,'priorUndetermined',clued_private.ci_train_prior_undetermined_v1(batch),$r$);

-- batch_bisect 的入参白名单加 undetermined；载荷标明无结论时 terminal 不再必带（没有终结证据可带）。
-- 锚点是 M/20261126174100:627-633 那句 ci_input_v1（'changedFiles' 由 M/20261203090000 加入），此后只做锚点替换，原文没变。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      'requiredRunsSha256','terminal','changedFiles']
      else array[]::text[] end,
    fields||case when op='landing_reconcile' then array_remove(keys,'observation') else keys end,32768);$a$,
$r$      'requiredRunsSha256','terminal','changedFiles']
      else array[]::text[] end
    ||case when op='batch_bisect' then array['undetermined'] else array[]::text[] end,
    fields||case when op='landing_reconcile' then array_remove(keys,'observation')
      when op='batch_bisect' and payload->'undetermined' is not null then array_remove(keys,'terminal')
      else keys end,32768);$r$);

-- batch_bisect：载荷标明无结论（undetermined: true）时，priorUndetermined 代替 ci_train_terminal_run_v2 那一条守卫，
-- 其余守卫不变（含 ci_train_failure_evidence_v1 与 evidence_digest）。无结论二分不需要终结证据。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      or clued_private.ci_train_terminal_run_v2(batch,payload->'terminal') is distinct from true
      or coalesce(payload->>'evidence_digest','') !~ '^[0-9a-f]{64}$'$a$,
$r$      or payload->'undetermined' is not null and jsonb_typeof(payload->'undetermined') is distinct from 'boolean'
      or (case when payload->'undetermined'='true'::jsonb then clued_private.ci_train_prior_undetermined_v1(batch) is not true
        else clued_private.ci_train_terminal_run_v2(batch,payload->'terminal') is distinct from true end)
      or coalesce(payload->>'evidence_digest','') !~ '^[0-9a-f]{64}$'$r$);

-- batch_cleanup 的原因白名单加 TRAIN_CHECK_UNDETERMINED_REPEATED（锚点为 M/20261202120000 C3 4 替换后的原文）。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED','TRAIN_CHAIN_MISMATCH'))$a$,
$r$'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED','TRAIN_CHECK_UNDETERMINED_REPEATED','TRAIN_CHAIN_MISMATCH'))$r$);

-- 原因分支链补两支：…_REPEATED 单成员踢出（守卫换成 priorUndetermined，处理含 merge_slot_touch 记 failed，
-- 与 TRAIN_LANDING_CHECK_FAILED 相同）；有这一笔时拒收普通的 TRAIN_CHECK_UNDETERMINED。
-- 锚点是 TRAIN_LANDING_CHECK_FAILED 分支的结尾（M/20261130150000 与 M/20261202120000 两次替换后的原文），
-- 末行同时把托管退回成员的那句 update 的原因表补上新原因。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      if not clued_private.ci_train_is_executor_v1(n.node_id) and (subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required') then
        return clued_private.ci_train_reject_v2('ci_work_lease_stale'); end if;
    end if;
    if reason in ('FRONT_NEEDS_MAIN_MERGE','OWNER_REVIEW_REQUIRED','TRAIN_LANDING_CHECK_FAILED') and member is not null$a$,
$r$      if not clued_private.ci_train_is_executor_v1(n.node_id) and (subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required') then
        return clued_private.ci_train_reject_v2('ci_work_lease_stale'); end if;
    end if;
    if reason='TRAIN_CHECK_UNDETERMINED_REPEATED' then
      member:=batch.members->0;
      if batch.state<>'waiting_checks' or jsonb_array_length(batch.members)<>1 or expiry is null
        or not n.publisher_approved or not n.hardening_observed
        or payload->>'testSha' is distinct from batch.test_sha or payload->>'observedBaseSha' is distinct from batch.base_sha
        or coalesce(payload->>'hard_cap_minutes','') !~ '^[0-9]{2,3}$'
        or clued_private.ci_train_prior_undetermined_v1(batch) is not true
        then return clued_private.ci_train_reject_v2('ci_work_lease_stale'); end if;
      insert into clued_private.ci_train_call_v2 values (pg_current_xact_id(),n.user_id,n.binding_id,n.project_id,'merge_slot_touch');
      subject_proof:=public.clued_work_merge_slot_touch_v1(proof,jsonb_build_object(
        'scope','project:'||n.project_id,'pr_ref',repo||'#'||(member->>'pr'),'head_sha',member->>'headSha',
        'ci_state','failed','hard_cap_minutes',payload->'hard_cap_minutes'));
      delete from clued_private.ci_train_call_v2 where transaction_id=pg_current_xact_id();
      if not clued_private.ci_train_is_executor_v1(n.node_id) and (subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required') then
        return clued_private.ci_train_reject_v2('ci_work_lease_stale'); end if;
    end if;
    if reason='TRAIN_CHECK_UNDETERMINED' and clued_private.ci_train_prior_undetermined_v1(batch) then
      return clued_private.ci_train_reject_v2('ci_effect_unknown'); end if;
    if reason in ('FRONT_NEEDS_MAIN_MERGE','OWNER_REVIEW_REQUIRED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED_REPEATED') and member is not null$r$);

-- 记账：TRAIN_CHECK_UNDETERMINED 作废即给每个成员的（PR, head）记一笔；踢出（…_REPEATED、TRAIN_LANDING_CHECK_FAILED）清掉那一笔。
-- 锚点是 batch_cleanup 作废批行的那句 update（M/20261201170000 替换后的原文，全函数唯一）。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r
      where batch_id=k returning * into batch;$a$,
$r$    update clued_private.ci_train_batches_v2 set state='invalidated',expires_at=t,receipt_id=r
      where batch_id=k returning * into batch;
    if reason='TRAIN_CHECK_UNDETERMINED' then
      insert into clued_private.ci_train_undetermined_v1(user_id,project_id,repository_id,target_branch,pr,head_sha,receipt_id)
        select batch.user_id,batch.project_id,batch.repository_id,batch.target_branch,(m->>'pr')::bigint,m->>'headSha',r
        from jsonb_array_elements(batch.members) m
        on conflict (user_id,project_id,repository_id,target_branch,pr,head_sha) do nothing;
    elsif reason in ('TRAIN_CHECK_UNDETERMINED_REPEATED','TRAIN_LANDING_CHECK_FAILED') then
      delete from clued_private.ci_train_undetermined_v1 u
        where (u.user_id,u.project_id,u.repository_id,u.target_branch,u.pr,u.head_sha) in
          (select batch.user_id,batch.project_id,batch.repository_id,batch.target_branch,(m->>'pr')::bigint,m->>'headSha'
            from jsonb_array_elements(batch.members) m);
    end if;$r$);

-- 清账：成员随批落地（landing_reconcile 置 landed）后那一笔失效。锚点是落地对账改批行那句 update 的末行。
select pg_temp.undetermined_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$        receipt_id=r where batch_id=k;$a$,
$r$        receipt_id=r where batch_id=k;
      if op='landing_reconcile' then
        delete from clued_private.ci_train_undetermined_v1 u
          where (u.user_id,u.project_id,u.repository_id,u.target_branch,u.pr,u.head_sha) in
            (select batch.user_id,batch.project_id,batch.repository_id,batch.target_branch,(m->>'pr')::bigint,m->>'headSha'
              from jsonb_array_elements(batch.members) m);
      end if;$r$);

drop function pg_temp.undetermined_patch(text,text,text,integer);
