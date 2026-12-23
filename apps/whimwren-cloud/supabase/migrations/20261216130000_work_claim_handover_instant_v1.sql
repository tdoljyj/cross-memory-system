-- f6c8dcd7（PLAN-f6c8dcd7-A2 §3，方案 A：交接当场发钥匙）。
-- 1. work_claim_handover_deliver_v1：删掉“未 drained 就返回 pending”的分支，当场清 pending、签发钥匙。
-- 2. capture 触发器 work_claim_revocations_capture_v1：去掉三段 outbox 写入和 supersede 调用；保留终态清 pending、
--    早退判断，以及 new.execution_handover_pending:=true（承重：网页交接的第二次 update 若让 pending 从 false 变 true，
--    会再触发一次 epoch+1，delivery 的 epoch 就成了过期值，deliver 判 stale）。
-- 3. 存量退役（只动旧 epoch、且所属认领没有未完成 activation drain 的行）：
--    - 仍 open 的旧 epoch publications：照 20261031060000/20261031090000 的 publication_reconcile 语义，逐行先写回执
--      （operation work_claim_publication_retired，metadata 带 retired_by: f6c8dcd7），再把回执 id 写进 finished_receipt_id，
--      state 置 reconciled（不再裸改状态、不留空回执）；
--    - pending 的 outbox 行置 acknowledged（evidence 写 retired_by: f6c8dcd7、retired_epoch、previous_evidence）。
--      条件收窄为：o.execution_epoch < 所属认领 c.execution_epoch，且该认领在 clued_private.work_claim_activation_drains_v1
--      没有 completed_at is null 的未完成 drain。原因：当前 epoch 的 pending 行仍是活的撤销义务；未完成的 activation drain
--      要靠 work_claim_activation_drain_finish_v1 等 outbox 排空才收尾，提前 ack 会被 work_claim_activation_ack_v1
--      触发器误判为已排空（提前清 execution_handover_pending、完成 drain）。
-- 4. execution_current_v1 增加 authorized_current（当前 epoch 有该 head 未撤销授权、认领不是 pending、当前 epoch 还没有准入；
--    授权匹配与 work_claim_pr_authorization_v1 同谓词，含 h.binding_id=c.holder_binding_id）。
-- 5. independent_reopen_v1 与 work_claim_ci_command_v1 的 publication_finish 分支：publication 的 execution_epoch
--    小于认领当前 epoch 且认领没有未完成 drain 时不再写回 open（revoke 作业已删，没人再关它），改为按第 3 条的方式置
--    reconciled 并留回执（retired_by: f6c8dcd7）。
-- 6. 第 5 条两处的注释更正：判据 is distinct from 且 <= 与改动前的单边小于等价（对非 null 值就是 <，null 两边都不命中）。
--    若出现 publication.execution_epoch 大于认领当前 epoch 的行，它不满足该判据、不会被 retire；此后 publication_finish
--    原有的 update 仍会因 p.execution_epoch<>c.execution_epoch 为真把它置 open，independent_reopen 随后的 update 通常保持
--    published（只在认领 pending、非 ACTIVE、已过期时才置 open）。现有写入路径不产生这种行：创建 publication 时
--    execution_epoch 取认领当时的 c.execution_epoch（20261029050000:139-141、20261031090000:876-880）。
-- 三个函数与第 5 条两处全部用锚点局部替换（pg_get_functiondef + pg_temp.handover_patch，锚不到即抛），不整函数重建。
-- outbox/publication 表、revocations_list、ack、drained 这些对象本次不删。
--
-- 底稿（锚点所在的生产定义）：
--   deliver：20261011131755:988-1010（此后无补丁）
--   capture：20261012114500:62-94 经 20261108161615（declare bound_target、foreach 去交叉配对）、
--            20261201143000（终态早退）、20261215170000（head 行 pr_ref 置空、新行写完后 supersede）、
--            20261215180000（终态清 pending）叠加后的形态
--   execution_current：20261012114500:6-59 经 20261023010000（role 生效时间）、20261105160000 + 20261106150000
--            （issue-time 判定）、20261108161615（PR 绑定读权）叠加后的形态
--   independent_reopen：20261029050000:207-219
--   work_claim_ci_command_v1：20261031090000:644 起（20261031060000 的 2a 定义加 failover），publication_finish 分支的 update

-- 回执 + 退役助手（照 20261031060000/20261031090000 的 work_claim_ci_receipt_v1、publication_reconcile 的写法：
-- 先写回执，再把回执 id 写进 finished_receipt_id；回执里带 retired_by: f6c8dcd7）。
create or replace function clued_private.work_claim_publication_retire_v1(p_publication uuid,p_reason text) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare p clued_private.work_claim_publications_v1; c clued_private.work_claims_v1; receipt uuid;
begin
  select * into p from clued_private.work_claim_publications_v1 where publication_id=p_publication for update;
  if p.publication_id is null or p.state='reconciled' then return p.finished_receipt_id; end if;
  select * into c from clued_private.work_claims_v1 where claim_id=p.claim_id;
  if c.claim_id is null then return null; end if;
  insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(p.user_id,c.holder_binding_id,c.context_key,'work_claim_publication_retired','work_claim',c.claim_id::text,c.execution_epoch,
    jsonb_build_object('receipt_kind','WORK_CLAIM_PUBLICATION_RETIRED','retired_by','f6c8dcd7','retired_reason',p_reason,
      'publication_id',p.publication_id,'repository',p.repository,'head_sha',p.head_sha,'pr_ref',p.pr_ref,'run_id',p.run_id,
      'retired_epoch',p.execution_epoch,'claim_execution_epoch',c.execution_epoch,'claim_id',c.claim_id,
      'execution_epoch',p.execution_epoch)) returning id into receipt;
  update clued_private.work_claim_publications_v1 set state='reconciled',
    finished_at=coalesce(p.finished_at,clock_timestamp()),finished_receipt_id=receipt where publication_id=p.publication_id;
  return receipt;
end $$;
revoke all on function clued_private.work_claim_publication_retire_v1(uuid,text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 锚点局部替换（照 20261201143000 / 20261215170000 的 pg_temp.patch）：取 pg_get_functiondef，按锚点替换，
-- 次数不符即 raise exception，再执行。不整函数重建，不静默回退生产上的其它补丁。
create function pg_temp.handover_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'work_claim_handover_instant_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 1. deliver：删掉“未 drained 就返回 pending”的分支（交接当场清 pending、签发钥匙）。
select pg_temp.handover_patch('clued_private.work_claim_handover_deliver_v1(clued_private.work_claim_handover_deliveries_v1)',
$a$  if not clued_private.work_claim_handover_drained_v1(c) then
    return jsonb_build_object('status','pending','delivery_id',d.delivery_id,'receipt_id',d.receipt_id,
      'claim',clued_private.work_claim_view(c),'execution_epoch',c.execution_epoch); end if;
$a$,
$r$  -- f6c8dcd7：交接当场清 pending、签发钥匙，不再等撤销排空（revoke 作业已删）。
$r$);

-- 2. capture：去掉三段 outbox 写入与 supersede 调用；保留终态清 pending、早退判断与 new.execution_handover_pending:=true。
select pg_temp.handover_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  insert into clued_private.work_claim_revocation_outbox_v1
    (user_id,claim_id,context_key,execution_epoch,repository,head_sha,pr_ref,workflow)
    select distinct old.user_id,old.claim_id,old.context_key,new.execution_epoch,
      a.repository,a.head_sha,a.pr_ref,a.workflow
    from clued_private.work_claim_head_authorizations_v1 a
    where a.claim_id=old.claim_id and a.execution_epoch<new.execution_epoch;
$a$,
$r$  -- f6c8dcd7：新路不再写撤销待办（旧 epoch 的 pending 行由下面的存量退役按条件收掉）。
$r$);
select pg_temp.handover_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  insert into clued_private.work_claim_revocation_outbox_v1
    (user_id,claim_id,context_key,execution_epoch,repository,head_sha,pr_ref,workflow)
    select distinct old.user_id,old.claim_id,old.context_key,new.execution_epoch,
      a.repository,a.head_sha,a.pr_ref,a.workflow
    from clued_private.work_claim_execution_admissions_v1 a
    where a.claim_id=old.claim_id and a.execution_epoch<new.execution_epoch;
$a$,$r$$r$);
select pg_temp.handover_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  foreach bound_target in array clued_private.work_claim_pr_refs_v1(old,false) loop
          insert into clued_private.work_claim_revocation_outbox_v1(user_id,claim_id,context_key,execution_epoch,repository,pr_ref)
          values(old.user_id,old.claim_id,old.context_key,new.execution_epoch,split_part(bound_target,'#',1),bound_target);
          insert into clued_private.work_claim_revocation_outbox_v1(user_id,claim_id,context_key,execution_epoch,repository,head_sha,pr_ref)
          select distinct old.user_id,old.claim_id,old.context_key,new.execution_epoch,split_part(bound_target,'#',1),head,null::text
          from unnest(old.admitted_heads) h(head) where head ~ '^[0-9a-f]{40}$'
            and not exists(select 1 from clued_private.work_claim_revocation_outbox_v1 x
              where x.claim_id=old.claim_id and x.execution_epoch=new.execution_epoch
                and x.repository=split_part(bound_target,'#',1) and x.head_sha=head
                and x.pr_ref is null and x.workflow is null);
        end loop;
$a$,$r$$r$);
select pg_temp.handover_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  perform clued_private.work_claim_revocation_supersede_v1(old.claim_id,new.execution_epoch);
$a$,$r$$r$);

-- 4. execution_current：增加 authorized_current（当前 epoch 有该 head 未撤销授权、认领不是 pending、当前 epoch 还没有准入）。
--    授权匹配与 work_claim_pr_authorization_v1（20261108161615:394-402）同谓词，含 h.binding_id=c.holder_binding_id。
select pg_temp.handover_patch('clued_private.work_claim_execution_current_v1(jsonb)',
$a$  holder public.clued_agent_bindings; ci public.clued_agent_bindings; found_guard boolean:=false;$a$,
$r$  holder public.clued_agent_bindings; ci public.clued_agent_bindings; found_guard boolean:=false;
  authorized boolean:=false;$r$);
select pg_temp.handover_patch('clued_private.work_claim_execution_current_v1(jsonb)',
$a$    return jsonb_build_object('status','ok','guard_required',false,'epoch_current',null); end if;$a$,
$r$    return jsonb_build_object('status','ok','guard_required',false,'epoch_current',null,'authorized_current',false); end if;$r$);
select pg_temp.handover_patch('clued_private.work_claim_execution_current_v1(jsonb)',
$a$    if a.admission_id is null then continue; end if;$a$,
$r$    if a.admission_id is null then
      -- 当前 epoch 还没有准入：只有该 head 在当前 epoch 已有未撤销授权、且认领不是 pending（上面的 continue 已排除）时，
      -- 重新准入才有意义（hostedRequeue 据此重跑该 head 的准入 run）。
      if exists(select 1 from clued_private.work_claim_head_authorizations_v1 h where h.claim_id=c.claim_id
          and h.user_id=c.user_id and h.binding_id=c.holder_binding_id and h.execution_epoch=c.execution_epoch
          and h.revoked_at is null and h.repository=repo and h.head_sha=head and h.target_branch=branch
          and h.copy_index is not distinct from c.copy_index and h.workflow is not distinct from wf
          and (h.pr_ref=pr or h.pr_ref is null)) then authorized:=true; end if;
      continue; end if;$r$);
select pg_temp.handover_patch('clued_private.work_claim_execution_current_v1(jsonb)',
$a$      return jsonb_build_object('status','ok','guard_required',true,'epoch_current',true);$a$,
$r$      return jsonb_build_object('status','ok','guard_required',true,'epoch_current',true,'authorized_current',false);$r$);
select pg_temp.handover_patch('clued_private.work_claim_execution_current_v1(jsonb)',
$a$  return jsonb_build_object('status','ok','guard_required',found_guard,
    'epoch_current',case when found_guard then false else null end);$a$,
$r$  return jsonb_build_object('status','ok','guard_required',found_guard,
    'epoch_current',case when found_guard then false else null end,'authorized_current',authorized);$r$);

-- 5a. independent_reopen：publication 的 execution_epoch 小于认领当前 epoch 且认领无未完成 drain 时，不写回 open
--     （revoke 作业已删，没人再关它），改为置 reconciled 并留回执（retired_by: f6c8dcd7）。
select pg_temp.handover_patch('clued_private.work_claim_independent_reopen_v1()',
$a$    update clued_private.work_claim_publications_v1 set state='open' where claim_id=new.claim_id
      and independent_identity is not null and state='published'
      and (execution_epoch<new.execution_epoch or new.execution_handover_pending or new.status<>'ACTIVE'
        or new.expires_at<=clock_timestamp());$a$,
$r$    perform clued_private.work_claim_publication_retire_v1(p.publication_id,'independent_reopen_old_epoch')
    from clued_private.work_claim_publications_v1 p
    where p.claim_id=new.claim_id and p.independent_identity is not null and p.state='published'
      -- f6c8dcd7 O4：此判据与改动前的单边小于等价（对非 null 值 is distinct from 且 <= 就是 <，null 两边都不命中）。
      -- 若出现 execution_epoch 大于当前认领 epoch 的行，它不满足本条件、不会被 retire；随后的 update 只在认领 pending、
      -- 非 ACTIVE、已过期时才置 open，通常保持 published。现有写入路径不产生这种行：创建 publication 时 execution_epoch
      -- 取认领当时的 c.execution_epoch（20261029050000:139-141、20261031090000:876-880）。
      and p.execution_epoch is distinct from new.execution_epoch and p.execution_epoch<=new.execution_epoch
      and not exists(select 1 from clued_private.work_claim_activation_drains_v1 d
        where d.claim_id=p.claim_id and d.completed_at is null);
    update clued_private.work_claim_publications_v1 set state='open' where claim_id=new.claim_id
      and independent_identity is not null and state='published'
      and (execution_epoch<new.execution_epoch or new.execution_handover_pending or new.status<>'ACTIVE'
        or new.expires_at<=clock_timestamp());$r$);

-- 5b. publication_finish：同上。旧 epoch publication 不写回 open，按 publication_reconcile 的语义置 reconciled、
--     回执写进 finished_receipt_id，直接返回该回执（must_revoke=true）。
select pg_temp.handover_patch('clued_private.work_claim_ci_command_v1(text,jsonb)',
$a$      update clued_private.work_claim_publications_v1 set state=case
        when p.execution_epoch<>c.execution_epoch or c.execution_handover_pending
          or c.status<>'ACTIVE' or c.expires_at<=clock_timestamp() then 'open' else 'published' end,
        check_run_id=p_input->>'check_run_id',finished_at=clock_timestamp() where publication_id=p.publication_id;$a$,
$r$      -- f6c8dcd7 O4：此判据与改动前的单边小于等价（对非 null 值 is distinct from 且 <= 就是 <，null 两边都不命中）。
      -- 若出现 execution_epoch 大于当前认领 epoch 的行，它不满足本条件、不会被 retire，仍会由下面原有的 update 置 open
      -- （p.execution_epoch<>c.execution_epoch 为真）。现有写入路径不产生这种行：创建 publication 时 execution_epoch
      -- 取认领当时的 c.execution_epoch（20261029050000:139-141、20261031090000:876-880）。
      if p.execution_epoch is distinct from c.execution_epoch and p.execution_epoch<=c.execution_epoch
        and not exists(select 1 from clued_private.work_claim_activation_drains_v1 d
          where d.claim_id=c.claim_id and d.completed_at is null) then
        receipt:=clued_private.work_claim_publication_retire_v1(p.publication_id,'publication_finish_old_epoch');
        update clued_private.work_claim_publications_v1 set check_run_id=p_input->>'check_run_id'
          where publication_id=p.publication_id;
        return jsonb_build_object('status','committed','receipt_id',receipt,'execution_epoch',p.execution_epoch,'must_revoke',true);
      end if;
      update clued_private.work_claim_publications_v1 set state=case
        when p.execution_epoch<>c.execution_epoch or c.execution_handover_pending
          or c.status<>'ACTIVE' or c.expires_at<=clock_timestamp() then 'open' else 'published' end,
        check_run_id=p_input->>'check_run_id',finished_at=clock_timestamp() where publication_id=p.publication_id;$r$);

drop function pg_temp.handover_patch(text,text,text,integer);

-- 存量退役一：旧 epoch 仍 open 的 publication 逐行留回执再关（只动执行 epoch 已前移、且认领没有未完成 activation drain 的行）。
do $retire_open_publications$
declare pub record;
begin
  for pub in select p.publication_id from clued_private.work_claim_publications_v1 p
      join clued_private.work_claims_v1 c on c.claim_id=p.claim_id
      where p.state='open' and p.execution_epoch<c.execution_epoch
        and not exists(select 1 from clued_private.work_claim_activation_drains_v1 d
          where d.claim_id=p.claim_id and d.completed_at is null)
      order by p.publication_id loop
    perform clued_private.work_claim_publication_retire_v1(pub.publication_id,'handover_instant_stock_retire');
  end loop;
end $retire_open_publications$;

-- 存量退役二：旧 epoch 的 pending 撤销待办置 acknowledged（evidence 写 retired_by: f6c8dcd7）。
-- 条件：o.execution_epoch < 所属认领当前 execution_epoch（当前 epoch 的 pending 仍是活的撤销义务，新路不再产生旧 epoch 行）；
-- 且该认领在 work_claim_activation_drains_v1 没有 completed_at is null 的未完成 activation drain
-- （未完成 drain 靠 work_claim_activation_drain_finish_v1 等 outbox 排空才会收尾；提前 ack 会被
--  work_claim_activation_ack_v1 触发器误判为已排空，提前清 execution_handover_pending 并完成 drain）。
update clued_private.work_claim_revocation_outbox_v1 o set state='acknowledged',
  acknowledged_at=clock_timestamp(),
  evidence=jsonb_build_object('retired_by','f6c8dcd7','retired_epoch',o.execution_epoch,
    'previous_evidence',coalesce(o.evidence,'null'::jsonb))
from clued_private.work_claims_v1 c
where o.claim_id=c.claim_id and o.state='pending' and o.execution_epoch<c.execution_epoch
  and not exists(select 1 from clued_private.work_claim_activation_drains_v1 d
    where d.claim_id=o.claim_id and d.completed_at is null);
