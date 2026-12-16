-- cd0d752d：终态认领不得带 execution_handover_pending。
-- 根因：认领在交接收尾前过期（work_claim_expire_due 只改 status），之后唯一的清除路径 deliver_v1 因认领非 ACTIVE 被拒，
-- 标记被永久冻住，Console 一直显示“交接处理中”。
-- 修法：capture 触发器（before update）在认领不在 ACTIVE/DRAINING 时当场把标记置 false，成为不变量，不依赖谁来收尾。
-- epoch 不变，不产生撤销单。锚点局部替换（锚不到即抛），不整函数重建。
create function pg_temp.pending_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'work_claim_pending_terminal_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.pending_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  if new.execution_epoch=old.execution_epoch or not clued_private.work_claim_execution_enabled_v1()$a$,
$r$  if new.status not in ('ACTIVE','DRAINING') then new.execution_handover_pending:=false; end if;
  if new.execution_epoch=old.execution_epoch or not clued_private.work_claim_execution_enabled_v1()$r$);

drop function pg_temp.pending_patch(text,text,text,integer);

-- 存量：已终结认领上遗留的标记全部清掉（通用条件，不写死 id；ACTIVE/DRAINING 的不动）。
update clued_private.work_claims_v1 set execution_handover_pending=false
where status in ('RELEASED','EXPIRED','SUPERSEDED') and execution_handover_pending;
