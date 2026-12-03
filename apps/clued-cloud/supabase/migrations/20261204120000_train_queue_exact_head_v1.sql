-- 托管列车：认领授权了新 head 但未推送时，在队成员被静默剔出队列（任务 5f5f6ff5，PLAN-train-authz-silent-drop-20261204）。
-- 根因：ci_train_head_claim_v2 把“认领最新一次授权”当成“PR 当前 head”——最新授权的 head 不等于行 head 即答 null（M/20261126174100:154-158），
-- 而授权不等于推送、新授权又不撤销旧授权。托管队列（M/20261202120000 ci_train_queue_entries_v1）要求 head_claim 非空，
-- 于是授权一个新 head 的瞬间，在队成员静默离队；上车门、组批、续租、落地准备同样经这个函数，全被拒，列车空等。
-- A1：删掉那一句，判据回到框架 2.2 部件 1“这个确切 head 有没有授权”（函数里前面已有 work_claim_pr_authorization_v1 核确切 head）。
-- A2：ci_train_executor_enqueue_v1 在为新 head 入队的同一事务里，把同一 PR 其他 head 的托管入队行置 released
--     （写法同托管退回 M/20261202120000:132-135）。“PR 换了 head”由真实证据判定：托管准入每次现读 GitHub 上的 PR head。
-- 不动：ci_train_batch_adopt_v2 与落地回执收尾（落地后有更新授权记 claim_changed，保护持有者新授权，merge-train-failover-db 已钉住）。
-- 存量核对（DESK 只读查生产库）：此刻 #1504 有两条 completed 托管入队行（head 9fb6e8dc 与 c674c4ca，后者为 PR 当前 head）。
--   A1 生效后两行同时在队，由客户端 PR head 核对退回旧行，耗一拍，无需人手；本迁移不改存量数据。
-- 注意：函数里变量 pr 与 ci_train_work_v2.pr 列同名（plpgsql 报列引用不明、入队整体答 not_queued），update 里改用 split_part(p_input->>'pr_ref','#',2)::bigint，值与变量 pr 同源。
-- 只改两个函数体。可重入：已替换过即跳过，锚点次数不符即抛，末尾 drop。

-- 本迁移自己用的锚点替换器（pg_temp 的旧名随会话走，不依赖前一份迁移是否同会话）。
-- 已替换的判定：替换文本非空则看替换文本是否恰有 times 处（A2 的替换文本以锚点开头，不能看锚点是否消失）；替换文本为空则看锚点已不在。
create function pg_temp.exact_head_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if replacement<>'' and (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if replacement='' and position(anchor in body)=0 then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'train_queue_exact_head_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- A1：不再拿“最新授权”和行 head 比。
select pg_temp.exact_head_patch('clued_private.ci_train_head_claim_v2(clued_private.ci_train_work_v2,text)',
$a$  select a.head_sha into newest from clued_private.work_claim_head_authorizations_v1 a
    where a.user_id=w.user_id and a.claim_id=c.claim_id and a.execution_epoch=c.execution_epoch
      and a.repository=repo and a.target_branch=w.target_branch and lower(a.pr_ref)=repo||'#'||w.pr
      and a.workflow is null and a.revoked_at is null order by a.issued_at desc,a.authorization_id desc limit 1;
  if newest is not null and newest<>w.head_sha then return null; end if;
$a$,
'');

-- A2：新 head 入队时，同一 PR 其他 head 的托管入队行离队。
select pg_temp.exact_head_patch('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)',
$a$queue_settlement=excluded.queue_settlement,receipt_id=excluded.receipt_id,queued_at=excluded.queued_at;$a$,
$r$queue_settlement=excluded.queue_settlement,receipt_id=excluded.receipt_id,queued_at=excluded.queued_at;
    update clued_private.ci_train_work_v2 q set state='released',expires_at=least(t,q.deadline_at),queue_settlement=null
      where q.user_id=u and q.project_id=p and q.repository_id=repo_id and q.target_branch='main'
        and q.action='merge_queue_join' and q.pr=split_part(p_input->>'pr_ref','#',2)::bigint and q.head_sha<>head and q.state='completed'
        and q.queue_settlement->>'admitted_by'='hosted';$r$);

drop function pg_temp.exact_head_patch(text,text,text,integer);
