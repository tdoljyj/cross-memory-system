-- 签发心跳令牌即挂到所选节点（Task 53326f79，PR-C 返修，方案丙）。
-- PR-C 删掉了 /bindings/failover 页和 clued_resident_failover_set_v1，那是建立“心跳连接 → 节点连接”
-- 链接（clued_private.ci_node_heartbeat_link_v1）的唯一入口；心跳只经这条链接找到节点，
-- 没有链接时 ci_node_heartbeat_v1 回 ci_node_not_registered。这里让签发心跳令牌的同一次 Native 确认
-- 同时建立链接，不再有“签发后再去另一处挂”的第二步。
--
-- 只补三个函数体（锚点补丁，锚点出现次数不对即抛错，不静默跳过）：
--   clued_private.headless_heartbeat_binding_view_v1       确认视图：选了节点时多给 node、replaces
--   public.clued_headless_heartbeat_binding_confirmation_issue_v1   第一步：多收可选 node_binding_id 并校验
--   public.clued_headless_heartbeat_binding_issue_v1       第二步：同一事务先吊销该节点现行链接，再建新链接
-- 签名不变、不删对象，不需要 breaking 声明。不选节点时视图、摘要与此前完全一致。
create function pg_temp.heartbeat_link_patch(sig text,anchor text,replacement text)
returns void language plpgsql as $$
declare def text:=pg_get_functiondef(sig::regprocedure); seen integer;
begin
  seen:=(length(def)-length(replace(def,anchor,'')))/length(anchor);
  if seen<>1 then raise exception 'heartbeat_issue_links_node_patch_anchor_mismatch: % / %',sig,seen; end if;
  execute replace(def,anchor,replacement);
end $$;

-- 确认视图（immutable，只读 choices）：节点名与被替换的旧心跳连接由第一步写进 choices。
select pg_temp.heartbeat_link_patch('clued_private.headless_heartbeat_binding_view_v1(jsonb)',
$a$no other interface accepts it.')$a$,
$r$no other interface accepts it.')
    ||case when p_choices ? 'node_binding_id' then jsonb_build_object('node',p_choices->'node','replaces',p_choices->'replaces')
      else '{}'::jsonb end$r$);

-- 第一步：可选 node_binding_id。校验与原换链接确认一致：本人名下、连接有效、是未退役未吊销节点的连接。
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_confirmation_issue_v1(jsonb)',
$a$v_view jsonb; v_digest text; v_raw text;$a$,
$r$v_node uuid; b public.clued_agent_bindings; v_view jsonb; v_digest text; v_raw text;$r$);
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_confirmation_issue_v1(jsonb)',
$a$k not in ('label','days')$a$,
$r$k not in ('label','days','node_binding_id')$r$);
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_confirmation_issue_v1(jsonb)',
$a$v_choices:=jsonb_build_object('label',v_label,'days',v_days);$a$,
$r$v_choices:=jsonb_build_object('label',v_label,'days',v_days);
    if p_input ? 'node_binding_id' and jsonb_typeof(p_input->'node_binding_id') is distinct from 'null' then
      if jsonb_typeof(p_input->'node_binding_id') is distinct from 'string'
          or p_input->>'node_binding_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'heartbeat_issue_node_invalid' using errcode='22023'; end if;
      v_node:=(p_input->>'node_binding_id')::uuid;
      select * into b from public.clued_agent_bindings x where x.id=v_node and x.user_id=v_owner;
      if not found or not clued_private.binding_live_v1(b) or not exists(select 1 from clued_private.ci_nodes_v1 n
          where n.user_id=v_owner and n.binding_id=v_node and n.state not in ('retired','revoked')) then
        raise exception 'heartbeat_issue_node_invalid' using errcode='22023'; end if;
      v_choices:=v_choices||jsonb_build_object('node_binding_id',v_node,
        'node',jsonb_build_object('binding_id',b.id,'agent_name',b.agent_name),
        'replaces',(select jsonb_build_object('binding_id',h.id,'agent_name',h.agent_name)
          from clued_private.ci_node_heartbeat_link_v1 k join public.clued_agent_bindings h on h.id=k.heartbeat_binding_id
          where k.user_id=v_owner and k.node_binding_id=v_node and k.revoked_at is null));
    end if;$r$);

-- 第二步：同一事务里先吊销该节点现行链接再建新链接；回执种类沿用 CI_NODE_HEARTBEAT_LINKED。
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_issue_v1(jsonb)',
$a$v_now timestamptz; v_error text; v_state text;$a$,
$r$v_now timestamptz; v_error text; v_state text; v_node uuid; v_link_receipt uuid;$r$);
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_issue_v1(jsonb)',
$a$v_expires:=v_now+make_interval(days=>(c->>'days')::integer);$a$,
$r$v_expires:=v_now+make_interval(days=>(c->>'days')::integer);
    if c ? 'node_binding_id' then
      v_node:=(c->>'node_binding_id')::uuid;
      -- 两步之间节点可能已退役或换了心跳连接：节点无效或现行链接与确认时所见不同，都按过时处理。
      if not exists(select 1 from public.clued_agent_bindings x where x.id=v_node and x.user_id=v_owner
            and clued_private.binding_live_v1(x))
          or not exists(select 1 from clued_private.ci_nodes_v1 n
            where n.user_id=v_owner and n.binding_id=v_node and n.state not in ('retired','revoked')) then
        raise exception 'heartbeat_issue_node_invalid' using errcode='22023'; end if;
      if (select k.heartbeat_binding_id from clued_private.ci_node_heartbeat_link_v1 k
          where k.user_id=v_owner and k.node_binding_id=v_node and k.revoked_at is null)
          is distinct from (c->'replaces'->>'binding_id')::uuid then
        raise exception 'confirmation_view_stale' using errcode='40001'; end if;
    end if;$r$);
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_issue_v1(jsonb)',
$a$insert into clued_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)$a$,
$r$if v_node is not null then
      insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values(v_owner,null,'global','headless_binding_issue','agent_binding',v_new::text,1,
        jsonb_build_object('receipt_kind','CI_NODE_HEARTBEAT_LINKED','change','heartbeat_link',
          'heartbeat',jsonb_build_object('binding_id',v_new,'agent_name',c->>'label'),
          'node',c->'node','replaces',c->'replaces','token_id',v_token.id,'view_digest',v_token.view_digest,
          'session_id',v_token.session_id,'principal','native_account_session'))
      returning id into v_link_receipt;
      -- 该节点此前的链接（旧心跳连接）到此为止；旧心跳连接本身不吊销，只是不再对应任何节点。
      update clued_private.ci_node_heartbeat_link_v1 set revoked_at=v_now,revoked_receipt_id=v_link_receipt
        where user_id=v_owner and node_binding_id=v_node and revoked_at is null;
      insert into clued_private.ci_node_heartbeat_link_v1(user_id,heartbeat_binding_id,node_binding_id,linked_at,linked_receipt_id)
      values(v_owner,v_new,v_node,v_now,v_link_receipt);
    end if;
    insert into clued_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)$r$);
select pg_temp.heartbeat_link_patch('public.clued_headless_heartbeat_binding_issue_v1(jsonb)',
$a$'binding_id',v_new,'token',v_raw$a$,
$r$'binding_id',v_new,'node_binding_id',v_node,'token',v_raw$r$);

drop function pg_temp.heartbeat_link_patch(text,text,text);

notify pgrst,'reload schema';
