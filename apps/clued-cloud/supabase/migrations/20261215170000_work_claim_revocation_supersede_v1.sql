-- cd0d752d：换 epoch 后旧 epoch 的撤销待办永远 ack 不掉（revocation_ack 只收“行的 epoch = 认领当前 epoch”），
-- 会永久挡住认领终态释放（execution_pending）、activation drain_finish，并被 revocations_list 反复列出。
-- 新 epoch 的 capture 总会把全部目标在新 epoch 下重写一遍，所以旧行的撤销义务已由新行承担。
-- 做法：
--   1. 新函数 supersede_v1：旧 pending 行在新 epoch 已有同一目标（旧交叉行：PR 行与 head 行都在）则标记为已取代（acknowledged + superseded_by），
--      否则并入新 epoch（保住撤销义务）。不删行（independent_drains 有外键），不新增 state（读方都按 state<>'acknowledged' 判断）。
--   2. capture 在写完新行后调用它，“未 ack 的行只存在于当前 epoch”成为不变量。
--   3. capture 去交叉配对：每个 PR 一行(head 为空)，每个 admitted head 每个仓库一行(pr_ref 为空)；脚本对两类行的处理合起来与交叉行等价。
--   4. 一次性修复存量：对每个有旧 epoch pending 行的认领调用 supersede_v1。
-- 锚点局部替换（锚不到即抛），不照旧文重建。
create function clued_private.work_claim_revocation_supersede_v1(p_claim uuid,p_epoch bigint) returns integer
language plpgsql volatile security definer set search_path='' as $$
declare c clued_private.work_claims_v1; o clued_private.work_claim_revocation_outbox_v1;
  k uuid; moved integer:=0; superseded integer:=0;
begin
  select * into c from clued_private.work_claims_v1 where claim_id=p_claim;
  if not found then return 0; end if;
  -- 新 epoch 优先，同 epoch 内按 outbox_id 稳定；先并入的行可取代更旧的同目标行。
  for o in select * from clued_private.work_claim_revocation_outbox_v1
      where claim_id=p_claim and state='pending' and execution_epoch<p_epoch
      order by execution_epoch desc,outbox_id for update loop
    k:=null;
    select n.outbox_id into k from clued_private.work_claim_revocation_outbox_v1 n
      where n.claim_id=p_claim and n.execution_epoch=p_epoch and n.repository=o.repository
        and n.head_sha is not distinct from o.head_sha and n.pr_ref is not distinct from o.pr_ref
        and n.workflow is not distinct from o.workflow limit 1;
    -- 旧交叉行 (head,PR) 的义务 = PR 行（该 PR 全部提交与 auto-merge）+ head 行（该 head），两者都在新 epoch 即已覆盖。
    if k is null and o.head_sha is not null and o.pr_ref is not null
      and exists(select 1 from clued_private.work_claim_revocation_outbox_v1 n
        where n.claim_id=p_claim and n.execution_epoch=p_epoch and n.repository=o.repository
          and n.head_sha is null and n.pr_ref=o.pr_ref and n.workflow is not distinct from o.workflow) then
      select n.outbox_id into k from clued_private.work_claim_revocation_outbox_v1 n
        where n.claim_id=p_claim and n.execution_epoch=p_epoch and n.repository=o.repository
          and n.head_sha=o.head_sha and n.pr_ref is null and n.workflow is not distinct from o.workflow limit 1;
    end if;
    if k is null then
      update clued_private.work_claim_revocation_outbox_v1 set execution_epoch=p_epoch where outbox_id=o.outbox_id;
      moved:=moved+1;
    else
      update clued_private.work_claim_revocation_outbox_v1 set state='acknowledged',acknowledged_at=clock_timestamp(),
        evidence=jsonb_build_object('superseded_by',k,'superseded_epoch',p_epoch,'from_epoch',o.execution_epoch)
        where outbox_id=o.outbox_id;
      superseded:=superseded+1;
    end if;
  end loop;
  if moved+superseded>0 then
    insert into public.clued_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata)
    values(c.user_id,c.context_key,'work_claim_revocation_superseded','work_claim',c.claim_id::text,c.fence,
      jsonb_build_object('receipt_kind','WORK_CLAIM_REVOCATION_SUPERSEDED','claim_id',c.claim_id,
        'execution_epoch',p_epoch,'moved',moved,'superseded',superseded));
  end if;
  return moved+superseded;
end $$;
revoke all on function clued_private.work_claim_revocation_supersede_v1(uuid,bigint)
  from public,anon,authenticated,service_role,clued_worker_gateway;

create function pg_temp.supersede_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'work_claim_supersede_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 去交叉配对：admitted head 的行不再带 pr_ref（每仓库每 head 一行，已存在则不重复写）。
select pg_temp.supersede_patch('clued_private.work_claim_revocations_capture_v1()',
$a$split_part(bound_target,'#',1),head,bound_target$a$,
$r$split_part(bound_target,'#',1),head,null::text$r$);
select pg_temp.supersede_patch('clued_private.work_claim_revocations_capture_v1()',
$a$from unnest(old.admitted_heads) h(head) where head ~ '^[0-9a-f]{40}$';$a$,
$r$from unnest(old.admitted_heads) h(head) where head ~ '^[0-9a-f]{40}$'
            and not exists(select 1 from clued_private.work_claim_revocation_outbox_v1 x
              where x.claim_id=old.claim_id and x.execution_epoch=new.execution_epoch
                and x.repository=split_part(bound_target,'#',1) and x.head_sha=head
                and x.pr_ref is null and x.workflow is null);$r$);
-- 新行写完后并入/取代旧 epoch 的未 ack 行。
select pg_temp.supersede_patch('clued_private.work_claim_revocations_capture_v1()',
$a$new.execution_handover_pending:=true;$a$,
$r$perform clued_private.work_claim_revocation_supersede_v1(old.claim_id,new.execution_epoch);
  new.execution_handover_pending:=true;$r$);

drop function pg_temp.supersede_patch(text,text,text,integer);

-- 存量修复：每个有旧 epoch pending 行的认领，旧行并入或被当前 epoch 取代。
select clued_private.work_claim_revocation_supersede_v1(c.claim_id,c.execution_epoch)
from clued_private.work_claims_v1 c
where exists(select 1 from clued_private.work_claim_revocation_outbox_v1 o
  where o.claim_id=c.claim_id and o.state='pending' and o.execution_epoch<c.execution_epoch);
