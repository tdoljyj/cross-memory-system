-- 甲′ 服务端执行者入口＋丙′ 批上限自适应（取代未合入的 20261130120000_admission_mode_v1）。
-- 列车执行者只有一个：托管连接（ci-admission、未撤销、用途为“其他”）经 clued_work_verify_v1 的 hosted_train_command
-- 发与节点相同的批命令，走同一个命令入口。没有模式、没有翻转、没有计数：执行者到了就收，节点照 main 原样。
-- 托管准入判通过的同一次调用里给该提交入队。批上限按（项目、仓库、目标分支）存一行，起点 1、封顶 5：
-- 顶层批整批落地 +1，顶层批真红（重试后仍红）减半向下取整、最低 1；停放、作废不动。只在批命令事务内、
-- 拿到批行锁之后更新（批行 → 上限行，一个锁顺序）。
-- 同一份迁移里：v2 路由键写入池策略并在池 apply 后保留；托管连接保住追平 main 的调用权；
-- 摘牌期探测答不合格；路由开启后回岗不再授“常驻节点”；已接受封版回岗的节点自动取得登记批准；
-- 重装不分代的两处服务端判定。只加新路与让路条件，旧代码不拆。

-- 托管执行者在节点表里占的那一行（批表、待办表对节点有外键）。每个项目一行；同项目的到达在这一行上串行。
create table clued_private.ci_train_executor_v1 (
  user_id uuid not null references auth.users on delete cascade,
  project_id uuid not null,
  node_id uuid unique,
  receipt_id uuid references public.clued_audit_receipts,
  primary key (user_id,project_id)
);
alter table clued_private.ci_train_executor_v1 enable row level security;
revoke all on clued_private.ci_train_executor_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 批上限：每个列车目标一行，没有行即 1。
create table clued_private.ci_train_batch_limit_v1 (
  user_id uuid not null references auth.users on delete cascade,
  project_id uuid not null,
  repository_id bigint not null,
  target_branch text not null,
  batch_max integer not null default 1 check (batch_max between 1 and 5),
  updated_at timestamptz not null default clock_timestamp(),
  receipt_id uuid references public.clued_audit_receipts,
  primary key (user_id,project_id,repository_id,target_branch)
);
alter table clued_private.ci_train_batch_limit_v1 enable row level security;
revoke all on clued_private.ci_train_batch_limit_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

create function pg_temp.executor_patch(sig text,anchor text,replacement text,times integer default 1,
  anchor2 text default null,replacement2 text default null) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times
    or (anchor2 is not null and (length(body)-length(replace(body,anchor2,'')))<>length(anchor2)) then
    raise exception 'train_executor_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  if anchor2 is not null then body:=replace(body,anchor2,replacement2); end if;
  execute body;
end $$;

create function clued_private.ci_train_is_executor_v1(node uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select 1 from clued_private.ci_train_executor_v1 x where x.node_id=node)
$$;

-- 托管连接：ci-admission 在效、未撤销、用途为“其他”，与追平 main 留给托管准入的口子同一条件。
-- 节点的连接（常驻节点、未指明）与 parking 连接不是托管连接：执行者入口与入队都不收。
create function clued_private.ci_train_executor_binding_v1(u uuid,binding uuid) returns boolean
language sql volatile set search_path='' as $$
  select clued_private.ci_duty_admits_v1(u,binding,'issuer_role') and exists(select 1 from clued_private.binding_roles_v1 hosted
    where hosted.user_id=u and hosted.binding_id=binding and hosted.role='ci-admission' and hosted.revoked_at is null
      and hosted.purpose='other')
$$;

create function clued_private.ci_train_batch_limit_read_v1(u uuid,p uuid,repo_id bigint,branch text) returns integer
language sql stable set search_path='' as $$
  select coalesce((select l.batch_max from clued_private.ci_train_batch_limit_v1 l where l.user_id=u and l.project_id=p
    and l.repository_id=repo_id and l.target_branch=branch),1)
$$;

-- 调用方已持有该批的行锁。outcome：landed（整批落地）+1 封顶 5；failed（真红）减半向下取整、最低 1。
create function clued_private.ci_train_batch_limit_step_v1(b clued_private.ci_train_batches_v2,outcome text) returns integer
language plpgsql volatile set search_path='' as $$
declare cur integer; nxt integer; r uuid;
begin
  insert into clued_private.ci_train_batch_limit_v1(user_id,project_id,repository_id,target_branch)
    values(b.user_id,b.project_id,b.repository_id,b.target_branch) on conflict do nothing;
  select l.batch_max into strict cur from clued_private.ci_train_batch_limit_v1 l where l.user_id=b.user_id
    and l.project_id=b.project_id and l.repository_id=b.repository_id and l.target_branch=b.target_branch for update;
  nxt:=case outcome when 'landed' then least(cur+1,5) when 'failed' then greatest(cur/2,1) else cur end;
  if nxt<>cur then
    r:=clued_private.ci_receipt_v1(b.user_id,b.project_id,'ci_train_batch_limit',b.batch_id,
      jsonb_build_object('from',cur,'to',nxt,'outcome',outcome,'members',jsonb_array_length(b.members)));
    update clued_private.ci_train_batch_limit_v1 set batch_max=nxt,updated_at=clock_timestamp(),receipt_id=r
      where user_id=b.user_id and project_id=b.project_id and repository_id=b.repository_id and target_branch=b.target_branch;
  end if;
  return nxt;
end $$;

-- 批命令外包一层：先锁批行（与批命令自己取的是同一行锁），批命令做完再按这一批的去向调批上限。
-- 只看顶层批（不是二分出来的子批）：整批落地即 landing_reconcile 把它置为 landed；真红即带终态证据的二分
-- （两个以上成员），或单成员批以 TRAIN_LANDING_CHECK_FAILED 清理。其余作废（停放、换了提交、等 Owner 等）不动。
create function clued_private.ci_train_batch_limited_v1(n clued_private.ci_nodes_v1,proof text,repo_id bigint,repo text,
  cfg jsonb,payload jsonb) returns jsonb
language plpgsql volatile set search_path='' as $$
declare op text:=payload->>'action'; result jsonb;
  before clued_private.ci_train_batches_v2; after clued_private.ci_train_batches_v2;
begin
  if op<>'batch_reserve' and payload->>'batchId' is not null then
    select * into before from clued_private.ci_train_batches_v2 d where d.batch_id=payload->>'batchId'
      and d.user_id=n.user_id and d.project_id=n.project_id for update;
  end if;
  result:=clued_private.ci_train_batch_command_v2(n,proof,repo_id,repo,cfg,payload);
  if before.batch_id is null or before.parent_batch_id is not null then return result; end if;
  select * into after from clued_private.ci_train_batches_v2 d where d.batch_id=before.batch_id;
  if after.state='landed' and before.state<>'landed' then
    perform clued_private.ci_train_batch_limit_step_v1(after,'landed');
  elsif after.state='invalidated' and before.state<>'invalidated'
    and (op='batch_bisect' or (op='batch_cleanup' and payload->>'reason'='TRAIN_LANDING_CHECK_FAILED')) then
    perform clued_private.ci_train_batch_limit_step_v1(after,'failed');
  end if;
  return result;
end $$;

-- 批表的成员数跟批上限 5 对齐。
alter table clued_private.ci_train_batches_v2 drop constraint ci_train_batches_v2_members_check,
  add constraint ci_train_batches_v2_members_check
    check (jsonb_typeof(members)='array' and jsonb_array_length(members) between 1 and 5);

-- 托管执行者（托管连接，经 clued_work_verify_v1 的 action=hosted_train_command）：发与节点相同的批命令，走同一个命令入口，
-- 答复就是该批命令的原始答复。入参 {repository_id, repository, command}；项目凭仓库登记找，不看 scope。
-- 探测答复另带 tenant_id、project_id，并回显它报的列车源码摘要。
-- 它在节点表里占一行，这一行永远不是“合格节点”：待批准、无资格、无心跳，不进舰队收件人与同伴名单。
create function clued_private.ci_train_executor_command_v1(p_token_hash text,p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare b public.clued_agent_bindings; u uuid; p uuid; x clued_private.ci_train_executor_v1; n clued_private.ci_nodes_v1;
  payload jsonb:=p_input->'command'; op text:=p_input#>>'{command,action}'; src text:=p_input#>>'{command,source_manifest_sha256}';
  mark text; r uuid; res jsonb; repo_id bigint;
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object' or p_input-array['action','scope','repository_id','repository','command']<>'{}'::jsonb
    or (p_input ? 'scope' and coalesce(p_input->>'scope','') !~ '^(global|project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$')
    or jsonb_typeof(p_input->'repository_id') is distinct from 'number' or p_input->>'repository_id' !~ '^[1-9][0-9]{0,14}$'
    or jsonb_typeof(p_input->'repository') is distinct from 'string'
    or p_input->>'repository' !~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'
    or jsonb_typeof(payload) is distinct from 'object' or coalesce(src,'') !~ '^[0-9a-f]{64}$'
    or (payload ? 'repository_id' and payload->'repository_id' is distinct from p_input->'repository_id')
    or (payload ? 'repository' and payload->'repository' is distinct from p_input->'repository')
    then raise exception 'ci_train_executor_command_invalid' using errcode='22023'; end if;
  if op is null or op not in ('role_probe','work_pending','batch_reserve','batch_read','batch_acquire','batch_release','batch_seal','batch_bisect',
      'batch_cleanup','staging_prepare','staging_send','staging_publish','required_run_register','required_run_recovery_reserve',
      'required_run_recovery_send','required_run_recovery_read','required_run_recovery_observe',
      'landing_prepare','landing_send','landing_reconcile','landing_invalidate','claim_adopt',
      -- 队首成员不可合、已关或换了提交时把它退回去：列车运行时依次发这三条。
      'queue_action_acquire','merge_slot_return','work_release')
    then raise exception 'CI_OPERATION_NOT_SERVED' using errcode='42501'; end if;
  b:=clued_private.resolve_binding(p_token_hash,'context:read',coalesce(p_input->>'scope','global'));
  u:=b.user_id; repo_id:=(p_input->>'repository_id')::bigint;
  if not clued_private.ci_train_executor_binding_v1(u,b.id) then
    return jsonb_build_object('status','rejected','error_code','admission_binding_required','reason','admission_binding_required'); end if;
  select q.project_id into p from clued_private.ci_quota_counters_v1 q where q.user_id=u and q.repository_id=repo_id
    and q.row_kind='repo_registration' and lower(q.repository_name)=lower(p_input->>'repository');
  if p is null or (p_input->>'scope' like 'project:%' and p_input->>'scope'<>'project:'||p)
    or not clued_private.ci_train_route_v2(u,'project:'||p) then
    return jsonb_build_object('status','rejected','error_code','ci_train_v2_not_configured','reason','ci_train_v2_not_configured'); end if;
  -- 托管入口沿用节点的受保护端口，每条命令多带 scope 与 repository 两项；命令入口不认它们，上面核过后摘掉。
  payload:=payload-'scope'-'repository';
  insert into clued_private.ci_train_executor_v1(user_id,project_id) values(u,p) on conflict do nothing;
  select * into strict x from clued_private.ci_train_executor_v1 q where q.user_id=u and q.project_id=p for update;
  select * into n from clued_private.ci_nodes_v1 q where q.node_id=x.node_id for update;
  if n.node_id is null then
    mark:=encode(sha256(convert_to('hosted-train-executor:'||p,'utf8')),'hex');
    r:=clued_private.ci_receipt_v1(u,p,'ci_train_executor_registered',p::text,jsonb_build_object('binding_id',b.id));
    insert into clued_private.ci_nodes_v1(user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,
      encryption_public_jwk,identity_fingerprint,encryption_fingerprint,state,publisher_approved,hardening_observed,
      registration_digest,idempotency_key,receipt_id)
    values(u,p,b.id,'hosted-train-executor','{}'::jsonb,encode(sha256(convert_to('{}','utf8')),'hex'),
      '{"kty":"hosted"}'::jsonb,'{"kty":"hosted"}'::jsonb,mark,mark,'pending',true,true,mark,'hosted-train-executor',r)
    returning * into n;
    update clued_private.ci_train_executor_v1 set node_id=n.node_id,receipt_id=r where user_id=u and project_id=p;
  elsif n.binding_id<>b.id then
    -- 托管连接换了：同一行换绑，代次加一，旧连接手里的批句柄随之作废。
    update clued_private.ci_nodes_v1 set binding_id=b.id,binding_generation=binding_generation+1,updated_at=clock_timestamp()
      where node_id=n.node_id returning * into n;
  end if;
  res:=clued_private.ci_train_command_v2(n,p_token_hash,payload);
  if op='role_probe' and res->>'status'='ok' then
    res:=res||jsonb_build_object('tenant_id',u,'project_id',p,'source_manifest_sha256',src);
  elsif op='work_pending' then res:=res-'holder_package';
  end if;
  if res ? 'error_code' and not res ? 'reason' then res:=res||jsonb_build_object('reason',res->'error_code'); end if;
  return res;
end $$;

-- 托管准入判通过的同一次调用里给该提交入队：原生合并队列一条、列车入队待办一条，待办的幂等键与节点入队同一把。
-- 执行者还没到过（节点表里没有它那一行）就不入。入队不成只是不入，准入结论原样返回。
create function clued_private.ci_train_executor_enqueue_v1(p_token_hash text,p_input jsonb,verdict jsonb) returns jsonb
language plpgsql volatile set search_path='' as $$
declare b public.clued_agent_bindings; u uuid; p uuid; n clued_private.ci_nodes_v1;
  c clued_private.work_claims_v1; cfg jsonb; repo text; repo_id bigint; pr bigint; head text:=lower(p_input->>'head_sha');
  k text; joined jsonb; r uuid; t timestamptz:=clock_timestamp(); w clued_private.ci_train_work_v2;
begin
  if verdict->>'verdict' is distinct from 'ADMITTED' or p_input ? 'action'
    or coalesce(p_input->>'scope','') !~ '^project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or p_input->>'target_branch' is distinct from 'main' or coalesce(head,'') !~ '^[0-9a-f]{40}$'
    or coalesce(p_input->>'pr_ref','') !~ '^[^#]+#[1-9][0-9]{0,9}$'
    or coalesce(p_input->>'claim_id','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return verdict; end if;
  begin
    b:=clued_private.resolve_binding(p_token_hash,'context:read',p_input->>'scope');
    u:=b.user_id; p:=substr(p_input->>'scope',9)::uuid;
    if not clued_private.ci_train_route_v2(u,p_input->>'scope') or not clued_private.ci_train_executor_binding_v1(u,b.id) then
      return verdict; end if;
    select q.* into n from clued_private.ci_train_executor_v1 x join clued_private.ci_nodes_v1 q on q.node_id=x.node_id
      where x.user_id=u and x.project_id=p;
    repo:=lower(split_part(p_input->>'pr_ref','#',1)); pr:=split_part(p_input->>'pr_ref','#',2)::bigint;
    select q.repository_id into repo_id from clued_private.ci_quota_counters_v1 q where q.user_id=u and q.project_id=p
      and q.row_kind='repo_registration' and lower(q.repository_name)=repo;
    select * into c from clued_private.work_claims_v1 q where q.user_id=u and q.context_key=p_input->>'scope'
      and q.claim_id=(p_input->>'claim_id')::uuid;
    cfg:=(clued_private.ci_policy_v1(u,p)).policy->'merge_train_v2';
    if n.node_id is null or repo_id is null or c.claim_id is null then
      return verdict||jsonb_build_object('train_queue','not_queued'); end if;
    k:=clued_private.ci_train_key_v2(jsonb_build_array('head',u,p,repo_id,'main',pr,head,'merge_queue_join'));
    select * into w from clued_private.ci_train_work_v2 q where q.work_key=k for update;
    if w.work_key is not null and w.state='completed' and (w.claim_id,w.claim_fence,w.execution_epoch)=(c.claim_id,c.fence,c.execution_epoch)
      and w.source_manifest_sha256=cfg->>'source_manifest_sha256' and w.policy_version=cfg->>'policy_version'
      and w.queue_settlement->>'disposition' is distinct from 'discard' then
      return verdict||jsonb_build_object('train_queue','queued','work_key',k); end if;
    insert into clued_private.ci_train_call_v2 values (pg_current_xact_id(),u,b.id,p,'merge_queue_join');
    joined:=clued_private.work_claim_ci_queue_join_v1(b,jsonb_build_object('action','merge_queue_join',
      'scope',p_input->>'scope','pr_ref',p_input->>'pr_ref','head_sha',head));
    delete from clued_private.ci_train_call_v2 where transaction_id=pg_current_xact_id();
    if joined->'joined' is distinct from 'true'::jsonb and joined->>'reason' is distinct from 'already_queued' then
      return verdict||jsonb_build_object('train_queue','not_queued','reason',coalesce(joined->>'reason',joined->>'error_code')); end if;
    r:=clued_private.ci_receipt_v1(u,p,'ci_train_executor_enqueue',k,jsonb_build_object('pr',pr,'head_sha',head,
      'claim_id',c.claim_id,'native_receipt_id',joined->'receipt_id'));
    insert into clued_private.ci_train_work_v2(work_key,user_id,project_id,repository_id,target_branch,action,pr,head_sha,
      claim_id,claim_fence,execution_epoch,source_manifest_sha256,policy_version,node_id,binding_id,binding_generation,
      key_version,expires_at,deadline_at,state,queue_settlement,receipt_id)
    values(k,u,p,repo_id,'main','merge_queue_join',pr,head,c.claim_id,c.fence,c.execution_epoch,
      cfg->>'source_manifest_sha256',cfg->>'policy_version',n.node_id,n.binding_id,n.binding_generation,n.key_version,t,t,
      'completed',jsonb_build_object('disposition','join','admitted_by','hosted'),r)
    on conflict (work_key) do update set claim_id=excluded.claim_id,claim_fence=excluded.claim_fence,
      execution_epoch=excluded.execution_epoch,source_manifest_sha256=excluded.source_manifest_sha256,
      policy_version=excluded.policy_version,node_id=excluded.node_id,binding_id=excluded.binding_id,
      binding_generation=excluded.binding_generation,key_version=excluded.key_version,
      generation=clued_private.ci_train_work_v2.generation+1,expires_at=t,state='completed',
      queue_settlement=excluded.queue_settlement,receipt_id=excluded.receipt_id;
    return verdict||jsonb_build_object('train_queue','queued','work_key',k);
  exception when others then
    return verdict||jsonb_build_object('train_queue','not_queued','reason',sqlerrm);
  end;
end $$;

-- 组批核成员：节点组批要“节点准入已发成”；托管入队的那一条由托管准入的服务端结论顶这一项。
select pg_temp.executor_patch('clued_private.ci_train_batch_members_v2(clued_private.ci_train_batches_v2,text,boolean)',
$a$      and exists(select 1 from clued_private.ci_train_check_effects_v2 published$a$,
$r$      and (q.queue_settlement->>'admitted_by'='hosted' or exists(select 1 from clued_private.ci_train_check_effects_v2 published$r$,1,
$a$(published.claim_id,published.claim_fence,published.execution_epoch)=(q.claim_id,q.claim_fence,q.execution_epoch));$a$,
$r$(published.claim_id,published.claim_fence,published.execution_epoch)=(q.claim_id,q.claim_fence,q.execution_epoch)));$r$);

select pg_temp.executor_patch('public.clued_work_verify_v1(text,jsonb)',
$a$  if p_input->>'action'='carry_main_merge' then$a$,
$r$  if p_input->>'action'='hosted_train_command' then return clued_private.ci_train_executor_command_v1(p_token_hash,p_input); end if;
  if p_input->>'action'='carry_main_merge' then$r$,1,
$a$  return clued_private.work_claim_verify_before_main_merge_v1(p_token_hash,p_input);$a$,
$r$  return clued_private.ci_train_executor_enqueue_v1(p_token_hash,p_input,
    clued_private.work_claim_verify_before_main_merge_v1(p_token_hash,p_input));$r$);

-- 托管执行者在节点表里占的那一行不装包：不进舰队收件人，同伴名单（同一个视图）也不算它。
select pg_temp.executor_patch('clued_private.fleet_delivery_recipient_rows_v1(uuid)',
$a$      when n.revoked_at is not null or n.state not in ('pending','active','draining') then 'FLEET_RECIPIENT_INACTIVE'$a$,
$r$      when n.revoked_at is not null or n.state not in ('pending','active','draining')
        or clued_private.ci_train_is_executor_v1(n.node_id) then 'FLEET_RECIPIENT_INACTIVE'$r$);

-- 路由一开，追平 main 的旧入口只认协议 2 的调用。托管准入是唯一要留的口子：
-- 用途为“其他”的 ci-admission 托管连接保持它今天的行为（其后的角色判定照旧）。
select pg_temp.executor_patch('clued_private.work_claim_carry_main_merge_v1(text,jsonb)',
$a$    and not clued_private.ci_train_call_is_v2(b.user_id,b.id,array['carry_main_merge']) then$a$,
$r$    and not clued_private.ci_train_call_is_v2(b.user_id,b.id,array['carry_main_merge'])
    and not exists(select 1 from clued_private.binding_roles_v1 hosted where hosted.user_id=b.user_id and hosted.binding_id=b.id
      and hosted.role='ci-admission' and hosted.revoked_at is null and hosted.purpose='other') then$r$);

-- 执行开关（work_claim_execution_policy_v1 单行）不等人手置位：路由开启后，第一条协议 2 命令到达时由服务端自己启用，
-- 资格提交取配置里的提交。既有守卫不允许退回未启用。启用不成（如历史目标未对上）只是本次不做，命令照旧答“未配置”。
create function clued_private.ci_train_execution_start_v1(commit_sha text) returns text
language plpgsql volatile set search_path='' as $$
begin
  if clued_private.work_claim_execution_enabled_v1() then return null; end if;
  begin
    perform clued_private.work_claim_execution_activate_v1(commit_sha);
  exception when others then
    return case when clued_private.work_claim_execution_enabled_v1() then null else sqlerrm end;
  end;
  return null;
end $$;
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  if not clued_private.work_claim_execution_enabled_v1() then
    if op<>'role_probe' then$a$,
$r$  if not clued_private.work_claim_execution_enabled_v1() then
    start_error:=clued_private.ci_train_execution_start_v1(cfg->>'source_commit');
  end if;
  if not clued_private.work_claim_execution_enabled_v1() then
    if op<>'role_probe' then$r$,1,
$a$  op text:=payload->>'action';$a$,
$r$  op text:=payload->>'action'; start_error text;
  hosted boolean:=clued_private.ci_train_is_executor_v1(n.node_id);$r$);

-- 托管执行者在节点表里占的那一行不是装包节点：封版源一致、就绪与心跳、封版持有者规则对它没有意义，入口对它豁免。
-- 配置里的批上限放到 1–5（实际批上限只从批上限行读）。
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  n:=clued_private.ci_node_current_v1(n.user_id,n.project_id,n.node_id,false);$a$,
$r$  if hosted then
    select * into strict n from clued_private.ci_nodes_v1 q where q.node_id=n.node_id for share;
  else
    n:=clued_private.ci_node_current_v1(n.user_id,n.project_id,n.node_id,false);
  end if;$r$,1,
$a$  projection:=clued_private.fleet_node_package_v1(n.user_id,n.node_id);$a$,
$r$  projection:=clued_private.fleet_node_package_v1(n.user_id,n.node_id);
  if hosted then projection:=jsonb_build_object('classification','legacy','revoked',false,'maintenance','available'); end if;$r$);
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$clued_private.fleet_source_reason_v1(n.user_id,n.node_id,'holder')='ci_admission_target_source_not_accepted') then$a$,
$r$clued_private.fleet_source_reason_v1(n.user_id,n.node_id,'holder')='ci_admission_target_source_not_accepted' and not hosted) then$r$,1,
$a$  if n.qualification_source is distinct from cfg->>'source_commit' or payload->>'source_manifest_sha256' is distinct from source then$a$,
$r$  if not hosted and (n.qualification_source is distinct from cfg->>'source_commit' or payload->>'source_manifest_sha256' is distinct from source) then$r$);
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$  if stop='none' and (not clued_private.ci_node_ready_v1(n) or exists($a$,
$r$  if stop='none' and not hosted and (not clued_private.ci_node_ready_v1(n) or exists($r$,1,
$a$coalesce(cfg->>'batch_max','') !~ '^[1-3]$'$a$,
$r$coalesce(cfg->>'batch_max','') !~ '^[1-5]$'$r$);

-- 批上限只从批上限行读，组批核成员数与待办答复都用它。托管执行者的落地资格：配置里有就用配置的，
-- 没有就用它登记时的回执（节点照 main 原样只认配置里的）。
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    then raise exception 'CI_TRAIN_V2_NOT_CONFIGURED' using errcode='42501'; end if;
  -- The original gateway took$a$,
$r$    then raise exception 'CI_TRAIN_V2_NOT_CONFIGURED' using errcode='42501'; end if;
  cfg:=cfg||jsonb_build_object('batch_max',clued_private.ci_train_batch_limit_read_v1(n.user_id,n.project_id,repo_id,branch));
  if hosted then
    cfg:=cfg||jsonb_build_object('atomic_landing_qualification_ref',coalesce(cfg->>'atomic_landing_qualification_ref',
      (select x.receipt_id::text from clued_private.ci_train_executor_v1 x where x.node_id=n.node_id)));
  end if;
  -- The original gateway took$r$);
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    return clued_private.ci_train_batch_command_v2(n,proof,repo_id,repo,cfg,payload);$a$,
$r$    return clued_private.ci_train_batch_limited_v1(n,proof,repo_id,repo,cfg,payload);$r$);
-- 摘牌期（维护状态不是 available）探测答不合格，与对写操作的拒绝同一口径；回岗后下一次探测即转合格。
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    return jsonb_build_object('status','ok','protocol_version',2,'on_duty',stop='none','node_id',n.node_id,$a$,
$r$    if stop='none' and projection->>'maintenance'<>'available' then stop:='node'; end if;
    return jsonb_build_object('status','ok','protocol_version',2,'on_duty',stop='none','node_id',n.node_id,
      'execution_start_error',start_error,$r$);
-- 退回队首成员（merge_slot_return）：托管准入代入队的那条入队活没有租约，期限就是入队那一刻；
-- 释放时刻不越过它自己的期限，否则违反 expires_at<=deadline_at，托管执行者退不掉队首。
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$        update clued_private.ci_train_work_v2 q set state='released',expires_at=t,queue_settlement=null$a$,
$r$        update clued_private.ci_train_work_v2 q set state='released',expires_at=least(t,q.deadline_at),queue_settlement=null$r$);
-- 节点的活（判定、发布、入队）不派给托管执行者；它只组批、落地、退回队首。
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$          and (q.state='released' and q.action<>'merge_queue_join' or q.expires_at<=t)$a$,
$r$          and (q.state='released' and q.action<>'merge_queue_join' or q.expires_at<=t) and not hosted$r$);
select pg_temp.executor_patch('clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)',
$a$    projection:=case when not clued_private.fleet_sealed_rule_active_v1(n.user_id) then '{}'::jsonb$a$,
$r$    projection:=case when hosted or not clued_private.fleet_sealed_rule_active_v1(n.user_id) then '{}'::jsonb$r$);

-- 单成员批真红（TRAIN_LANDING_CHECK_FAILED）清理时把队首退回：报 ci_state=failed 的那一路答复里只有 returned、没有 touched，
-- 原判据“touched 必须为真”永远不成立，单成员红批清不掉、列车停在它身上。与 FRONT_NEEDS_MAIN_MERGE 退回同一判据。
select pg_temp.executor_patch('clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
$a$      if subject_proof->'touched' is distinct from 'true'::jsonb then$a$,
$r$      if subject_proof->>'status' is distinct from 'ok' or subject_proof->>'reason'='admission_binding_required' then$r$);

-- 池 apply 整份重写策略时保留路由键，否则一次 apply 就静默回到旧路。
create or replace function clued_private.ci_duty_policy_keep_v1(policy jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select case when clued_private.ci_duty_phase_value_v1(policy)>=2
    then jsonb_strip_nulls(jsonb_build_object('phase',policy->'phase',
      'mode',coalesce(nullif(policy->'mode','null'::jsonb),'"prepared"'::jsonb),
      'status',nullif(policy->'status','null'::jsonb),
      'signature_gateway_active',coalesce(nullif(policy->'signature_gateway_active','null'::jsonb),'false'::jsonb)))
    else '{}'::jsonb end
    ||case when policy ? 'merge_train_v2' then jsonb_build_object('merge_train_v2',policy->'merge_train_v2') else '{}'::jsonb end
$$;

-- 路由键的生产入口：有现行封版、策略已是常驻镜像模式的池，写入协议 2 配置（source 两项取现行封版；
-- 节点为 current/previous 时命令入口本来就按各自封版覆盖）。批上限与落地资格不在配置里：前者在批上限行，后者是执行者登记回执。
update clued_private.ci_quota_counters_v1 q set policy=q.policy||jsonb_build_object('merge_train_v2',jsonb_build_object(
    'source_manifest_sha256',s.source,'source_commit',s.source_commit,'policy_version','merge-train-v2/1',
    'stop_scope','none'))
  from (select distinct user_id from clued_private.fleet_accepted_v1) a
  cross join lateral clued_private.fleet_seals_v1(a.user_id) s
  where q.user_id=a.user_id and q.row_kind='pool_policy' and s.classification='current' and s.source_commit ~ '^[0-9a-f]{40}$'
    and not q.policy ? 'merge_train_v2' and q.policy->>'mode'='resident_mirror';

-- 路由开启后没有人当班：回岗不再授“常驻节点”，也不替它领旧列车租约。函数本体留着。
select pg_temp.executor_patch('clued_private.fleet_restore_resident_duty_v1(uuid,uuid,uuid,uuid,timestamp with time zone)',
$a$  select binding.* into b from public.clued_agent_bindings binding join clued_private.ci_nodes_v1 n$a$,
$r$  if exists(select 1 from clued_private.ci_nodes_v1 x where x.node_id=node and x.user_id=u
    and clued_private.ci_train_route_v2(u,'project:'||x.project_id)) then return null; end if;
  select binding.* into b from public.clued_agent_bindings binding join clued_private.ci_nodes_v1 n$r$);
select pg_temp.executor_patch('clued_private.fleet_maintenance_tick_v1(uuid)',
$a$clued_private.ci_duty_phase_v1(u,pr)>=4$a$,
$r$(clued_private.ci_duty_phase_v1(u,pr)>=4 and not clued_private.ci_train_route_v2(u,'project:'||pr))$r$,2);
-- 重装窗口：路由开启时不授职也不领租约，但窗口照常结束（否则暂停回执永远悬着，准入一直被判不当班）。
select pg_temp.executor_patch('clued_private.fleet_reinstall_window_tick_v1(uuid,uuid,timestamp with time zone)',
$a$      if clued_private.ci_duty_phase_v1(u,n.project_id)>=4 then$a$,
$r$      if clued_private.ci_train_route_v2(u,'project:'||n.project_id) then
        r:=w.reinstall_pause_receipt_id;
      elsif clued_private.ci_duty_phase_v1(u,n.project_id)>=4 then$r$);

-- 重装不分代：取消维护不再要求现装包分类；摘牌时“已为同一目标摘牌”不再算冲突（同代重装也是删干净再装）。
select pg_temp.executor_patch('clued_private.fleet_maintenance_request_v1(uuid,uuid,jsonb)',
$a$          or m.verify_started_at is not null or info->>'classification' not in ('current','previous')$a$,
$r$          or m.verify_started_at is not null$r$);
select pg_temp.executor_patch('clued_private.fleet_maintenance_request_v1(uuid,uuid,jsonb)',
$a$        if m.state='reserve' or (m.state='delisted' and m.grant_id=target and m.method<>'handover' and not repeat_drain)
          or (m.owner_repair_required and caller is not null)$a$,
$r$        if m.state='reserve'
          or (m.owner_repair_required and caller is not null)$r$);

-- 节点资格不靠旧资格行：Owner 接受的封版就是批准。节点在该封版上回岗或首装自检通过（服务端验过）后，登记自动转为已批准、
-- 资格来源改为该封版的提交；随后节点照常上报资格即从未验证转为合格，不需要人改状态。
-- 首装在心跳那一条语句里判：自检判定原样照搬，只把“到本语句开始为止”换成“到此刻为止”，这一拍心跳自己带来的证据才算得进。
do $$
declare body text:=pg_get_functiondef('clued_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)'::regprocedure);
begin
  if position('statement_timestamp()' in body)=0 or position('clued_private.fleet_selfcheck_v1' in body)=0 then
    raise exception 'train_executor_selfcheck_anchor_mismatch'; end if;
  execute replace(replace(body,'clued_private.fleet_selfcheck_v1','clued_private.fleet_selfcheck_inline_v1'),
    'statement_timestamp()','clock_timestamp()');
end $$;
create function clued_private.fleet_qualify_accepted_v1(u uuid,node uuid) returns void
language plpgsql volatile set search_path='' as $$
declare n clued_private.ci_nodes_v1; info jsonb; g uuid; commit_sha text; r uuid;
begin
  select * into n from clued_private.ci_nodes_v1 where node_id=node and user_id=u;
  if not found or n.revoked_at is not null or n.state not in ('pending','active')
    or not clued_private.ci_train_route_v2(u,'project:'||n.project_id) then return; end if;
  info:=clued_private.fleet_node_package_v1(u,node);
  if coalesce(info->>'classification','') not in ('current','previous') or coalesce((info->>'revoked')::boolean,false)
    or info->>'maintenance' is distinct from 'available' then return; end if;
  select s.grant_id,s.source_commit into g,commit_sha from clued_private.fleet_seals_v1(u) s where s.grant_id::text=info->>'grantId';
  if commit_sha is null or commit_sha !~ '^[0-9a-f]{40}$'
    or (n.state='active' and n.qualification_source is not distinct from commit_sha and n.publisher_approved)
    or not (exists(select 1 from clued_private.fleet_maintenance_v1 m where m.node_id=node and m.user_id=u
        and m.binding_generation=n.binding_generation and m.state='returned' and m.grant_id=g)
      -- 首装：全新节点没有维护往返，没有回岗那一行；待批准、从没摘过牌、登记后在该封版上自检通过，同样算数。
      or (n.state='pending' and not exists(select 1 from clued_private.fleet_maintenance_v1 m where m.node_id=node and m.user_id=u)
        and clued_private.fleet_selfcheck_inline_v1(u,node,n.created_at))) then return; end if;
  select * into n from clued_private.ci_nodes_v1 where node_id=node and user_id=u for update;
  r:=clued_private.ci_receipt_v1(u,n.project_id,'fleet_node_qualified_by_seal',node::text,jsonb_build_object('grant_id',g,
    'source_commit',commit_sha,'from_state',n.state,'from_source',n.qualification_source,'principal','server_watchdog'));
  update clued_private.ci_nodes_v1 set state='active',qualification_source=commit_sha,publisher_approved=true,
    updated_at=clock_timestamp(),receipt_id=r where node_id=node;
  perform clued_private.ci_node_list_refresh_v1(u,n.project_id,node,'approve');
end $$;
select pg_temp.executor_patch('clued_private.ci_node_heartbeat_v1(public.clued_agent_bindings,jsonb)',
$a$  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$a$,
$r$  if cardinality(v_nodes)=1 then perform clued_private.fleet_qualify_accepted_v1(b.user_id,v_nodes[1]); end if;
  return jsonb_build_object('status','ok','received_at',v_now,'node_ids',to_jsonb(v_nodes),$r$);

-- /status 的资格段补两项：服务端登记的 profile_sha256（节点本机不存、算不回来，上报时原样回填）与资格验证时刻。
-- 节点的资格上报器凭这两项判断要不要补报。
select pg_temp.executor_patch('clued_private.ci_gateway_snapshot_v1(clued_private.ci_nodes_v1)',
$a$'qualification',jsonb_build_object('status',n.qualification_status,$a$,
$r$'qualification',jsonb_build_object('profile_sha256',n.profile_sha256,
      'verified_at',clued_private.ci_epoch_ms_v1(n.qualification_verified_at),'status',n.qualification_status,$r$);

revoke all on function clued_private.ci_train_is_executor_v1(uuid),clued_private.ci_train_executor_binding_v1(uuid,uuid),
  clued_private.ci_train_batch_limit_read_v1(uuid,uuid,bigint,text),
  clued_private.ci_train_batch_limit_step_v1(clued_private.ci_train_batches_v2,text),
  clued_private.ci_train_batch_limited_v1(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb),
  clued_private.ci_train_executor_command_v1(text,jsonb),clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb),
  clued_private.ci_train_execution_start_v1(text),clued_private.fleet_qualify_accepted_v1(uuid,uuid),
  clued_private.fleet_selfcheck_inline_v1(uuid,uuid,timestamptz)
  from public,anon,authenticated,service_role,clued_worker_gateway;
