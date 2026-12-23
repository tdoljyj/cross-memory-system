-- Script identity: a script's P-256 public key registered under its anchor connection (Task 7a226a65;
-- PLAN-7a226a65-auto-credential-20261211 §4 block A).
--
-- A local script (clued-lease) holds a non-exportable P-256 key and no bearer token. Its public key is
-- registered under the connection that calls the registration tool (the anchor). The serving Worker
-- verifies each signed request against the registered key and hands it to
-- public.clued_script_identity_rpc_v1 through the Worker gateway login; the database then acts as the
-- anchor connection, for the five work-claim RPCs only.
--
-- 1. Registry: resource kind script-key, action script.identity at its own door script-identity, risk
--    high, auto approvable (the auto check excludes only connection.permission and ci.hosted_identity).
--    One resource, script-key:<anchor connection id>/<RFC 7638 thumbprint>; a grant is once, 24 hours,
--    to the anchor only (table checks). Auto-approved grants are allowed (as fleet.accept, 20261207010000).
-- 2. Request and approval surfaces: door only, exact and once on the page (as ci.hosted_identity).
-- 3. clued_private.script_identity_v1: one row per anchor connection; a new registration replaces it.
-- 4. clued_private.script_identity_apply_v1: marks the grant used, writes the use receipt (used_by
--    owner_auto_approve or owner_approval) and the row. clued_owner_grant_v1 calls it after a page
--    approval; the registration tool calls it in its own call when the Owner's auto approval grants it.
-- 5. public.clued_script_identity_register_v1(p_token_hash,p_input): the MCP tool
--    clued_script_identity_register (also reached through clued_oauth_call). Input problems are answered,
--    every one at once, as {status:'rejected',error_code:'SCRIPT_IDENTITY_INPUT',reasons}.
-- 6. public.clued_script_identity_trust_v1(p_anchor,p_thumbprint): the registered public key, for the
--    Worker to verify the signature with.
-- 7. public.clued_script_identity_rpc_v1(p_anchor,p_thumbprint,p_rpc,p_input): identity problems are
--    answered, not raised, as {script_identity:'refused',error_code:'SCRIPT_IDENTITY_*',reasons} with
--    every reason at once; nothing ran. Otherwise the named RPC runs as the anchor through an internal
--    proof and its answer is returned in {script_identity:'ok',result}. An error of the inner RPC is
--    raised as it is. The anchor is not extended: an OAuth connection keeps the life the Owner chose.
--
-- Anchored patches: each replaces one piece of text and fails unless the anchor occurs exactly once.
--
-- The first file's transaction consumes the release door before this body runs; with no live grant the
-- door opens a pending migration.production request in that same transaction, suspending the deferred
-- owner_notify_wake_v1 trigger events on owner_requests_v1. The ALTER TABLEs below are then refused
-- with "cannot ALTER TABLE ... because it has pending trigger events", so fire any suspended events
-- first — the same statement the release workflow applies around the body (task 860d31b8).

set constraints all immediate;

-- 1. Registry -----------------------------------------------------------------

insert into clued_private.work_claim_resource_kinds(kind,doors,note) values
  ('script-key',array['script-identity'],
   'script-key:<anchor connection id>/<64 hex RFC 7638 thumbprint>; a local script signing with this key acts as that connection for work claims');
insert into clued_private.owner_grant_actions(action,doors,title,risk,auto_approvable,owner_why,if_approved,if_ignored) values
  ('script.identity',array['script-identity'],
   '登记脚本身份：本机脚本凭范围里这把公钥对应的私钥签名，以这条连接的身份续期、释放、接手自己的认领。只需确认一次。拒绝即不登记，脚本仍不能自己续期',
   'high',true,
   '登记脚本公钥等于让本机脚本以这条连接的身份调用认领入口，属于高风险权限',
   '本机脚本凭这把钥匙以这条连接的身份认领、续期、释放、接手和核验认领，不能做别的事',
   '不登记，脚本不能自己续期认领；请求过期后要重新发起');

create function clued_private.script_key_resource_ok_v1(p_resource text) returns boolean
language sql immutable set search_path='' as $$
  select p_resource is not null and p_resource ~
    '^script-key:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{64}$'
$$;
revoke all on function clued_private.script_key_resource_ok_v1(text) from public,anon,authenticated,service_role,clued_worker_gateway;

-- RFC 7638 thumbprint of a P-256 public JWK with exactly kty, crv, x and y; null when it is anything else.
-- x and y are 32 bytes in unpadded base64url: 43 characters, the last carrying 2 zero bits.
create function clued_private.script_identity_thumbprint_v1(p_jwk jsonb) returns text
language sql immutable set search_path='' as $$
  select case when jsonb_typeof(p_jwk)='object'
      and (select array_agg(k order by k collate "C") from jsonb_object_keys(p_jwk) k)=array['crv','kty','x','y']
      and jsonb_typeof(p_jwk->'kty')='string' and jsonb_typeof(p_jwk->'crv')='string'
      and jsonb_typeof(p_jwk->'x')='string' and jsonb_typeof(p_jwk->'y')='string'
      and p_jwk->>'kty'='EC' and p_jwk->>'crv'='P-256'
      and p_jwk->>'x' ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$' and p_jwk->>'y' ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'
    then encode(extensions.digest(convert_to(
      '{"crv":"P-256","kty":"EC","x":"'||(p_jwk->>'x')||'","y":"'||(p_jwk->>'y')||'"}','UTF8'),'sha256'),'hex') end
$$;
revoke all on function clued_private.script_identity_thumbprint_v1(jsonb) from public,anon,authenticated,service_role,clued_worker_gateway;

alter table clued_private.owner_requests_v1 add constraint owner_requests_v1_script_identity_check
  check (action<>'script.identity' or (cardinality(resources)=1 and clued_private.script_key_resource_ok_v1(resources[1])));
alter table clued_private.owner_grants_v1 add constraint owner_grants_v1_script_identity_check
  check (action<>'script.identity' or (cardinality(resources)=1 and clued_private.script_key_resource_ok_v1(resources[1])
    and max_uses is not distinct from 1 and grantee_binding_id is not null and request_id is not null
    and expires_at<=granted_at+interval '24 hours'));

-- 2. Request and approval surfaces ------------------------------------------------

do $patch$
declare x record; body text;
begin
  for x in select * from (values
    ('public.clued_owner_request_v1(text,jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$r$),
    ('public.clued_owner_request_bundle_v1(text,jsonb)',
     $a$'connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity'$a$,
     $r$'connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity'$r$),
    ('public.clued_owner_request_view_v1(jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$a$,
     $r$in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$a$,
     $r$v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$r$),
    ('public.clued_owner_grant_confirmation_issue_v1(jsonb)',
     $a$p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity')$a$,
     $r$p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity')$r$)
  ) v(sig,anchor,replacement) loop
    body:=pg_get_functiondef(x.sig::regprocedure);
    if (length(body)-length(replace(body,x.anchor,'')))<>length(x.anchor) then
      raise exception 'script_identity_patch_anchor_mismatch: % [%]',x.sig,x.anchor; end if;
    execute replace(body,x.anchor,x.replacement);
  end loop;
end $patch$;

-- 3. The registration row ----------------------------------------------------------

create table clued_private.script_identity_v1 (
  anchor_binding_id uuid primary key references public.clued_agent_bindings(id),
  user_id uuid not null references auth.users(id) on delete cascade,
  public_jwk jsonb not null check (clued_private.script_identity_thumbprint_v1(public_jwk) is not null),
  thumbprint text not null check (thumbprint ~ '^[0-9a-f]{64}$'),
  scopes text[] not null check (cardinality(scopes) between 1 and 20),
  grant_id uuid not null unique references clued_private.owner_grants_v1(id),
  receipt_id uuid not null unique references public.clued_audit_receipts(id),
  registered_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp(),
  check (thumbprint=clued_private.script_identity_thumbprint_v1(public_jwk))
);
alter table clued_private.script_identity_v1 enable row level security;
revoke all on clued_private.script_identity_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 4. The approval writes the row ---------------------------------------------------

-- Runs in the approving transaction after the grant row is written (clued_owner_grant_v1 for a page
-- approval, clued_script_identity_register_v1 for an auto approval). Any failure rolls the grant back.
-- The key and scopes are the request's subject, written by the registration tool.
create function clued_private.script_identity_apply_v1(p_owner uuid,p_grant_id uuid)
returns void language plpgsql volatile security definer set search_path='' as $$
declare g clued_private.owner_grants_v1%rowtype; r clued_private.owner_requests_v1%rowtype;
  v_anchor uuid; v_print text; v_scopes text[]; v_receipt uuid;
begin
  select * into g from clued_private.owner_grants_v1 where id=p_grant_id and user_id=p_owner for update;
  if not found or g.action<>'script.identity' or g.request_id is null or (g.token_id is null)=(g.auto_approve_id is null)
      or cardinality(g.resources)<>1 or g.uses<>0 or not clued_private.script_key_resource_ok_v1(g.resources[1]) then
    raise exception 'owner_grant_choice_invalid' using errcode='22023'; end if;
  v_anchor:=split_part(substr(g.resources[1],char_length('script-key:')+1),'/',1)::uuid;
  v_print:=split_part(substr(g.resources[1],char_length('script-key:')+1),'/',2);
  select * into r from clued_private.owner_requests_v1 x where x.id=g.request_id and x.user_id=p_owner
    and x.binding_id=v_anchor and x.action='script.identity' and x.resources=g.resources;
  if found and jsonb_typeof(r.subject->'scopes')='array' then
    select array_agg(s order by s collate "C") into v_scopes
      from (select distinct s from jsonb_array_elements_text(r.subject->'scopes') s) d;
  end if;
  if g.grantee_binding_id is distinct from v_anchor or r.id is null
      or not exists(select 1 from public.clued_agent_bindings b where b.id=v_anchor and b.user_id=p_owner and b.revoked_at is null)
      or clued_private.script_identity_thumbprint_v1(r.subject->'public_jwk') is distinct from v_print
      or v_scopes is null or cardinality(v_scopes) not between 1 and 20
      or cardinality(v_scopes)<>jsonb_array_length(r.subject->'scopes')
      or exists(select 1 from unnest(v_scopes) s where s !~ '^(global|project:[0-9a-f-]{36})$') then
    raise exception 'script_identity_request_invalid' using errcode='55000'; end if;
  update clued_private.owner_grants_v1 set uses=uses+1 where id=g.id;
  insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(p_owner,v_anchor,'global','owner_grant_use','owner_grant',g.id::text,1,
    jsonb_build_object('receipt_kind','OWNER_GRANT_USED','grant_id',g.id,'action','script.identity',
      'resources',to_jsonb(g.resources),'door','script-identity','use',1,'max_uses',g.max_uses,
      'used_by',case when g.auto_approve_id is null then 'owner_approval' else 'owner_auto_approve' end,
      'request_id',g.request_id))
  returning id into v_receipt;
  insert into clued_private.script_identity_v1(anchor_binding_id,user_id,public_jwk,thumbprint,scopes,grant_id,receipt_id,registered_at)
  values(v_anchor,p_owner,jsonb_build_object('kty','EC','crv','P-256','x',r.subject->'public_jwk'->>'x','y',r.subject->'public_jwk'->>'y'),
    v_print,v_scopes,g.id,v_receipt,g.granted_at)
  on conflict (anchor_binding_id) do update set user_id=excluded.user_id,public_jwk=excluded.public_jwk,
    thumbprint=excluded.thumbprint,scopes=excluded.scopes,grant_id=excluded.grant_id,receipt_id=excluded.receipt_id,
    registered_at=excluded.registered_at,recorded_at=clock_timestamp();
end $$;
revoke all on function clued_private.script_identity_apply_v1(uuid,uuid)
  from public,anon,authenticated,service_role,clued_worker_gateway;

do $patch$
declare body text:=pg_get_functiondef('public.clued_owner_grant_v1(jsonb)'::regprocedure);
  anchor text:=$a$    if v_grant.action='ci.hosted_identity' then
      perform clued_private.ci_hosted_identity_apply_v1(v_owner,v_grant.id);
    end if;$a$;
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'script_identity_patch_anchor_mismatch: clued_owner_grant_v1'; end if;
  execute replace(body,anchor,anchor||$r$
    if v_grant.action='script.identity' then
      perform clued_private.script_identity_apply_v1(v_owner,v_grant.id);
    end if;$r$);
end $patch$;

-- 5. Registration ---------------------------------------------------------------------

create function public.clued_script_identity_register_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_anchor public.clued_agent_bindings; v_reasons text[]:='{}'; v_refused text[]:='{}';
  v_jwk jsonb; v_print text; v_scopes text[]; v_scope text; v_resource text;
  v_row clued_private.script_identity_v1%rowtype; v_req clued_private.owner_requests_v1%rowtype; v_used text;
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  v_anchor:=clued_private.resolve_binding(p_token_hash,'context:write','global');
  if jsonb_typeof(p_input) is distinct from 'object' then
    return jsonb_build_object('status','rejected','error_code','SCRIPT_IDENTITY_INPUT','reasons',jsonb_build_array('request_shape')); end if;
  if exists(select 1 from jsonb_object_keys(p_input) k where k not in ('public_jwk','scopes')) then
    v_reasons:=array_append(v_reasons,'unknown_field'); end if;
  v_jwk:=p_input->'public_jwk';
  if jsonb_typeof(v_jwk)='object' and v_jwk ? 'd' then v_reasons:=array_append(v_reasons,'jwk_private_key');
  else
    v_print:=clued_private.script_identity_thumbprint_v1(v_jwk);
    if v_print is null then v_reasons:=array_append(v_reasons,'jwk_invalid'); end if;
  end if;
  if jsonb_typeof(p_input->'scopes') is distinct from 'array' or jsonb_array_length(p_input->'scopes') not between 1 and 20
      or exists(select 1 from jsonb_array_elements(p_input->'scopes') e
        where jsonb_typeof(e)<>'string' or e#>>'{}' !~ '^(global|project:[0-9a-f-]{36})$')
      or (select count(distinct e) from jsonb_array_elements(p_input->'scopes') e)<>jsonb_array_length(p_input->'scopes') then
    v_reasons:=array_append(v_reasons,'scope_invalid');
  else
    select array_agg(s order by s collate "C") into v_scopes from jsonb_array_elements_text(p_input->'scopes') s;
    -- The anchor must itself reach every scope it hands the script.
    foreach v_scope in array v_scopes loop
      begin
        perform clued_private.resolve_binding(p_token_hash,'context:write',v_scope);
      exception when insufficient_privilege or invalid_authorization_specification then
        v_refused:=array_append(v_refused,v_scope);
      end;
    end loop;
    if cardinality(v_refused)>0 then v_reasons:=array_append(v_reasons,'scope_not_authorized'); end if;
  end if;
  if cardinality(v_reasons)>0 then
    return jsonb_build_object('status','rejected','error_code','SCRIPT_IDENTITY_INPUT','reasons',to_jsonb(v_reasons))
      ||case when cardinality(v_refused)>0 then jsonb_build_object('refused_scopes',to_jsonb(v_refused)) else '{}'::jsonb end;
  end if;
  perform clued_private.owner_grant_lock_v1(v_anchor.user_id);
  select * into v_row from clued_private.script_identity_v1 where anchor_binding_id=v_anchor.id;
  if found and v_row.thumbprint=v_print and v_row.scopes=v_scopes then
    return jsonb_build_object('status','registered','replayed',true,'anchor_binding_id',v_anchor.id,'thumbprint',v_print,
      'scopes',to_jsonb(v_scopes),'grant_id',v_row.grant_id,'receipt_id',v_row.receipt_id,
      'used_by',(select a.metadata->>'used_by' from public.clued_audit_receipts a where a.id=v_row.receipt_id));
  end if;
  v_resource:='script-key:'||v_anchor.id::text||'/'||v_print;
  v_req:=clued_private.owner_grant_door_request_v1(v_anchor,'script.identity',array[v_resource]);
  update clued_private.owner_requests_v1 set subject=jsonb_build_object(
      'public_jwk',jsonb_build_object('kty','EC','crv','P-256','x',v_jwk->>'x','y',v_jwk->>'y'),'scopes',to_jsonb(v_scopes))
    where id=v_req.id and status='pending' returning * into v_req;
  v_req:=clued_private.owner_auto_approve_request_v1(v_req);
  if v_req.status='approved_once' and v_req.grant_id is not null
      and exists(select 1 from clued_private.owner_grants_v1 x
        where x.id=v_req.grant_id and x.auto_approve_id is not null and x.uses=0) then
    perform clued_private.script_identity_apply_v1(v_anchor.user_id,v_req.grant_id);
  end if;
  select * into v_row from clued_private.script_identity_v1 where anchor_binding_id=v_anchor.id;
  if found and v_row.grant_id=v_req.grant_id then
    select a.metadata->>'used_by' into v_used from public.clued_audit_receipts a where a.id=v_row.receipt_id;
    return jsonb_build_object('status','registered','anchor_binding_id',v_anchor.id,'thumbprint',v_print,
      'scopes',to_jsonb(v_scopes),'grant_id',v_row.grant_id,'receipt_id',v_row.receipt_id,'used_by',v_used);
  end if;
  return jsonb_build_object('status','pending','request_id',v_req.id,'confirm_path','/confirm/'||v_req.id::text,
    'expires_at',v_req.expires_at);
end $$;

-- 6. The Worker's key lookup -----------------------------------------------------------

create function public.clued_script_identity_trust_v1(p_anchor uuid,p_thumbprint text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_row clued_private.script_identity_v1%rowtype;
begin
  select * into v_row from clued_private.script_identity_v1 where anchor_binding_id=p_anchor and thumbprint=p_thumbprint;
  if not found then
    return jsonb_build_object('script_identity','refused','error_code','SCRIPT_IDENTITY_NOT_REGISTERED',
      'reasons',jsonb_build_array('key_not_registered')); end if;
  return jsonb_build_object('script_identity','ok','public_jwk',v_row.public_jwk);
end $$;

-- 7. The door ------------------------------------------------------------------------

create function public.clued_script_identity_rpc_v1(p_anchor uuid,p_thumbprint text,p_rpc text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_reasons text[]:='{}'; v_row clued_private.script_identity_v1%rowtype; v_registered boolean;
  v_anchor public.clued_agent_bindings; v_scope text; v_scope_ok boolean; v_proof text; v_result jsonb; v_sqlstate text;
begin
  if jsonb_typeof(p_input) is distinct from 'object' then
    return jsonb_build_object('script_identity','refused','error_code','SCRIPT_IDENTITY_REQUEST',
      'reasons',jsonb_build_array('request_shape')); end if;
  select * into v_row from clued_private.script_identity_v1 where anchor_binding_id=p_anchor and thumbprint=p_thumbprint;
  v_registered:=found;
  if not v_registered then v_reasons:=array_append(v_reasons,'key_not_registered'); end if;
  if p_rpc is null or p_rpc not in ('clued_work_claim_v1','clued_work_renew_v1','clued_work_release_v1',
      'clued_work_takeover_v1','clued_work_verify_v1') then
    v_reasons:=array_append(v_reasons,'rpc_not_listed'); end if;
  v_scope:=coalesce(p_input->>'scope','global');
  v_scope_ok:=v_scope ~ '^(global|project:[0-9a-f-]{36})$';
  if not v_scope_ok then v_reasons:=array_append(v_reasons,'scope_invalid');
  elsif v_registered and not (v_scope=any(v_row.scopes)) then
    v_reasons:=array_append(v_reasons,'scope_not_registered'); v_scope_ok:=false; end if;
  if v_registered then
    select * into v_anchor from public.clued_agent_bindings b where b.id=p_anchor and b.user_id=v_row.user_id;
    if v_anchor.id is null or v_anchor.revoked_at is not null then v_reasons:=array_append(v_reasons,'anchor_revoked');
    elsif v_scope_ok then
      v_proof:=clued_private.credential_internal_proof_v1(v_anchor.token_hash);
      begin
        perform clued_private.resolve_binding(v_proof,
          case when p_rpc='clued_work_verify_v1' then 'context:read' else 'context:write' end,v_scope);
      -- Any error here is a refusal reason, not an abort: the reasons gathered so far are reported in full.
      -- An unexpected code is kept as sqlstate so it can be told apart from a plain permission refusal.
      exception when others then
        v_reasons:=array_append(v_reasons,'anchor_not_authorized');
        if sqlstate not in ('42501','28000') then v_sqlstate:=sqlstate; end if;
      end;
    end if;
  end if;
  if cardinality(v_reasons)>0 then
    return jsonb_build_object('script_identity','refused',
      'error_code',case when 'key_not_registered'=any(v_reasons) then 'SCRIPT_IDENTITY_NOT_REGISTERED' else 'SCRIPT_IDENTITY_REFUSED' end,
      'reasons',to_jsonb(v_reasons))
      ||case when v_sqlstate is null then '{}'::jsonb else jsonb_build_object('sqlstate',v_sqlstate) end; end if;
  -- The RPC acts on the scope the door checked. Several RPCs resolve a missing scope from the Task itself
  -- (resolve_pr_claim, carry_main_merge), which would reach scopes this key was never registered for.
  p_input:=p_input||jsonb_build_object('scope',v_scope);
  v_result:=case p_rpc
    when 'clued_work_claim_v1' then public.clued_work_claim_v1(v_proof,p_input)
    when 'clued_work_renew_v1' then public.clued_work_renew_v1(v_proof,p_input)
    when 'clued_work_release_v1' then public.clued_work_release_v1(v_proof,p_input)
    when 'clued_work_takeover_v1' then public.clued_work_takeover_v1(v_proof,p_input)
    else public.clued_work_verify_v1(v_proof,p_input) end;
  return jsonb_build_object('script_identity','ok','result',v_result,'anchor_binding_id',v_anchor.id);
end $$;

-- 8. Delegated OAuth reaches the registration tool as a clued_bnd_ token does ------------

do $patch$
declare body text:=pg_get_functiondef('public.clued_oauth_call(text,jsonb)'::regprocedure);
  anchor text:=$a$    when 'clued_agent_inbox_summary' then return public.clued_agent_inbox_summary_v1(v_binding.token_hash,v_input);$a$;
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'script_identity_patch_anchor_mismatch: clued_oauth_call'; end if;
  execute replace(body,anchor,anchor||$r$
    when 'clued_script_identity_register' then return public.clued_script_identity_register_v1(v_binding.token_hash,v_input);$r$);
end $patch$;

revoke all on function public.clued_script_identity_register_v1(text,jsonb),
  public.clued_script_identity_trust_v1(uuid,text),
  public.clued_script_identity_rpc_v1(uuid,text,text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
grant execute on function public.clued_script_identity_register_v1(text,jsonb),
  public.clued_script_identity_trust_v1(uuid,text),
  public.clued_script_identity_rpc_v1(uuid,text,text,jsonb) to clued_worker_gateway;

notify pgrst,'reload schema';
