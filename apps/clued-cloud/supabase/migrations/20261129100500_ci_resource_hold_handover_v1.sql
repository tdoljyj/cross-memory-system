-- v1 资源红线交班（框架修订 8，Decision a892b73a）。
-- 旧包心跳继续有效。只有同代当班节点的连续证据才打开原看门狗的交班路径。

set local lock_timeout = '5s';

alter table clued_private.ci_node_liveness_v1
  add column resource_snapshot_at timestamptz,
  add column resource_episode text,
  add column resource_since timestamptz,
  add column resource_valid_until timestamptz,
  add column resource_safe boolean,
  add column resource_binding_generation bigint,
  add column resource_sender_binding uuid,
  add column resource_source_sha256 text,
  add column resource_role_receipt uuid,
  add column resource_heartbeat_sequence bigint;

create function clued_private.ci_resource_snapshot_at_v1(evidence jsonb, t timestamptz)
returns timestamptz language plpgsql stable set search_path='' as $$
declare seen_at timestamptz;
begin
  if jsonb_typeof(evidence) is distinct from 'object' then return null; end if;
  if octet_length(evidence::text)<=256
      and evidence-array['observed_at','source','episode','safe']='{}'::jsonb
      and jsonb_typeof(evidence->'observed_at')='string' then
    seen_at:=clued_private.fleet_time_v1(evidence->>'observed_at');
    if seen_at between t-interval '5 minutes' and t+interval '5 minutes' then return seen_at; end if;
  end if;
  return null;
end $$;

-- 在认证心跳写完 liveness 后、同一角色锁内执行。观察时刻只作新鲜度和乱序校验，
-- 五分钟连续期从服务端第一次确认开始。
create function clued_private.ci_record_resource_hold_v1(
  u uuid, node uuid, sender uuid, evidence jsonb, observed_source text, t timestamptz)
returns void language plpgsql volatile set search_path='' as $$
declare
  l clued_private.ci_node_liveness_v1;
  n clued_private.ci_nodes_v1;
  role_receipt uuid;
  snapshot_at timestamptz;
  valid_until timestamptz;
  episode text;
  safe boolean;
  continuous boolean;
begin
  select * into strict l from clued_private.ci_node_liveness_v1 x where x.user_id=u and x.node_id=node;
  -- 旧包清除证据。普通待命心跳无需反复写同一行。
  if evidence is null and l.resource_snapshot_at is null then return; end if;

  snapshot_at:=clued_private.ci_resource_snapshot_at_v1(evidence,t);
  if snapshot_at is not null and snapshot_at>=coalesce(l.resource_snapshot_at,'-infinity')
      and l.reported_state='INTAKE_PAUSED' and l.reported_mode='ACTIVE' and l.reported_probe='held'
      and l.reported_service_running and l.reported_snapshot_age_seconds between 0 and 300
      and observed_source is not null and evidence->>'source'='node_resource_only'
      and jsonb_typeof(evidence->'episode')='string' and evidence->>'episode' ~ '^[0-9a-f]{32}$'
      and jsonb_typeof(evidence->'safe')='boolean' then
    select * into strict n from clued_private.ci_nodes_v1 x where x.user_id=u and x.node_id=node;
    select r.granted_receipt_id into role_receipt from clued_private.binding_roles_v1 r
      where r.user_id=u and r.binding_id=n.binding_id and r.role='ci-admission'
        and r.revoked_at is null and r.effective_at<=t and r.purpose in ('resident-node','unspecified');
    valid_until:=least(l.reported_intake_until,snapshot_at+interval '5 minutes',
      t+make_interval(secs=>300-l.reported_snapshot_age_seconds));
    if snapshot_at=l.resource_snapshot_at then valid_until:=least(valid_until,l.resource_valid_until); end if;
    episode:=evidence->>'episode';
    safe:=(evidence->>'safe')::boolean;
    if role_receipt is null or valid_until<=t or
        (snapshot_at=l.resource_snapshot_at and
          (episode,safe) is distinct from (l.resource_episode,l.resource_safe)) then
      episode:=null;
    end if;
  end if;

  continuous:=l.resource_valid_until>t and
    (episode,n.binding_generation,sender,observed_source,role_receipt,l.heartbeat_sequence-1)
    is not distinct from (l.resource_episode,l.resource_binding_generation,l.resource_sender_binding,l.resource_source_sha256,
      l.resource_role_receipt,l.resource_heartbeat_sequence);
  update clued_private.ci_node_liveness_v1 x set
    resource_snapshot_at=greatest(l.resource_snapshot_at,coalesce(snapshot_at,t)),
    resource_episode=episode,
    resource_since=case when episode is not null then case when continuous then l.resource_since else t end end,
    resource_valid_until=case when episode is not null then valid_until end,
    resource_safe=case when episode is not null then safe end,
    resource_binding_generation=case when episode is not null then n.binding_generation end,
    resource_sender_binding=case when episode is not null then sender end,
    resource_source_sha256=case when episode is not null then observed_source end,
    resource_role_receipt=case when episode is not null then role_receipt end,
    resource_heartbeat_sequence=case when episode is not null then l.heartbeat_sequence end
  where x.node_id=node;
end $$;

create function clued_private.ci_resource_hold_ready_v1(
  u uuid, holder uuid, l clued_private.ci_node_liveness_v1, anchor timestamptz, t timestamptz)
returns boolean language sql volatile set search_path='' as $$
  select coalesce(l.resource_since is not null and l.resource_heartbeat_sequence=l.heartbeat_sequence
    and l.reported_state='INTAKE_PAUSED' and l.resource_valid_until>t
    and l.resource_sender_binding=l.last_sender_binding_id and l.resource_source_sha256=l.reported_source_sha256
    and exists(select 1 from clued_private.ci_nodes_v1 n
      join clued_private.binding_roles_v1 r on r.user_id=n.user_id and r.binding_id=n.binding_id
      join public.clued_agent_bindings b on b.id=l.last_sender_binding_id and b.user_id=u
      cross join lateral (select clued_private.fleet_node_package_v1(u,n.node_id) info) package
      where n.user_id=u and n.node_id=l.node_id and n.binding_id=holder and n.revoked_at is null
        and n.state not in ('retired','revoked') and n.binding_generation=l.resource_binding_generation
        and r.role='ci-admission' and r.revoked_at is null and r.granted_receipt_id=l.resource_role_receipt
        and greatest(l.resource_since,r.effective_at,anchor)<=t-interval '5 minutes'
        and clued_private.binding_live_v1(b)
        and (b.id=n.binding_id or exists(select 1 from clued_private.ci_node_heartbeat_link_v1 k
          join clued_private.authorizations_v12 a on a.binding_id=k.heartbeat_binding_id and a.owner_id=k.user_id
          where k.user_id=u and k.node_binding_id=n.binding_id and k.heartbeat_binding_id=b.id and k.revoked_at is null
            and a.issuance='headless' and a.revoked_at is null and a.expires_at>t))
        and package.info->>'maintenance'='available'
        and package.info->>'classification' in ('legacy','current','previous')
        and package.info->'revoked' is distinct from 'true'::jsonb)
    and not exists(select 1 from clued_private.fleet_maintenance_v1 m where m.user_id=u
      and m.reinstall_pause_receipt_id is not null and m.reinstall_resume_receipt_id is null),false)
$$;

create function clued_private.ci_resource_hold_withheld_v1(u uuid, l clued_private.ci_node_liveness_v1)
returns text language sql volatile set search_path='' as $$
  select case when l.resource_safe is distinct from true then 'safe_point_unconfirmed'
    when clued_private.fleet_node_busy_v1(l.node_id) or exists(
      select 1 from clued_private.fleet_landing_v1 f where f.user_id=u and f.node_id=l.node_id and f.settled_at is null)
    then 'external_write_unsettled' end
$$;

-- 只返回本连接的资源停收告警。沿用审计回执和现有通知投递，不新增投递账本。
create function clued_private.ci_resource_hold_alerts_v1(u uuid, holder uuid)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(a.notice order by a.created_at,a.id),'[]'::jsonb)
  from (
    select r.id,r.created_at,jsonb_build_object('receipt_id',r.id,'reason',r.metadata->>'reason',
      'next_check_at',r.metadata->'next_check_at') notice
    from public.clued_audit_receipts r
    where r.user_id=u and r.context_key='global' and r.operation='ci_admission_failover_alert'
      and r.metadata->>'holder'=holder::text and r.metadata->>'trigger'='node_resource_only'
      and r.created_at>statement_timestamp()-interval '24 hours'
    order by r.created_at desc,r.id desc limit 50
  ) a
$$;

revoke all on function clued_private.ci_resource_snapshot_at_v1(jsonb,timestamptz),
  clued_private.ci_record_resource_hold_v1(uuid,uuid,uuid,jsonb,text,timestamptz),
  clued_private.ci_resource_hold_ready_v1(uuid,uuid,clued_private.ci_node_liveness_v1,timestamptz,timestamptz),
  clued_private.ci_resource_hold_withheld_v1(uuid,clued_private.ci_node_liveness_v1),
  clued_private.ci_resource_hold_alerts_v1(uuid,uuid)
from public,anon,authenticated,service_role,clued_worker_gateway;

create function pg_temp.ci_resource_patch(sig regprocedure, anchor text, replacement text)
returns void language plpgsql set search_path='' as $$
declare body text:=pg_get_functiondef(sig);
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'ci_resource_handover_anchor_mismatch: % (%)',sig,left(anchor,96);
  end if;
  execute replace(body,anchor,replacement);
end $$;

-- 锁序与移交一致。这里只从令牌定位可能的账号，原解析器仍负责认证并锁定 Binding。
select pg_temp.ci_resource_patch('clued_private.work_claim_ci_command_v1(text,jsonb)',
$a$  hb:=clued_private.ci_failover_heartbeat_caller_v1(p_token_hash);$a$,
$r$  if op='ci_node_heartbeat' and p_token_hash ~ '^[0-9a-f]{64}$' then
    perform clued_private.fleet_role_lock_v1(x.user_id) from (
      select distinct candidate.user_id from public.clued_agent_bindings candidate
      where candidate.token_hash in (
        clued_private.credential_verifier_v1(p_token_hash),
        clued_private.ci_heartbeat_token_hash_v1(p_token_hash)
      )
      order by candidate.user_id
    ) x;
  end if;
  hb:=clued_private.ci_failover_heartbeat_caller_v1(p_token_hash);$r$);

select pg_temp.ci_resource_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$v_runtime jsonb:=p_input->'fleet_runtime';$a$,
$r$v_runtime jsonb:=p_input->'fleet_runtime'; v_resource jsonb:=p_input->'resource_hold'; v_resource_at timestamptz;$r$);

select pg_temp.ci_resource_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  if exists(select 1 from clued_private.fleet_seals_v1(b.user_id)) then perform clued_private.fleet_role_lock_v1(b.user_id); end if;$a$,
$r$  perform clued_private.fleet_role_lock_v1(b.user_id);
  v_now:=clock_timestamp();
  p_input:=p_input-'resource_hold';$r$);

select pg_temp.ci_resource_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  with heard as ($a$,
$r$  v_resource_at:=clued_private.ci_resource_snapshot_at_v1(v_resource,v_now);
  if v_resource_at is not null and exists(select 1 from clued_private.ci_nodes_v1 n
    join clued_private.ci_node_liveness_v1 l using(user_id,node_id)
    where n.user_id=b.user_id and n.binding_id=v_node_binding and n.revoked_at is null
      and (v_resource_at<l.resource_snapshot_at
        or (v_resource_at=l.resource_snapshot_at and v_state is distinct from l.reported_state))) then
    -- 晚到的快照既不能恢复资格，也不能替换较新的 PAUSED 等可读状态。
    v_state:='UNKNOWN'; v_until:=null; v_halt:=null; v_delivery:=null; v_runtime:=null;
  end if;
  with heard as ($r$);

select pg_temp.ci_resource_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$a$,
$r$  if cardinality(v_nodes)=1 then
    perform clued_private.ci_record_resource_hold_v1(b.user_id,v_nodes[1],b.id,v_resource,v_source,v_now);
  end if;
  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),
    'resource_handover',true,'resource_handover_alerts',clued_private.ci_resource_hold_alerts_v1(b.user_id,v_node_binding),$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$  v_done jsonb; v_error text; v_alert uuid; v_note jsonb; v_why text;$a$,
$r$  v_done jsonb; v_error text; v_alert uuid; v_note jsonb; v_why text; v_resource_refusal text;$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$    when v_halted then 'halted' else ($a$,
$r$    when v_halted then 'halted'
    when v_holder_live and clued_private.ci_resource_hold_ready_v1(p_owner,v_holder,xn,v_anchor,v_now) then 'node_resource_only'
    else ($r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$when 'fleet_holder_package_revoked' then '在跑的包已被撤销'$a$,
$r$when 'node_resource_only' then '仅因本机资源红线停收已满 5 分钟'
      when 'fleet_holder_package_revoked' then '在跑的包已被撤销'$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$      or (xn.readable_state='INTAKE_PAUSED' and xn.readable_intake_until>v_now) then$a$,
$r$      or (v_trigger<>'node_resource_only' and xn.readable_state='INTAKE_PAUSED' and xn.readable_intake_until>v_now) then$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$  if v_target is null then
    -- Someone was fit but for the heartbeats during the silence: alert only.$a$,
$r$  if v_trigger='node_resource_only' then
    v_meta:=v_meta||jsonb_build_object('next_check_at',date_trunc('minute',v_now)+interval '1 minute');
  end if;
  if v_target is null then
    -- Someone was fit but for the heartbeats during the silence: alert only.$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$'CI_ADMISSION_FAILOVER_NO_TARGET',null,v_meta)$a$,
$r$'CI_ADMISSION_FAILOVER_NO_TARGET',case when v_trigger='node_resource_only' then 'no_target' end,v_meta)$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$  if not coalesce(s.enabled,false) then
    v_alert:=$a$,
$r$  if v_trigger='node_resource_only' then
    v_resource_refusal:=clued_private.ci_resource_hold_withheld_v1(p_owner,xn);
    if v_resource_refusal is not null then
      v_alert:=clued_private.ci_failover_alert_v1(p_owner,'CI_ADMISSION_FAILOVER_WITHHELD',v_resource_refusal,v_meta);
      return jsonb_build_object('outcome','withheld','holder',v_holder,'trigger',v_trigger,
        'reason',v_resource_refusal,'alert_receipt_id',v_alert,'next_check_at',v_meta->'next_check_at');
    end if;
  end if;
  if not coalesce(s.enabled,false) then
    v_alert:=$r$);

select pg_temp.ci_resource_patch('clued_private.ci_admission_failover_owner_v1(uuid)',
$a$  perform clued_private.fleet_fail_holder_v1(p_owner,xn.node_id,v_trigger,(v_done->>'receipt_id')::uuid);$a$,
$r$  if v_trigger<>'node_resource_only' then
    perform clued_private.fleet_fail_holder_v1(p_owner,xn.node_id,v_trigger,(v_done->>'receipt_id')::uuid);
  end if;$r$);

-- 原事务锁住角色行后，以新时刻再验安全点和候选资格。晚到的心跳或落地意图排在角色事务之后。
select pg_temp.ci_resource_patch('clued_private.binding_role_handover_core_v1(uuid,uuid,uuid,text,jsonb)',
$a$  v_receipt uuid; v_now timestamptz; v_start timestamptz;$a$,
$r$  v_receipt uuid; v_now timestamptz; v_start timestamptz; v_resource clued_private.ci_node_liveness_v1;$r$);

select pg_temp.ci_resource_patch('clued_private.binding_role_handover_core_v1(uuid,uuid,uuid,text,jsonb)',
$a$  v_now:=clock_timestamp();
  v_start:=clued_private.binding_role_start_v1('ci-admission','resident-node',v_now);$a$,
$r$  v_now:=clock_timestamp();
  if p_receipt->>'trigger'='node_resource_only' and p_receipt->>'principal'='server_watchdog' then
    v_resource:=clued_private.ci_failover_node_v1(p_owner,p_from);
    if not clued_private.ci_resource_hold_ready_v1(p_owner,p_from,v_resource,null,v_now)
        or clued_private.ci_resource_hold_withheld_v1(p_owner,v_resource) is not null
        or not exists(select 1 from jsonb_array_elements(clued_private.ci_failover_candidates_v1(
          p_owner,p_from,v_resource.reported_source_sha256,null,v_now)) c
          where (c->>'binding_id')::uuid=p_to and (c->>'eligible')::boolean) then
      raise exception 'ci_resource_handover_evidence_changed' using errcode='40001';
    end if;
  end if;
  v_start:=clued_private.binding_role_start_v1('ci-admission','resident-node',v_now);$r$);

drop function pg_temp.ci_resource_patch(regprocedure,text,text);
