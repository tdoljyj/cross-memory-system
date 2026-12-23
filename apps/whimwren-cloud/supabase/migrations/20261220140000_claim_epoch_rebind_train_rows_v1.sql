-- bc46013d（PLAN-bc46013d-rebind-epoch-20261220 §2 修法 A，r2 按审查 REVIEW-bc46013d-r1 收窄）：认领升 execution_epoch 时，
-- 同一事务把该认领已托管入队的 merge_queue_join 待办行前移到新代数，PR 不再悄悄掉出合入队列。
--
-- 为什么要迁：认领换持有者（holder_binding 变更、fence 变更、交接 pending 开始、要求 lease_key）时，BEFORE 触发器
-- work_claim_execution_epoch_trigger_v1（20261011131755:313-332）把 execution_epoch+1 并撤销全部 head 授权；
-- 托管入队写入 ci_train_work_v2 的 merge_queue_join 行把旧 (claim_fence, execution_epoch) 钉在行内
-- （20261130150000:225-236）。epoch 一变，ci_train_head_claim_v2（20261126174100:146）与 ci_train_batch_members_v2
-- （:504-512）按 fence/epoch 关联的校验失配；新持有者重新 authorize_head + 准入后，托管入队的快速返回分支
-- 只认同一 (claim_id, fence, epoch) 的行——行留在旧代数，PR 悄悄掉出合入队列，无任何专门报错。
--
-- 迁什么：仅该认领（p_claim_id、p_user_id）名下、钉在别的 (claim_fence, execution_epoch) 上的
--   ci_train_work_v2 行，且 state='completed'、action='merge_queue_join'、queue_settlement->>'admitted_by'='hosted'
--   （与 20261130150000:244-248 给组批核成员的 hosted 豁免同一判据）。前移 claim_fence/execution_epoch 并
--   generation+1，与托管入队 on-conflict 前移的做法一致（20261130150000:231-236）；work_key、queued_at（队列位置按
--   (queued_at, pr) 派生，20261202120000:45）与 manifest/policy/node/binding/queue_settlement 列一律不动。
--
-- 不迁什么：
--   * 未终态行（leased/released 等）：不动。它们重新租约时由租约 upsert 自行前移（20261126174100:1378-1383，
--     generation+1、重置 lease_version/admission）；在这里只改 fence/epoch 会让 independent_identity 钉着旧值的
--     效果行落入 ci_effect_unknown，并续活旧代数租约（放松围栏）。
--   * 已完成但非 hosted 准入的 merge_queue_join 行：其 settled verify_head 效果行钉在旧代数、没有 hosted 豁免，
--     改写会伪造已结清证据——不改值，只在回执 skipped 里留痕。
--   * ci_train_batches_v2 的在途批次成员：不动。ci_train_batch_key_v2（20261126174100:477-484）把成员 fence/epoch
--     算进 batch_id，节点端用视图里的 members 重算批号并比对（train-shared-ports.mjs:37、train-maintenance.mjs:192-194、
--     publisher.mjs:782-784）；就地改成员会让批号永远对不上，连 batch_cleanup 都发不出，整条列车卡死。存量批照现有
--     路径处理：成员 fence/epoch 与认领不符 → 组批核成员失败、节点以 PR_NOT_OPEN_OR_CHANGED 清理作废
--     （train-shared-ports.mjs:209-212），已落地的批由 ci_train_batch_adopt_v2 记 claim_changed、不动新授权。
--     下一次 batch_reserve 用前移后的待办行以新代数重新组批、重算批号。
--   * epoch 升级规则、head 授权撤销（触发器 20261011131755:320/:325-328）一字不动：防旧持有者的围栏不削弱，
--     也不自动为新持有者补发授权（authorize_head 仍须新持有者发出，之后重新准入才能占 head）。
--
-- 回执：只有确有前移（moved_work）或跳过（skipped）时才写一条 work_claim_epoch_rebind_train_rows（evidence，
-- 已登记在 retention-classes.json）；交接 pending 开始、lease_key_required、takeover 等没有待办行可动的换代不写。
-- binding_id/context_key 取触发器的 new 行（作参数传入，BEFORE 触发器里不回查认领行，否则读到旧持有者）；
-- 元数据里新旧 fence/epoch 一律是 jsonb 数字。
--
-- 加锁顺序：触发器先持有认领行，再对待办行 FOR UPDATE；节点命令先锁待办行或批次（20261130150000:212、
-- 20261126174100:648）再对认领 FOR SHARE（:146-147）。并发时可能出现 40P01，由 PostgreSQL 中止其中一方；
-- 交接/接管在 40P01 时整笔回滚、无部分写入，可原样重试。本迁移只锁 ci_train_work_v2 一张表，以降低概率。
--
-- 防递归：助手不写 work_claims_v1；ci_train_work_v2 上没有回写 work_claims_v1 的触发器（全迁移链 grep 无 create trigger on 该表）。
--
-- 对象位置：B5b expand 改名（20261217000000:171-179）把 clued_private 换成 whimwren_private，对象名留在原处；
-- 触发器按 OID 绑定改名后的函数，旧 schema 下只剩转发壳。这里按“新 schema 存在就用新 schema，否则用旧 schema”
-- 解析（照 20261219010000_whimwren_b7_dual_names_v1.sql:34-40 的 pick 约定），并直接补丁触发器实际绑定的那个函数。
--
-- 补丁模式：pg_temp 锚点替换器（pg_get_functiondef + 锚点替换，已替换过即跳过，次数不符即抛），照
-- 20261216130000_work_claim_handover_instant_v1.sql:63-70 与 20261219010000:43-53；锚点不带 schema 限定，改名前后同一段文本。

create function pg_temp.rebind_epoch_patch(sig text,anchor text,replacement text,times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处）：重入时什么都不做。只看替换文本。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'claim_epoch_rebind_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

do $rebind$
declare
  v_schema text;
  v_receipts text;
  v_fn text;
  v_sig text;
  v_body text;
begin
  if to_regnamespace('whimwren_private') is not null then v_schema:='whimwren_private';
  elsif to_regnamespace('clued_private') is not null then v_schema:='clued_private';
  else raise exception 'claim_epoch_rebind_schema_missing'; end if;
  if to_regclass('public.whimwren_audit_receipts') is not null then v_receipts:='public.whimwren_audit_receipts';
  elsif to_regclass('public.clued_audit_receipts') is not null then v_receipts:='public.clued_audit_receipts';
  else raise exception 'claim_epoch_rebind_receipt_table_missing'; end if;
  v_fn:=v_schema||'.work_claim_epoch_rebind_train_rows_v1';

  -- 1. 迁移助手（同 schema，security definer，search_path=''）。入参：认领 id、用户、新 fence、新 execution_epoch，
  --    以及触发器 new 行的持有者绑定与 context_key（只用于回执）。
  v_body:=$body$
declare
  w record;
  v_moved jsonb:='[]'::jsonb; v_skipped jsonb:='[]'::jsonb;
begin
  for w in select work_key,claim_fence,execution_epoch,generation,queue_settlement
      from __SCHEMA__.ci_train_work_v2
      where user_id=p_user_id and claim_id=p_claim_id
        and state='completed' and action='merge_queue_join'
        and (claim_fence,execution_epoch) is distinct from (p_fence,p_epoch)
      order by work_key for update loop
    if w.queue_settlement->>'admitted_by'='hosted' then
      -- 托管入队行：与 20261130150000:231-236 的 on-conflict 前移同一做法（generation+1）；
      -- work_key、queued_at（队列位置）与 manifest/policy/node/binding/queue_settlement 列不动。
      update __SCHEMA__.ci_train_work_v2 set claim_fence=p_fence,execution_epoch=p_epoch,generation=generation+1
        where user_id=p_user_id and work_key=w.work_key;
      v_moved:=v_moved||jsonb_build_array(jsonb_build_object('work_key',w.work_key,
        'old_fence',w.claim_fence,'old_epoch',w.execution_epoch,'new_fence',p_fence,'new_epoch',p_epoch,
        'old_generation',w.generation,'new_generation',w.generation+1));
    else
      -- 已完成且非 hosted 准入：settled verify_head 效果行钉在旧代数、无 hosted 豁免（20261130150000:244-248），不改写，只留痕。
      v_skipped:=v_skipped||jsonb_build_array(jsonb_build_object('work_key',w.work_key,
        'old_fence',w.claim_fence,'old_epoch',w.execution_epoch,
        'admitted_by',w.queue_settlement->>'admitted_by',
        'reason','not_hosted_completed_row_settled_effects_pin_old_epoch'));
    end if;
  end loop;
  if jsonb_array_length(v_moved)=0 and jsonb_array_length(v_skipped)=0 then return; end if;
  -- 有前移或跳过才写一条审计回执：原值与新值都记录（照 20261216130000:48-53 的写法，用现有回执表）。
  insert into __RECEIPTS__(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,status)
  values(p_user_id,p_binding_id,p_context_key,'work_claim_epoch_rebind_train_rows','work_claim',p_claim_id::text,p_epoch,
    jsonb_build_object('receipt_kind','WORK_CLAIM_EPOCH_REBIND_TRAIN_ROWS','rebind_by','bc46013d',
      'claim_id',p_claim_id,'new_fence',p_fence,'new_epoch',p_epoch,
      'moved_work',v_moved,'skipped',v_skipped),'committed');
end
$body$;
  v_body:=replace(v_body,'__SCHEMA__',v_schema);
  v_body:=replace(v_body,'__RECEIPTS__',v_receipts);
  execute format('create or replace function %s(p_claim_id uuid,p_user_id uuid,p_fence bigint,p_epoch bigint,
    p_binding_id uuid,p_context_key text)
    returns void language plpgsql volatile security definer set search_path='''' as %L',v_fn,v_body);
  execute format('revoke all on function %s(uuid,uuid,bigint,bigint,uuid,text) from public,anon,authenticated,service_role',v_fn);
  if to_regrole('clued_worker_gateway') is not null then
    execute format('revoke all on function %s(uuid,uuid,bigint,bigint,uuid,text) from clued_worker_gateway',v_fn); end if;
  if to_regrole('whimwren_worker_gateway') is not null then
    execute format('revoke all on function %s(uuid,uuid,bigint,bigint,uuid,text) from whimwren_worker_gateway',v_fn); end if;

  -- 2. 锚点补丁触发器实际绑定的函数：撤销 head 授权的 update 之后追加对助手的调用，仅在 epoch 变化时。
  --    触发器名不改名（20261217000000:26-27），按 OID 找到它实际执行的函数再取签名。
  select p.oid::regprocedure::text into v_sig
    from pg_trigger t join pg_proc p on p.oid=t.tgfoid
    where t.tgname='work_claim_execution_epoch_v1' and not t.tgisinternal
      and t.tgrelid=coalesce(to_regclass('whimwren_private.work_claims_v1'),to_regclass('clued_private.work_claims_v1'));
  if v_sig is null then raise exception 'claim_epoch_rebind_trigger_missing'; end if;
  v_body:=replace($r$      where claim_id=old.claim_id and revoked_at is null;
    perform __SCHEMA__.work_claim_epoch_rebind_train_rows_v1(old.claim_id,old.user_id,new.fence,new.execution_epoch,
      new.holder_binding_id,new.context_key);
  end if;$r$,'__SCHEMA__',v_schema);
  perform pg_temp.rebind_epoch_patch(v_sig,
    $a$      where claim_id=old.claim_id and revoked_at is null;
  end if;$a$,v_body);
end $rebind$;

drop function pg_temp.rebind_epoch_patch(text,text,text,integer);
