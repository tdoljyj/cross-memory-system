-- 被轮换替换的节点连接：宽限到点、清扫之后可以经节点续期换新，但一律要 Owner 当次批准；
-- 节点正在使用的连接不在连接页轮换（Task 77208505）。只改函数，不动数据与开关。
create function pg_temp.rotated_patch(sig text,anchor text,replacement text,times integer default 1)
returns void language plpgsql as $$
declare def text:=pg_get_functiondef(sig::regprocedure); seen integer;
begin
  seen:=(length(def)-length(replace(def,anchor,'')))/length(anchor);
  if seen<>times then raise exception 'ci_rotated_node_connection_patch_anchor_mismatch: % / %',sig,seen; end if;
  execute replace(def,anchor,replacement);
end $$;

-- 这条连接是不是节点在用：ci（未退役未吊销节点的现行连接）、heartbeat（未吊销心跳链接的任一端）、
-- upgrade（未吊销的 resident-upgrade 角色）、failover（备援成员）。托管列车执行器节点行的连接
-- 不由节点自续期，返回 null，照常在连接页轮换。
create function clued_private.binding_node_use_v1(p_binding uuid) returns text
language sql stable set search_path='' as $$
  select case
    when exists(select 1 from clued_private.ci_nodes_v1 n where n.binding_id=p_binding
      and clued_private.ci_train_is_executor_v1(n.node_id)) then null
    when exists(select 1 from clued_private.ci_nodes_v1 n where n.binding_id=p_binding
      and n.state not in ('retired','revoked')) then 'ci'
    when exists(select 1 from clued_private.ci_node_heartbeat_link_v1 k where k.revoked_at is null
      and p_binding in (k.heartbeat_binding_id,k.node_binding_id)) then 'heartbeat'
    when exists(select 1 from clued_private.binding_roles_v1 r where r.binding_id=p_binding
      and r.role='resident-upgrade' and r.revoked_at is null) then 'upgrade'
    when exists(select 1 from clued_private.ci_failover_members_v1 m where m.binding_id=p_binding) then 'failover'
  end
$$;
revoke all on function clued_private.binding_node_use_v1(uuid) from public,anon,authenticated,service_role,clued_worker_gateway;

-- 轮换资格：既有的有效性检查之后再拒节点连接，原有错误码不变。
select pg_temp.rotated_patch('clued_private.headless_binding_replaceable_v1(uuid,uuid)',
$a$  return b;$a$,
$r$  if clued_private.binding_node_use_v1(b.id) is not null then
    raise exception 'headless_binding_replace_target_node_connection' using errcode='22023'; end if;
  return b;$r$);

-- 列表多给一个字段，页面据此不显示轮换按钮。
select pg_temp.rotated_patch('public.clued_headless_binding_list_v1(jsonb)',
$a$'replaced_by',r.replaced_by,$a$,
$r$'replaced_by',r.replaced_by,
        'node_use',clued_private.binding_node_use_v1(b.id),$r$);

-- 续期：被轮换的连接只在宽限未到（连接未吊销，或退役时刻未到）时拒绝；到点清扫之后放行，
-- 显式吊销仍由 ci_assert_renewable_revocation_v1 拒绝。歧义分支与主路径两处同改。
select pg_temp.rotated_patch('public.clued_ci_connection_renew_v1(jsonb)',
$a$exists(select 1 from clued_private.binding_retirements_v1 where binding_id=old.id)$a$,
$r$exists(select 1 from clued_private.binding_retirements_v1 gone where gone.binding_id=old.id
      and (old.revoked_at is null or gone.retire_at>clock_timestamp()))$r$,2);

-- 批准：被轮换的连接不走常设决定的自动批准；待批请求的备注写明何时被谁替换、替换连接是否仍有效。
select pg_temp.rotated_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$if decision is not null and req.id is null and$a$,
$r$if decision is not null and req.id is null
      and not exists(select 1 from clued_private.binding_retirements_v1 gone where gone.binding_id=old_id) and$r$);
select pg_temp.rotated_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$'节点申请续期同权限连接，已验证节点签名及原连接凭据。'$a$,
$r$'节点申请续期同权限连接，已验证节点签名及原连接凭据。'||coalesce((select '该连接已于 '
        ||to_char(gone.retire_at at time zone 'Asia/Shanghai','YYYY-MM-DD HH24:MI')||'（北京时间）被轮换替换，替换连接 '
        ||gone.replaced_by::text||case when clued_private.binding_live_v1(heir) then ' 仍有效' else ' 已失效' end
        ||'；本次续期不自动批准。'
        from clued_private.binding_retirements_v1 gone join public.clued_agent_bindings heir on heir.id=gone.replaced_by
        where gone.binding_id=old_id),'')$r$);

-- 克隆来源：轮换只截短了旧授权的到期，来源与授予仍是原到期。不短于旧授权的都跟随新连接，
-- 独立更短的保持原期限。
select pg_temp.rotated_patch('clued_private.ci_renew_clone_sources_v1(uuid,uuid,jsonb,uuid,timestamptz)',
$a$case when s.expires_at=previous_expiry then$a$,$r$case when s.expires_at>=previous_expiry then$r$);
select pg_temp.rotated_patch('clued_private.ci_renew_clone_sources_v1(uuid,uuid,jsonb,uuid,timestamptz)',
$a$case when g.expires_at=previous_expiry then$a$,$r$case when g.expires_at>=previous_expiry then$r$);

drop function pg_temp.rotated_patch(text,text,text,integer);
