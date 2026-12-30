-- 托管兜底（PLAN-train-hosted-fallback-20261205 2.3、2.5）：私有且没有合格节点 runner 的一拍，列车把 S 推到
-- whimwren-train/staging-hosted；这一批推到哪条暂存引用只记在暂存意图里（staging_intent.stagingRef），下游各环按它走。
-- 1. staging_prepare 的入参白名单加 stagingRef；只收两条暂存引用的全名，别的值答 CI_COMMAND_INVALID；带了就记进暂存意图
--    （不带即缺省 staging，与旧客户端完全一样）。
-- 2. required_run_register 的 ref 守卫改成这批记下的引用（缺省 staging）。
-- 3. batch_cleanup 的原因白名单加 TRAIN_HOSTED_REFUSED：与 TRAIN_CHAIN_MISMATCH 同样处理（不带 blockedMember、不退回成员、
--    不记无结论）；不看 stagingRef，有已发出或待定（sent/unknown）的重跑恢复记录也收（批作废，恢复记录随批失效；
--    PLAN-train-node-offline-park-20261205 2.6）。
-- 只多收、不改旧客户端已有命令的结果。可重入：替换器见已替换过即跳过，锚点次数不符即抛。

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖上一份迁移是否同会话）。
create function pg_temp.staging_hosted_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处）：重入时什么都不做。只看替换文本（替换文本都包含锚点原文）。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_staging_hosted_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 1a. staging_prepare 的可选入参加 stagingRef（锚点是 M/20261126174100:628，此后没被替换过）。
select pg_temp.staging_hosted_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$    ||case when op='staging_prepare' then array['successorRefOid','stagingBeforeOid'] else array[]::text[] end$a$,
$r$    ||case when op='staging_prepare' then array['successorRefOid','stagingBeforeOid','stagingRef'] else array[]::text[] end$r$);

-- 1b. stagingRef 只收两条暂存引用的全名（锚点是 M/20261126174100:817-818）。
select pg_temp.staging_hosted_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$        or payload ? 'stagingBeforeOid' and coalesce(payload->>'stagingBeforeOid','') !~ '^[0-9a-f]{40}$'
        then raise exception 'CI_COMMAND_INVALID' using errcode='22023'; end if;$a$,
$r$        or payload ? 'stagingBeforeOid' and coalesce(payload->>'stagingBeforeOid','') !~ '^[0-9a-f]{40}$'
        or payload ? 'stagingRef' and (jsonb_typeof(payload->'stagingRef') is distinct from 'string'
          or payload->>'stagingRef' not in ('refs/heads/whimwren-train/staging','refs/heads/whimwren-train/staging-hosted'))
        then raise exception 'CI_COMMAND_INVALID' using errcode='22023'; end if;$r$);

-- 1c. 带了 stagingRef 就记进暂存意图（锚点是 M/20261126174100:823）。
select pg_temp.staging_hosted_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      if payload ? 'stagingBeforeOid' then subject:=subject||jsonb_build_object('stagingBeforeOid',payload->'stagingBeforeOid'); end if;$a$,
$r$      if payload ? 'stagingBeforeOid' then subject:=subject||jsonb_build_object('stagingBeforeOid',payload->'stagingBeforeOid'); end if;
      if payload ? 'stagingRef' then subject:=subject||jsonb_build_object('stagingRef',payload->'stagingRef'); end if;$r$);

-- 2. 运行登记的 ref 守卫按这批记下的暂存引用（锚点是 M/20261126174100:329，此后没被替换过）。
select pg_temp.staging_hosted_patch('clued_private.ci_train_required_run_command_v2(clued_private.ci_nodes_v1,clued_private.ci_train_batches_v2,jsonb,jsonb)',
$a$or run->>'ref' is distinct from 'refs/heads/whimwren-train/staging'$a$,
$r$or run->>'ref' is distinct from coalesce(batch.staging_intent->>'stagingRef','refs/heads/whimwren-train/staging')$r$);

-- 3. batch_cleanup 的原因白名单加 TRAIN_HOSTED_REFUSED（锚点为 M/20261203200000 替换后的原文）。新原因加在锚点之前、
--    锚点原文整段保留：M/20261203200000 的替换器靠“它的替换文本还在”判定已替换过，改动那段文本会让它重入时
--    锚点次数不符而抛（#1536 B⑥）。
select pg_temp.staging_hosted_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$'RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED','TRAIN_CHECK_UNDETERMINED_REPEATED','TRAIN_CHAIN_MISMATCH'))$a$,
$r$'TRAIN_HOSTED_REFUSED','RESIDENT_BASE_MOVED','TRAIN_LANDING_CHECK_FAILED','TRAIN_CHECK_UNDETERMINED','TRAIN_CHECK_UNDETERMINED_REPEATED','TRAIN_CHAIN_MISMATCH'))$r$);

drop function pg_temp.staging_hosted_patch(text,text,text,integer);
