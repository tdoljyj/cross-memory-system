-- 块 F2 失败证据不要求两个平台都已登记（PLAN-train-fail-fast-20261203 第 1.2、3 节）：
-- 暂存批上分片一红，同一矩阵 fail-fast，失败组的汇总作业随即出带注解的终结红；这时另一个平台的必需名还没建出来
-- （只有分片在跑），登记不上。原来的 ci_train_run_evidence_v2 要求 count(distinct platform)=2，单成员踢出
-- （batch_cleanup TRAIN_LANDING_CHECK_FAILED）和多成员对分（batch_bisect）都要等另一个平台出汇总才收。
-- 新函数 ci_train_failure_evidence_v1 只留另外两条：已登记运行的摘要相符、没有未结的恢复记录。
-- 失败的那一条运行仍须已登记：两处紧跟着的 ci_train_terminal_run_v2 要求终结证据逐字段等于一条已登记的必需运行。
-- 落地（landing_prepare、landing_send）不动，仍用 ci_train_run_evidence_v2，要求两个平台都已登记。
-- 只放宽、不多拒：旧客户端（带平台守卫）发来的命令照旧接受。
-- 可重入：函数 create or replace；替换器见已替换过即跳过，锚点次数不符即抛。

create or replace function clued_private.ci_train_failure_evidence_v1(batch clued_private.ci_train_batches_v2,payload jsonb) returns boolean
language sql stable set search_path='' as $$
  select payload->>'requiredRunsSha256'=clued_private.ci_train_runs_sha_v2(batch)
    and not exists(select 1 from clued_private.ci_train_required_recovery_v2 r
      where r.batch_id=batch.batch_id and r.state<>'settled')
$$;

revoke all on function clued_private.ci_train_failure_evidence_v1(clued_private.ci_train_batches_v2,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
create function pg_temp.failure_evidence_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（锚点不在、替换后的文本恰有 times 处）：重入时什么都不做。
  if position(anchor in body)=0 and (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_failure_evidence_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- ci_train_batch_command_v2 里以 or 开头调用 ci_train_run_evidence_v2(batch,payload) 的恰两处（M/20261126174100:745、:765）：
-- batch_cleanup 的 TRAIN_LANDING_CHECK_FAILED 分支与 batch_bisect。此后各迁移只做别处的锚点替换，这两行没有改过。
-- 落地的两处（:860 以 if 开头、:880 的入参是 landing.intent）不匹配这个锚点，保持原样。
select pg_temp.failure_evidence_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$or clued_private.ci_train_run_evidence_v2(batch,payload) is distinct from true$a$,
$r$or clued_private.ci_train_failure_evidence_v1(batch,payload) is distinct from true$r$, 2);

drop function pg_temp.failure_evidence_patch(text,text,text,integer);
