-- 出包接受（fleet.accept）与节点换新连接（ci.connection_renew）并入 Owner 自动审批
-- （Task 76b9825e；Owner 12-06）。高风险规则不变：一次、24 小时、只给提出请求的连接、
-- 只给请求的那一个资源。开关关闭时两处照旧开待批请求，由 Owner 在确认页决定。
-- connection.permission 与 ci.hosted_identity 仍然永不自动。
do $$ begin
  if (select count(*) from clued_private.owner_grant_actions
      where action in ('fleet.accept','ci.connection_renew') and risk='high' and not auto_approvable)<>2 then
    raise exception 'owner_confirm_auto_approve_actions_unexpected' using errcode='55000'; end if;
end $$;

alter table clued_private.owner_grant_actions drop constraint owner_grant_actions_auto_approvable_check;
alter table clued_private.owner_grant_actions add constraint owner_grant_actions_auto_approvable_check
  check (not auto_approvable or action not in ('connection.permission','ci.hosted_identity'));
update clued_private.owner_grant_actions set auto_approvable=true
  where action in ('fleet.accept','ci.connection_renew');

alter table clued_private.owner_grants_v1 drop constraint owner_grants_v1_fleet_accept_check;
alter table clued_private.owner_grants_v1 add constraint owner_grants_v1_fleet_accept_check
  check (action<>'fleet.accept' or (cardinality(resources)=1 and clued_private.fleet_accept_resource_ok_v1(resources[1])
    and max_uses is not distinct from 1 and grantee_binding_id is not null and request_id is not null
    and expires_at<=granted_at+interval '24 hours'));
alter table clued_private.owner_grants_v1 drop constraint ci_renew_grant_resource;
alter table clued_private.owner_grants_v1 add constraint ci_renew_grant_resource check(action<>'ci.connection_renew' or
  (cardinality(resources)=1 and resources[1] ~ '^ci-node:[0-9a-f-]{36}/(ci|upgrade)/[1-9][0-9]*$'
  and max_uses is not distinct from 1 and grantee_binding_id is not null and request_id is not null
  and expires_at<=granted_at+interval '24 hours'));

create function pg_temp.confirm_auto_patch(sig text,anchor text,replacement text)
returns void language plpgsql as $$
declare def text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(def)-length(replace(def,anchor,'')))<>length(anchor) then
    raise exception 'owner_confirm_auto_approve_patch_anchor_mismatch: %',sig; end if;
  execute replace(def,anchor,replacement);
end $$;

-- 落账函数：页面确认的 grant 与自动审批的 grant 都收，两种来源恰有其一；回执写明来源。
select pg_temp.confirm_auto_patch('clued_private.fleet_accept_apply_v1(uuid,uuid)',
$a$g.request_id is null or g.token_id is null$a$,
$r$g.request_id is null or (g.token_id is null)=(g.auto_approve_id is null)$r$);
select pg_temp.confirm_auto_patch('clued_private.fleet_accept_apply_v1(uuid,uuid)',
$a$or g.auto_approve_id is not null or cardinality(g.resources)<>1$a$,
$r$or cardinality(g.resources)<>1$r$);
select pg_temp.confirm_auto_patch('clued_private.fleet_accept_apply_v1(uuid,uuid)',
$a$'used_by','owner_approval','request_id',g.request_id$a$,
$r$'used_by',case when g.auto_approve_id is null then 'owner_approval' else 'owner_auto_approve' end,'request_id',g.request_id$r$);

-- 门：不再要求动作不可自动批；开出或找到请求后交给自动审批开关，批了就在同一次调用里落账。
select pg_temp.confirm_auto_patch('clued_private.fleet_accept_door_v1(jsonb)',
$a$a.doors=array['fleet-accept'] and not a.auto_approvable$a$,
$r$a.doors=array['fleet-accept']$r$);
select pg_temp.confirm_auto_patch('clued_private.fleet_accept_door_v1(jsonb)',
$a$return clued_private.fleet_accept_answer_v1(v_identity.user_id,v_anchor.id,v_resource);$a$,
$r$v_req:=clued_private.owner_auto_approve_request_v1(v_req);
  if v_req.status='approved_once' and v_req.grant_id is not null
      and exists(select 1 from clued_private.owner_grants_v1 x
        where x.id=v_req.grant_id and x.auto_approve_id is not null and x.uses=0) then
    perform clued_private.fleet_accept_apply_v1(v_identity.user_id,v_req.grant_id);
  end if;
  return clued_private.fleet_accept_answer_v1(v_identity.user_id,v_anchor.id,v_resource);$r$);

-- 已有的待批请求：未过期、且该节点该类连接 24 小时内没有自动批过，就交给自动审批开关。
select pg_temp.confirm_auto_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$if req.status='rejected' then raise exception 'RENEW_GRANT_REJECTED'; end if;$a$,
$r$if req.status='rejected' then raise exception 'RENEW_GRANT_REJECTED'; end if;
    if req.status='pending' and req.expires_at>t and not exists(select 1 from clued_private.owner_grants_v1 x
        where x.user_id=n.user_id and x.action='ci.connection_renew' and x.auto_approve_id is not null
          and x.resources[1] like 'ci-node:'||n.node_id||'/'||k||'/%'
          and x.granted_at>req.created_at-interval '24 hours') then
      req:=clued_private.owner_auto_approve_request_v1(req);
    end if;$r$);

-- 消费：自动审批给出的 grant 同样可用。
select pg_temp.confirm_auto_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$and resources=array[resource] and auto_approve_id is null$a$,
$r$and resources=array[resource]$r$);

-- 新开的请求：同一条限频，批了就在同一次调用里用掉，节点这一次就换到新连接。
select pg_temp.confirm_auto_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$t+interval '24 hours',receipt) returning * into req;$a$,
$r$t+interval '24 hours',receipt) returning * into req;
  if not exists(select 1 from clued_private.owner_grants_v1 x
      where x.user_id=n.user_id and x.action='ci.connection_renew' and x.auto_approve_id is not null
        and x.resources[1] like 'ci-node:'||n.node_id||'/'||k||'/%'
        and x.granted_at>req.created_at-interval '24 hours') then
    req:=clued_private.owner_auto_approve_request_v1(req);
  end if;
  if req.status='approved_once' and req.grant_id is not null then
    update clued_private.owner_grants_v1 set uses=uses+1 where id=req.grant_id and request_id=req.id and user_id=n.user_id
      and grantee_binding_id=old_id and action=req.action and resources=array[resource]
      and revoked_at is null and uses=0 and max_uses=1;
    if found then return jsonb_build_object('status','approved','grant_id',req.grant_id); end if;
  end if;$r$);

-- 备注不再说“不自动批准”。
select pg_temp.confirm_auto_patch('clued_private.ci_renew_approval_v1(clued_private.ci_nodes_v1,uuid,text,bigint,timestamptz)',
$a$||'；本次续期不自动批准。'$a$,
$r$||'。'$r$);

drop function pg_temp.confirm_auto_patch(text,text,text);

notify pgrst,'reload schema';
