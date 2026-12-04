-- PR-C（cd7bb659）：执行保护开启不被已终结的老认领挡住。
-- 根因：20261108161615 把 work_claim_execution_activate_v1 的未映射检查从 w.bound_pr is null
-- 换成了 clued_private.work_claim_pr_compat_v1(w) is null，只有任务恰有一个 active PR 时才非空，
-- 于是 PR 已合并的终结认领全被判未映射，开启被 work_claim_activation_legacy_target_unmapped 拒。
-- 修法同一语义：更新前已终结的认领不需要撤销排空。用锚点局部替换（锚不到即抛），不照 10-12 原文重建。
create function pg_temp.activation_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'work_claim_activation_terminal_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 改动一：未映射检查只拦在途认领（ACTIVE/DRAINING）；已终结的老认领不再挡住开启。
select pg_temp.activation_patch('clued_private.work_claim_execution_activate_v1(text)',
$a$      where clued_private.work_claim_pr_compat_v1(w) is null and h.head ~ '^[0-9a-f]{40}$'$a$,
$r$      where clued_private.work_claim_pr_compat_v1(w) is null and w.status in ('ACTIVE','DRAINING')
        and h.head ~ '^[0-9a-f]{40}$'$r$);

-- 改动二：已终结认领的 epoch 更新不再写撤销待办、不置 execution_handover_pending。
select pg_temp.activation_patch('clued_private.work_claim_revocations_capture_v1()',
$a$  if new.execution_epoch=old.execution_epoch or not clued_private.work_claim_execution_enabled_v1() then$a$,
$r$  if new.execution_epoch=old.execution_epoch or not clued_private.work_claim_execution_enabled_v1()
    or old.status not in ('ACTIVE','DRAINING') then$r$);

drop function pg_temp.activation_patch(text,text,text,integer);
