-- 队首上车门未过时整列卡死（任务 92483ad3，PLAN-train-head-rank-stall-20261203 §2 方案 A）：
-- batch_reserve 的成员核对只要求每个成员在队、名次严格递增，不再要求批首是第 1 名。
-- 框架 2.4 与修订 13：没过上车门（等待或已红）的成员留在原位、跳过本批，不阻塞后面的成员；
-- 原条件 `prior_rank=0 and rank<>1`（M/20261126174100:520）与之矛盾，托管列车跳过队首组批时被拒成 ci_work_lease_stale。
-- 托管路与节点路同一规则：节点路客户端自己只从第 1 名起选，行为不变。乱序、重复、不在队照旧拒。
-- 只改一个函数体，不动表与数据。可重入：替换器见已替换过即跳过，锚点次数不符即抛。

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.skip_rank_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处、锚点已不在）：重入时什么都不做。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times
    and position(anchor in body)=0 then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_batch_skip_rank_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

select pg_temp.skip_rank_patch('clued_private.ci_train_batch_members_v2(clued_private.ci_train_batches_v2,text,boolean)',
$a$if rank is null or rank<prior_rank or prior_rank=0 and rank<>1 then return null; end if;$a$,
$r$if rank is null or rank<=prior_rank then return null; end if;$r$);

drop function pg_temp.skip_rank_patch(text,text,text,integer);
