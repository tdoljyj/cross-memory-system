-- Hosted CI identity: a registration, not a credential (Task 73ec65dd;
-- PLAN-train-executor-credential-20261205; framework revision 23).
--
-- A GitHub-hosted job in the clued-admission environment proves who it is with
-- a GitHub Actions OIDC token. The serving Worker verifies the token and hands
-- the verified claims to public.clued_ci_hosted_rpc_v1 through the Worker
-- gateway login. The database then acts as the registered anchor connection.
--
-- 1. Registry: resource kind ci-hosted, action ci.hosted_identity at its own
--    door ci-hosted-identity, risk high, never automatic. One resource,
--    ci-hosted:<repository id>/clued-admission/<anchor connection id>; a grant
--    is once and goes to the anchor only (table checks).
-- 2. Request and approval surfaces: door only, exact and once on the page (as
--    fleet.accept, 20261125100000).
-- 3. clued_private.ci_hosted_identity_v1: one row per repository. It is what
--    "registered" means.
-- 4. clued_private.ci_hosted_identity_apply_v1, called by clued_owner_grant_v1
--    in the approval's transaction: marks the grant used, writes the use
--    receipt and the row.
-- 5. public.clued_ci_hosted_rpc_v1(p_claims,p_rpc,p_input): Worker gateway
--    only. Identity problems are answered, not raised, as
--    {hosted_identity:'refused',error_code:'HOSTED_IDENTITY_*'} with every
--    reason at once; nothing ran. Not registered and nothing missing: it opens
--    (or reuses) the Owner's request and answers hosted_identity_unregistered.
--    Registered: when the anchor's headless authorization has less than 15
--    days left it is extended to 30 days from now under the authorization
--    writer lock (the lock the expiry sweep takes), with one audit row; then
--    the named RPC runs as the anchor through an internal proof and its answer
--    is returned in {hosted_identity:'ok',result}. An error of the inner RPC
--    is raised as it is.
--
-- Anchored patches: each replaces one piece of text and fails unless the
-- anchor occurs exactly once.

-- 1. Registry -----------------------------------------------------------------

insert into clued_private.work_claim_resource_kinds(kind,doors,note) values
  ('ci-hosted',array['ci-hosted-identity'],
   'ci-hosted:<repository id>/clued-admission/<anchor connection id>; GitHub-hosted jobs of one repository environment act as that connection');
insert into clued_private.owner_grant_actions(action,doors,title,risk,auto_approvable) values
  ('ci.hosted_identity',array['ci-hosted-identity'],'登记托管 CI 身份：本仓库 clued-admission 环境里 main 上的 GitHub 托管作业，凭 GitHub 签发的身份证明以范围里这条连接的身份调用准入与列车入口，调用时顺延这条连接的到期日。只需确认一次。拒绝即不登记，托管作业继续用现有令牌，这条连接不再询问','high',false);
alter table clued_private.owner_grant_actions drop constraint owner_grant_actions_auto_approvable_check;
alter table clued_private.owner_grant_actions add constraint owner_grant_actions_auto_approvable_check
  check (not auto_approvable or action not in ('connection.permission','fleet.accept','ci.hosted_identity'));

create function clued_private.ci_hosted_resource_ok_v1(p_resource text) returns boolean
language sql immutable set search_path='' as $$
  select p_resource is not null and p_resource ~
    '^ci-hosted:[1-9][0-9]{0,14}/clued-admission/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
$$;
revoke all on function clued_private.ci_hosted_resource_ok_v1(text) from public,anon,authenticated,service_role,clued_worker_gateway;

alter table clued_private.owner_requests_v1 add constraint owner_requests_v1_ci_hosted_identity_check
  check (action<>'ci.hosted_identity' or (cardinality(resources)=1 and clued_private.ci_hosted_resource_ok_v1(resources[1])));
alter table clued_private.owner_grants_v1 add constraint owner_grants_v1_ci_hosted_identity_check
  check (action<>'ci.hosted_identity' or (cardinality(resources)=1 and clued_private.ci_hosted_resource_ok_v1(resources[1])
    and max_uses is not distinct from 1 and grantee_binding_id is not null and request_id is not null
    and auto_approve_id is null and expires_at<=granted_at+interval '24 hours'));

-- 2. Request and approval surfaces ------------------------------------------------

do $patch$
declare x record; body text;
begin
  for x in select * from (values
    ('public.clued_owner_request_v1(text,jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$r$),
    ('public.clued_owner_request_bundle_v1(text,jsonb)',
     $a$'connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept'$a$,
     $r$'connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity'$r$),
    ('public.clued_owner_request_view_v1(jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept')$a$,
     $r$v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept')$a$,
     $r$p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$r$)
  ) v(sig,anchor,replacement) loop
    body:=pg_get_functiondef(x.sig::regprocedure);
    if (length(body)-length(replace(body,x.anchor,'')))<>length(x.anchor) then
      raise exception 'ci_hosted_identity_patch_anchor_mismatch: % [%]',x.sig,x.anchor; end if;
    execute replace(body,x.anchor,x.replacement);
  end loop;
end $patch$;

-- 3. The registration row ----------------------------------------------------------

create table clued_private.ci_hosted_identity_v1 (
  repository_id bigint primary key check (repository_id>0),
  environment text not null check (environment='clued-admission'),
  user_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null references public.clued_projects(id),
  repository_name text not null check (repository_name ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  anchor_binding_id uuid not null references public.clued_agent_bindings(id),
  grant_id uuid not null unique references clued_private.owner_grants_v1(id),
  receipt_id uuid not null unique references public.clued_audit_receipts(id),
  registered_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp()
);
alter table clued_private.ci_hosted_identity_v1 enable row level security;
revoke all on clued_private.ci_hosted_identity_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 4. The approval writes the row ---------------------------------------------------

-- Runs inside clued_owner_grant_v1's transaction after the grant row is
-- written. Any failure rolls the grant back with it.
create function clued_private.ci_hosted_identity_apply_v1(p_owner uuid,p_grant_id uuid)
returns void language plpgsql volatile security definer set search_path='' as $$
declare g clued_private.owner_grants_v1%rowtype; v_parts text[]; v_repo bigint; v_binding uuid;
  v_project uuid; v_name text; v_receipt uuid;
begin
  select * into g from clued_private.owner_grants_v1 where id=p_grant_id and user_id=p_owner for update;
  if not found or g.action<>'ci.hosted_identity' or g.request_id is null or g.token_id is null
      or g.auto_approve_id is not null or cardinality(g.resources)<>1 or g.uses<>0
      or not clued_private.ci_hosted_resource_ok_v1(g.resources[1]) then
    raise exception 'owner_grant_choice_invalid' using errcode='22023'; end if;
  v_parts:=string_to_array(substr(g.resources[1],char_length('ci-hosted:')+1),'/');
  v_repo:=v_parts[1]::bigint; v_binding:=v_parts[3]::uuid;
  if g.grantee_binding_id is distinct from v_binding
      or not exists(select 1 from clued_private.owner_requests_v1 r where r.id=g.request_id and r.user_id=p_owner
        and r.binding_id=v_binding and r.action='ci.hosted_identity' and r.resources=g.resources)
      or not exists(select 1 from public.clued_agent_bindings b where b.id=v_binding and b.user_id=p_owner and b.revoked_at is null)
      or not clued_private.ci_train_executor_binding_v1(p_owner,v_binding) then
    raise exception 'ci_hosted_identity_request_invalid' using errcode='55000'; end if;
  select q.project_id,q.repository_name into v_project,v_name from clued_private.ci_quota_counters_v1 q
    where q.user_id=p_owner and q.repository_id=v_repo and q.row_kind='repo_registration';
  if not found then raise exception 'ci_hosted_identity_request_invalid' using errcode='55000'; end if;
  update clued_private.owner_grants_v1 set uses=uses+1 where id=g.id;
  insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(p_owner,v_binding,'global','owner_grant_use','owner_grant',g.id::text,1,
    jsonb_build_object('receipt_kind','OWNER_GRANT_USED','grant_id',g.id,'action','ci.hosted_identity',
      'resources',to_jsonb(g.resources),'door','ci-hosted-identity','use',1,'max_uses',g.max_uses,
      'used_by','owner_approval','request_id',g.request_id))
  returning id into v_receipt;
  insert into clued_private.ci_hosted_identity_v1(repository_id,environment,user_id,project_id,repository_name,
    anchor_binding_id,grant_id,receipt_id,registered_at)
  values(v_repo,'clued-admission',p_owner,v_project,v_name,v_binding,g.id,v_receipt,g.granted_at)
  on conflict (repository_id) do update set user_id=excluded.user_id,project_id=excluded.project_id,
    repository_name=excluded.repository_name,anchor_binding_id=excluded.anchor_binding_id,grant_id=excluded.grant_id,
    receipt_id=excluded.receipt_id,registered_at=excluded.registered_at,recorded_at=clock_timestamp();
end $$;

do $patch$
declare body text:=pg_get_functiondef('public.clued_owner_grant_v1(jsonb)'::regprocedure);
  anchor text:=$a$    if v_grant.action='fleet.accept' then
      perform clued_private.fleet_accept_apply_v1(v_owner,v_grant.id);
    end if;$a$;
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_hosted_identity_patch_anchor_mismatch: clued_owner_grant_v1'; end if;
  execute replace(body,anchor,anchor||$r$
    if v_grant.action='ci.hosted_identity' then
      perform clued_private.ci_hosted_identity_apply_v1(v_owner,v_grant.id);
    end if;$r$);
end $patch$;

-- 5. The door ------------------------------------------------------------------------

create function public.clued_ci_hosted_rpc_v1(p_claims jsonb,p_rpc text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_now timestamptz:=clock_timestamp(); v_reasons text[]:='{}'; v_missing text[]:='{}';
  v_repo bigint; v_ref text; v_name text; v_owner uuid; v_registered boolean:=false;
  v_id clued_private.ci_hosted_identity_v1%rowtype; v_anchor public.clued_agent_bindings;
  v_registrations integer; v_connections integer; v_resource text; v_req clued_private.owner_requests_v1%rowtype;
  v_old timestamptz; v_new timestamptz; v_version bigint; v_proof text; v_result jsonb;
begin
  if jsonb_typeof(p_claims) is distinct from 'object' or jsonb_typeof(p_input) is distinct from 'object' then
    return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_REQUEST',
      'reasons',jsonb_build_array('request_shape')); end if;
  if p_rpc is null or p_rpc not in ('clued_owner_grant_admission_door_v1','clued_owner_grant_door_consume_v1',
      'clued_work_claim_adopt_v1','clued_work_claims_active_v1','clued_work_merge_slot_holders_v1',
      'clued_work_merge_slot_return_v1','clued_work_merge_slot_touch_v1','clued_work_verify_v1') then
    return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_RPC',
      'reasons',jsonb_build_array('rpc_not_listed')); end if;
  v_ref:=p_claims->>'job_workflow_ref';
  -- The claims: every mismatch is listed at once.
  if coalesce(p_claims->>'repository_id','') !~ '^[1-9][0-9]{0,14}$' then
    v_reasons:=array_append(v_reasons,'repository_id_invalid');
  else v_repo:=(p_claims->>'repository_id')::bigint; end if;
  if p_claims->>'environment' is distinct from 'clued-admission' then
    v_reasons:=array_append(v_reasons,'environment_mismatch'); end if;
  if v_repo is not null then
    select * into v_id from clued_private.ci_hosted_identity_v1 i where i.repository_id=v_repo;
    if found then
      select * into v_anchor from public.clued_agent_bindings b
        where b.id=v_id.anchor_binding_id and b.user_id=v_id.user_id and b.revoked_at is null;
      v_registered:=found;
    end if;
    if v_registered then v_name:=v_id.repository_name; v_owner:=v_id.user_id;
    else
      -- Not registered, or the anchor is gone: what a registration needs, every missing piece at once.
      select count(*),min(q.repository_name),(array_agg(q.user_id))[1] into v_registrations,v_name,v_owner
        from clued_private.ci_quota_counters_v1 q where q.repository_id=v_repo and q.row_kind='repo_registration';
      if v_registrations=0 then v_missing:=array_append(v_missing,'repository_not_registered');
      elsif v_registrations>1 then v_missing:=array_append(v_missing,'repository_registration_ambiguous'); v_name:=null;
      else
        select count(*) into v_connections from public.clued_agent_bindings b
          where b.user_id=v_owner and b.revoked_at is null and clued_private.ci_train_executor_binding_v1(b.user_id,b.id);
        if v_connections=0 then v_missing:=array_append(v_missing,'admission_connection_missing');
        elsif v_connections>1 then v_missing:=array_append(v_missing,'admission_connection_ambiguous'); end if;
      end if;
    end if;
  end if;
  if v_ref is null
      or v_ref !~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml@refs/heads/main$'
      or (v_name is not null and lower(left(v_ref,char_length(v_name)+19))<>lower(v_name||'/.github/workflows/')) then
    v_reasons:=array_append(v_reasons,'job_workflow_ref_not_main'); end if;
  if cardinality(v_reasons)>0 then
    return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_CLAIMS','reasons',to_jsonb(v_reasons)); end if;
  if not v_registered then
    if cardinality(v_missing)>0 then
      return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_UNREGISTERED',
        'status','hosted_identity_unregistered','missing',to_jsonb(v_missing)); end if;
    perform clued_private.owner_grant_lock_v1(v_owner);
    select * into v_anchor from public.clued_agent_bindings b
      where b.user_id=v_owner and b.revoked_at is null and clued_private.ci_train_executor_binding_v1(b.user_id,b.id);
    if not found then
      return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_UNREGISTERED',
        'status','hosted_identity_unregistered','missing',jsonb_build_array('admission_connection_missing')); end if;
    v_resource:='ci-hosted:'||v_repo::text||'/clued-admission/'||v_anchor.id::text;
    -- The Owner's no is final for this connection: it is never asked again.
    select * into v_req from clued_private.owner_requests_v1 r
      where r.user_id=v_owner and r.binding_id=v_anchor.id and r.action='ci.hosted_identity' and r.resources=array[v_resource]
      order by r.created_at desc,r.id desc limit 1;
    if found and v_req.status='rejected' then
      return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_UNREGISTERED',
        'status','hosted_identity_unregistered','missing',jsonb_build_array('owner_rejected')); end if;
    v_req:=clued_private.owner_grant_door_request_v1(v_anchor,'ci.hosted_identity',array[v_resource]);
    return jsonb_build_object('hosted_identity','refused','error_code','HOSTED_IDENTITY_UNREGISTERED',
      'status','hosted_identity_unregistered','missing','[]'::jsonb,'request_id',v_req.id,
      'confirm_path','/confirm/'||v_req.id::text,'expires_at',v_req.expires_at);
  end if;
  -- Registered. Extend the anchor's headless authorization when less than half of 30 days is left. The writer
  -- lock is the one clued_private.binding_expiry_sweep_v1 takes, so the sweep either sees the new time or has
  -- already revoked the connection; the condition is in the UPDATE, so two calls extend once.
  select a.expires_at into v_old from clued_private.authorizations_v12 a
    where a.binding_id=v_anchor.id and a.issuance='headless' and a.revoked_at is null;
  if found and v_old<v_now+interval '15 days' then
    perform clued_private.authorization_writer_guard_v2(v_id.user_id);
    update clued_private.authorizations_v12 a set expires_at=clock_timestamp()+interval '30 days',version=a.version+1
      where a.binding_id=v_anchor.id and a.issuance='headless' and a.revoked_at is null
        and a.expires_at<clock_timestamp()+interval '15 days'
        and exists(select 1 from public.clued_agent_bindings b where b.id=a.binding_id and b.revoked_at is null)
      returning a.expires_at,a.version into v_new,v_version;
    if found then
      insert into clued_private.authorization_audit_v12(owner_id,binding_id,request_id,operation,version,selected)
      values(v_id.user_id,v_anchor.id,null,'hosted_identity_extend',v_version,
        jsonb_build_object('from',v_old,'to',v_new,'repository_id',v_repo,'run_id',p_claims->>'run_id','job_workflow_ref',v_ref));
    end if;
  end if;
  v_proof:=clued_private.credential_internal_proof_v1(v_anchor.token_hash);
  v_result:=case p_rpc
    when 'clued_owner_grant_admission_door_v1' then public.clued_owner_grant_admission_door_v1(v_proof,p_input)
    when 'clued_owner_grant_door_consume_v1' then public.clued_owner_grant_door_consume_v1(v_proof,p_input)
    when 'clued_work_claim_adopt_v1' then public.clued_work_claim_adopt_v1(v_proof,p_input)
    when 'clued_work_claims_active_v1' then public.clued_work_claims_active_v1(v_proof,p_input)
    when 'clued_work_merge_slot_holders_v1' then public.clued_work_merge_slot_holders_v1(v_proof,p_input)
    when 'clued_work_merge_slot_return_v1' then public.clued_work_merge_slot_return_v1(v_proof,p_input)
    when 'clued_work_merge_slot_touch_v1' then public.clued_work_merge_slot_touch_v1(v_proof,p_input)
    else public.clued_work_verify_v1(v_proof,p_input) end;
  return jsonb_build_object('hosted_identity','ok','result',v_result,'anchor_binding_id',v_anchor.id,'extended_to',v_new);
end $$;

revoke all on function clued_private.ci_hosted_identity_apply_v1(uuid,uuid)
  from public,anon,authenticated,service_role,clued_worker_gateway;
revoke all on function public.clued_ci_hosted_rpc_v1(jsonb,text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
grant execute on function public.clued_ci_hosted_rpc_v1(jsonb,text,jsonb) to clued_worker_gateway;

notify pgrst,'reload schema';
