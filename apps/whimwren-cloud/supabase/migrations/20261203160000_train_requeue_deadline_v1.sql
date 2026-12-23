-- 同一 head 退队后再入队：复用旧行、换代、期限随入队时刻重置（PLAN-train-requeue-check1-20261203 §2，任务 c8d5b41f）。
-- ci_train_executor_enqueue_v1 的 on conflict (work_key) do update 原先只写 expires_at=t 不写 deadline_at，
-- 旧行 deadline_at 还是首次入队时刻，必撞 ci_train_work_v2_check1（expires_at<=deadline_at），准入答 not_queued。
-- 只放宽、不多拒；存量行不修数据（下一次重入队即自愈）。可重入：锚点次数不符即抛，已施加过再跑同样抛、不会重复改。

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.requeue_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_requeue_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

select pg_temp.requeue_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$generation=clued_private.ci_train_work_v2.generation+1,expires_at=t,state='completed',$a$,
$r$generation=clued_private.ci_train_work_v2.generation+1,expires_at=t,deadline_at=excluded.deadline_at,state='completed',$r$);

drop function pg_temp.requeue_patch(text,text,text,integer);
