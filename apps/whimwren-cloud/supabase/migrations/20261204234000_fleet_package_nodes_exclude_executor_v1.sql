-- 托管执行者在节点表里占的那一行不是装包节点（任务 51ef72f2；D:/w/tmp/PLAN-fleet-accept-hosted-executor-20261204.md §2）。
-- 20261130150000_train_executor_v1.sql 只在收件人行里把它标成 FLEET_RECIPIENT_INACTIVE，接受门答复的节点名单和撤销预演
-- 仍直接读节点表：托管执行者从不上报封存 Source，accept 永远答不出 ROLLOUT_DONE，“全部节点仍在此包上”的提示也永远出不来；
-- 登记快照里两个项目各一行同名的托管执行者还会让交付预检报重名。
-- 根上只留一处：收件人行就不含托管执行者（依据只用执行者表 ci_train_is_executor_v1，不按名字），节点包相关名单都从收件人行取，
-- 去掉不在收件范围（FLEET_RECIPIENT_INACTIVE）的行，与 delivery-preflight.mjs 同口径。锚点缺失或不唯一即整份迁移回滚。

create function pg_temp.package_nodes_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if length(anchor)=0 or (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'fleet_package_nodes_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 1. 收件人行不含托管执行者；排除原因里那条重复的托管执行者分支随之删去。
select pg_temp.package_nodes_patch('clued_private.fleet_delivery_recipient_rows_v1(uuid)',
$a$      when n.revoked_at is not null or n.state not in ('pending','active','draining')
        or clued_private.ci_train_is_executor_v1(n.node_id) then 'FLEET_RECIPIENT_INACTIVE'$a$,
$r$      when n.revoked_at is not null or n.state not in ('pending','active','draining') then 'FLEET_RECIPIENT_INACTIVE'$r$);
select pg_temp.package_nodes_patch('clued_private.fleet_delivery_recipient_rows_v1(uuid)',
$a$  where n.user_id=p_owner$a$,
$r$  where n.user_id=p_owner and not clued_private.ci_train_is_executor_v1(n.node_id)$r$);

-- 2. 接受门答复的节点名单：收件人行中不是 FLEET_RECIPIENT_INACTIVE 的，再连节点表取名字与排序列。
select pg_temp.package_nodes_patch('clued_private.fleet_accept_answer_v1(uuid,uuid,text)',
$a$        from clued_private.ci_nodes_v1 n left join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id
        where n.user_id=p_user and n.state not in ('retired','revoked')),'[]'::jsonb));$a$,
$r$        from clued_private.fleet_delivery_recipient_rows_v1(p_user) rcp
        join clued_private.ci_nodes_v1 n on n.node_id=rcp.node_id
        left join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id
        where rcp.registration->>'recipientExclusion' is distinct from 'FLEET_RECIPIENT_INACTIVE'),'[]'::jsonb));$r$);

-- 3. 撤销预演“全部节点仍在此包上”：同一份名单。
select pg_temp.package_nodes_patch('clued_private.fleet_revoke_preview_v1(uuid,uuid)',
$a$  if exists(select 1 from clued_private.ci_nodes_v1 n where n.user_id=u and n.revoked_at is null and n.state not in ('retired','revoked'))
    and not exists(select 1 from clued_private.ci_nodes_v1 n where n.user_id=u and n.revoked_at is null and n.state not in ('retired','revoked')
      and (clued_private.fleet_node_package_at_v1(u,n.node_id,preview_revoke)->>'grantId')::uuid is distinct from preview_revoke) then$a$,
$r$  if exists(select 1 from clued_private.fleet_delivery_recipient_rows_v1(u) n
      where n.registration->>'recipientExclusion' is distinct from 'FLEET_RECIPIENT_INACTIVE')
    and not exists(select 1 from clued_private.fleet_delivery_recipient_rows_v1(u) n
      where n.registration->>'recipientExclusion' is distinct from 'FLEET_RECIPIENT_INACTIVE'
      and (clued_private.fleet_node_package_at_v1(u,n.node_id,preview_revoke)->>'grantId')::uuid is distinct from preview_revoke) then$r$);

drop function pg_temp.package_nodes_patch(text,text,text);
