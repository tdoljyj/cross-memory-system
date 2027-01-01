-- M2 qualification issuance (Decision d1db5699-2352-4632-b487-7e22bdc8e0b3@1):
-- register the high-risk Owner action, constrain the grant shape at the
-- database level, and add the actor-free single-transaction issuer plus a
-- read-only validator. Mirrors 20261008152103_model_domain_atomic_bootstrap
-- (lock order, exact single-use Native grant, three M1 records, postconditions)
-- and scripts/model-program/issue_m2_domain_authority.py artifact set
-- (experiment profile / domain-authority receipt / data permission) with the
-- pins of adopted decision d256f10a-c5f7-4957-b1bf-9bd7462c1222@1.
-- No model call, no question generation, no training, no DataGate, no
-- production effect; every artifact is NON_PRODUCTION qualification only.

-- 1. Registry -------------------------------------------------------------------------

insert into whimwren_private.owner_grant_actions(action,doors,title,risk,owner_why,if_approved,if_ignored) values
 ('model.m2_qualification.issue',array['model-domain-m2'],
  '一次创建 M2 资格实验授权 Profile、域权威回执与数据许可三件工件：固定四候选基线、真实 Native 确认；不授权训练/选型/生产/DataGate',
  'high',
  '签发 M2 资格域权威属于高风险权限，只能由 Owner 决定',
  '一次创建所列三件非生产资格工件；窗口至多 1 小时、单连接、单 Task、单次使用',
  '不创建任何工件，M2 资格工作等待；请求过期后要重新发起');

-- 2. Shape guards (review M3): only the pinned adopted decision is the resource;
-- grants for this action stay single-binding, single-task, <=1h, one use, so no
-- page path (default once, custom 7-day duration, any-agent grantee) can produce
-- a wider grant than the issuer accepts.

-- The migrate transaction consumes the release door before this body runs; with no
-- live grant the door opens a pending migration.production request in that same
-- transaction, suspending the deferred owner_notify_wake_v1 trigger events on
-- owner_requests_v1. The ALTER TABLEs below are then refused with "cannot ALTER
-- TABLE ... because it has pending trigger events", so fire any suspended events
-- first — the same statement 20261212000000_script_identity_v1.sql applies (task 860d31b8).
set constraints all immediate;

alter table whimwren_private.owner_requests_v1 add constraint owner_requests_v1_m2_issue_check
  check (action<>'model.m2_qualification.issue' or (cardinality(resources)=1
    and resources[1]='record:d256f10a-c5f7-4957-b1bf-9bd7462c1222@1'
    and task_id is not null));
alter table whimwren_private.owner_grants_v1 add constraint owner_grants_v1_m2_issue_check
  check (action<>'model.m2_qualification.issue' or (cardinality(resources)=1
    and resources[1]='record:d256f10a-c5f7-4957-b1bf-9bd7462c1222@1'
    and max_uses is not distinct from 1 and uses is not null and uses<=1
    and grantee_binding_id is not null and task_id is not null and request_id is not null
    and expires_at<=granted_at+interval '1 hour'));

-- 3. Issuer -----------------------------------------------------------------------------

create or replace function public.whimwren_model_m2_qualification_issue_candidate(
 p_token_hash text,p_input jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $ISSUE$
declare
 s constant text:='project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
 task constant uuid:='1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
 v_action constant text:='model.m2_qualification.issue';
 decision_id constant uuid:='d256f10a-c5f7-4957-b1bf-9bd7462c1222';
 decision_receipt constant text:='c762b6d9-8d4e-46cd-b974-0c75f36294ec';
 pin constant text:='0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3';
 profile_id constant text:='M2-QUALIFICATION-REFERENCE-BASELINE-'||left(pin,12);
 authority_effect constant text:='M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
 domain_authority constant text:='M2_REFERENCE_BASELINE_QUALIFICATION';
 data_scope constant text:='FIXED_DETERMINISTIC_BASELINE_ONLY';
 objective constant text:='M2 qualification of the fixed deterministic reference baseline. No weight learning, training, model selection or tuning, final holdout, protected48, promotion, activation, production deployment or semantic recall is authorized.';
 identity constant jsonb:='{"source":"NATIVE_GRANTEE_AND_M1_RECEIPT_EVENT_ACTOR","identity_not_persisted":true}';
 b public.whimwren_agent_bindings; final_b public.whimwren_agent_bindings; g whimwren_private.owner_grants_v1;
 t whimwren_private.native_confirmation_tokens; nr public.whimwren_audit_receipts;
 own public.whimwren_memories; m public.whimwren_memories; rr public.whimwren_audit_receipts; ev public.whimwren_context_events;
  expected_resources text[]; candidate_resources text[]; ids uuid[]; input jsonb; fields jsonb; consumed jsonb; result jsonb;
 profile_ref jsonb; receipt_ref jsonb; permission_ref jsonb;
 receipt_ids jsonb:='[]'; event_ids jsonb:='[]'; now_at timestamptz; k text; n integer; new_record_id uuid;
 approved_native boolean:=false; key text;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or
    (select array_agg(x order by x) from jsonb_object_keys(p_input) x) is distinct from
      array['fixed_candidate_binding','idempotency_key','permission_record_id','profile_record_id','receipt_record_id']::text[]
 then raise exception 'M2_ISSUE_EXACT_INPUT_REQUIRED' using errcode='22023'; end if;
 if jsonb_typeof(p_input->'fixed_candidate_binding') is distinct from 'object' or
    (select array_agg(x order by x) from jsonb_object_keys(p_input->'fixed_candidate_binding') x) is distinct from
      array['calibrator_revision','candidate_revision_sha256','prompt_revision','schema_revision','scorer_revision','threshold_policy_revision','workflow_revision']::text[]
 then raise exception 'M2_ISSUE_BINDING_KEYS_REQUIRED' using errcode='22023'; end if;
 foreach k in array array['calibrator_revision','candidate_revision_sha256','prompt_revision','schema_revision','scorer_revision','threshold_policy_revision','workflow_revision'] loop
  if jsonb_typeof(p_input->'fixed_candidate_binding'->k) is distinct from 'string'
     or coalesce(p_input->'fixed_candidate_binding'->>k,'')=''
  then raise exception 'M2_ISSUE_BINDING_VALUE_REQUIRED' using errcode='22023'; end if;
 end loop;
 if p_input->'fixed_candidate_binding'->>'candidate_revision_sha256' is distinct from pin
 then raise exception 'M2_ISSUE_CANDIDATE_SHA_NOT_ADOPTED' using errcode='22023'; end if;
 if char_length(p_input->>'idempotency_key') not between 8 and 100
 then raise exception 'M2_ISSUE_IDEMPOTENCY_KEY_REQUIRED' using errcode='22023'; end if;
 ids:='{}';
 foreach k in array array['profile_record_id','receipt_record_id','permission_record_id'] loop
  if jsonb_typeof(p_input->k) is distinct from 'string'
     or coalesce(p_input->>k,'') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then raise exception 'M2_ISSUE_CREATE_ID_REQUIRED' using errcode='22023'; end if;
  ids:=ids||(p_input->>k)::uuid;
 end loop;
 if (select count(distinct x) from unnest(ids) x)<>3
 then raise exception 'M2_ISSUE_DISTINCT_TARGETS_REQUIRED' using errcode='22023'; end if;
 b:=whimwren_private.resolve_binding_action_v12(p_token_hash,'context:write',s,'write');
 if b.user_id=any(ids) or b.id=any(ids)
 then raise exception 'M2_ISSUE_TARGET_MUST_NOT_BE_PRIVATE_PRINCIPAL' using errcode='42501'; end if;
 -- Lock ordering follows the existing M1 + Owner stores; both locks last for
 -- this one transaction so Native revocation/use cannot race the three writes.
 perform whimwren_private.work_claim_lock(b.user_id);
 perform whimwren_private.owner_grant_lock_v1(b.user_id);
 expected_resources:=array['record:'||decision_id::text||'@1'];
 if not exists(select 1 from whimwren_private.owner_grant_actions a where a.action=v_action and 'model-domain-m2'=any(a.doors))
 then raise exception 'REAL_NATIVE_M2_ISSUE_ACTION_NOT_REGISTERED' using errcode='42501'; end if;
 now_at:=clock_timestamp();
 select count(*) into n from whimwren_private.owner_grants_v1 x where x.user_id=b.user_id
   and x.grantee_binding_id=b.id and x.task_id=task and x.action=v_action
   and x.revoked_at is null and x.granted_at<=now_at and now_at<x.expires_at
   and x.expires_at-x.granted_at<=interval '1 hour'
   and x.max_uses=1 and x.uses=0
   and (select array_agg(v order by v) from unnest(x.resources) v)=expected_resources;
 if n<>1 then raise exception 'EXACT_SINGLE_USE_NATIVE_M2_ISSUE_WRITE_GRANT_REQUIRED' using errcode='42501'; end if;
 select * into strict g from whimwren_private.owner_grants_v1 x where x.user_id=b.user_id
   and x.grantee_binding_id=b.id and x.task_id=task and x.action=v_action
   and x.revoked_at is null and x.granted_at<=now_at and now_at<x.expires_at
   and x.expires_at-x.granted_at<=interval '1 hour'
   and x.max_uses=1 and x.uses=0
   and (select array_agg(v order by v) from unnest(x.resources) v)=expected_resources for update;
 select * into t from whimwren_private.native_confirmation_tokens x where x.id=g.token_id and x.user_id=b.user_id;
 if not found then raise exception 'REAL_NATIVE_CONFIRMATION_SOURCE_REQUIRED' using errcode='42501'; end if;
  select * into nr from public.whimwren_audit_receipts x where x.id=g.receipt_id and x.user_id=b.user_id;
  if not found then raise exception 'REAL_NATIVE_CONFIRMATION_RECEIPT_REQUIRED' using errcode='42501'; end if;
  select array_agg(v order by v) into candidate_resources from jsonb_array_elements_text(t.native_choices->'resources') v;
  approved_native:=t.action='owner_grant' and t.consume_outcome='committed' and t.consumed_at is not null
   and t.consumed_receipt_id=g.receipt_id and t.session_id is not null and t.session_id=g.granted_session_id
   and t.consumed_at<=t.expires_at and t.native_choices->>'action'=v_action
   and t.native_choices->>'task_id'=task::text and t.native_choices->>'grantee_binding_id'=b.id::text
   and t.native_choices->>'max_uses'='1' and whimwren_private.m1_sha256(t.confirmation_view)=t.view_digest
    and extract(epoch from (g.expires_at-g.granted_at))=(t.native_choices->>'expires_seconds')::numeric
    and candidate_resources=expected_resources
    and nr.operation='owner_grant' and nr.binding_id is null
   and nr.metadata->>'receipt_kind'='OWNER_GRANT_GIVEN' and nr.metadata->>'principal'='native_account_session'
   and nr.metadata->>'token_id'=t.id::text and nr.metadata->>'view_digest'=t.view_digest
   and nr.metadata->>'session_id'=t.session_id::text and nr.metadata->'choices'=t.native_choices;
 if approved_native is distinct from true then raise exception 'NATIVE_APPROVAL_NOT_CURRENT_EXACT_OWNER_INTENT' using errcode='42501'; end if;
 select * into own from public.whimwren_memories x where x.user_id=b.user_id and x.id=decision_id;
 if own.id is null or own.version is distinct from 1 or own.record_type is distinct from 'decision'
   or own.lifecycle_status is distinct from 'active' or own.canonical_scope is distinct from s
   or whimwren_private.record_currentness_fence(b.user_id,own.id,array[s]) is distinct from 'CURRENT'
 then raise exception 'M2_ISSUE_ADOPTED_DECISION_NOT_CURRENT' using errcode='42501'; end if;
 -- A successful duplicate request is refused once its one grant is consumed;
 -- callers inspect the original Receipt IDs, never auto-retry or create new keys.
 if exists(select 1 from public.whimwren_memories x where x.user_id=b.user_id and x.id=any(ids))
 then raise exception 'M2_ISSUE_CREATE_TARGET_ALREADY_EXISTS_NO_REPLAY' using errcode='42501'; end if;
 consumed:=whimwren_private.owner_grant_consume_v1(b.user_id,b.id,v_action,expected_resources,task);
 if consumed->>'grant_id' is distinct from g.id::text or consumed->>'use' is distinct from '1'
 then raise exception 'EXACT_NATIVE_M2_ISSUE_USE_NOT_CONSUMED' using errcode='42501'; end if;
 for n in 1..3 loop
  final_b:=whimwren_private.resolve_binding_action_v12(p_token_hash,'context:write',s,'write');
  now_at:=clock_timestamp();
  if final_b.id is distinct from b.id or final_b.user_id is distinct from b.user_id
     or now_at<g.granted_at or now_at>=g.expires_at
  then raise exception 'M2_ISSUE_BINDING_OR_NATIVE_WINDOW_CHANGED' using errcode='42501'; end if;
  if n=1 then
   fields:=jsonb_build_object('state_kind','model_m2_experiment_authorization_profile','identity_binding',identity,
    'model_m2_experiment_authorization_profile',jsonb_build_object(
     'schema_version','clued.model-experiment-authorization-profile/2','profile_id',profile_id,
     'stage_id','MODEL-PROGRAM-M2','status','ISSUED',
     'issued_at_utc',to_char(now_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
     'expiry_utc',to_char((now_at+interval '30 days') at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
     'objective',objective,
     'owner_authorization',jsonb_build_object('holder','OWNER','source','NATIVE_OWNER_CONFIRMATION',
       'instructions',jsonb_build_array('Owner approved this single-use M2 qualification issuance through the product /confirm owner-request.'),
       'scope','Issue the M2 qualification experiment profile, domain authority receipt and data permission grant for the fixed deterministic reference baseline.'),
     'candidate_role','M2_REFERENCE_BASELINE','purpose_id','qualification',
     'fixed_candidate_binding',p_input->'fixed_candidate_binding',
     'allowed_operations',jsonb_build_array('M2_REFERENCE_BASELINE_QUALIFICATION_INFERENCE','M2_REFERENCE_BASELINE_QUALIFICATION_SCORING','M2_REFERENCE_BASELINE_QUALIFICATION_REPORTING'),
     'prohibited_operations',jsonb_build_array('WEIGHT_LEARNING','TRAINING','MODEL_SELECTION_OR_TUNING','FINAL_HOLDOUT','PROTECTED48','PROMOTION','ACTIVATION','PRODUCTION_DEPLOYMENT','SEMANTIC_RECALL_RELEASE'),
     'authority_and_sources',jsonb_build_object('candidate_package_sha256',pin,'adopted_decision_id',decision_id::text,'adopted_decision_receipt',decision_receipt),
     'effectful_authority_issued',true,'authority_effect',authority_effect));
  elsif n=2 then
   fields:=jsonb_build_object('state_kind','model_m2_domain_authority_receipt','identity_binding',identity,
    'model_m2_domain_authority_receipt',jsonb_build_object(
     'schema','whimwren.model-m2-domain-authority-receipt/1','status','ISSUED',
     'issued_at_utc',to_char(now_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
     'experiment_profile_ref',profile_ref,'candidate_revision_sha256',pin,
     'domain_authority',domain_authority,'authority_effect',authority_effect,
     'owner_authorization',jsonb_build_object('holder','OWNER','source','NATIVE_OWNER_CONFIRMATION',
       'instructions',jsonb_build_array('Owner approved this single-use M2 qualification issuance through the product /confirm owner-request.'),
       'scope','Domain authority for M2 reference-baseline qualification only.'),
     'adopted_decision_id',decision_id::text,'adopted_decision_receipt',decision_receipt,
     'prohibited_operations',jsonb_build_array('WEIGHT_LEARNING','TRAINING','MODEL_SELECTION_OR_TUNING','FINAL_HOLDOUT','PROTECTED48','PROMOTION','ACTIVATION','PRODUCTION_DEPLOYMENT','SEMANTIC_RECALL_RELEASE')));
  else
   fields:=jsonb_build_object('rationale','Exact independent Native M2 qualification write approval; adopted decision and pinned candidate baseline bound.','identity_binding',identity,
    'model_m2_data_permission',jsonb_build_object(
     'schema','whimwren.model-m2-data-permission/1','status','ISSUED',
     'issued_at_utc',to_char(now_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
     'experiment_profile_ref',profile_ref,'domain_authority_receipt_ref',receipt_ref,
     'data_scope',data_scope,'authority_effect',authority_effect,
     'prohibited_operations',jsonb_build_array('WEIGHT_LEARNING','TRAINING','MODEL_SELECTION_OR_TUNING','FINAL_HOLDOUT','PROTECTED48','PROMOTION','ACTIVATION','PRODUCTION_DEPLOYMENT','SEMANTIC_RECALL_RELEASE')));
  end if;
  new_record_id:=ids[n]; key:=(p_input->>'idempotency_key')||':m2:'||n::text;
  input:=jsonb_build_object('operation','create','id',new_record_id,'scope',s,
   'record_type',case when n=3 then 'decision' else 'state' end,
   'record_schema_version',1,'lifecycle_status','active','base_version',null,
   'authority',case when n=3 then 'observed' else 'user_explicit' end,
   'user_confirmed',case when n=3 then false else approved_native end,
   'idempotency_key',key,'source_refs','[]'::jsonb,
   'source_unavailable_reason','Protected Native Grant and Canonical Record/Receipt refs are not Evidence IDs; exact bindings retained in typed fields.',
   'confidence_reason','Registered fixed non-production M2 qualification artifacts; authority derived from real protected Native confirmation.',
   'mutation',jsonb_build_object('title','M2 qualification reference-baseline authority artifacts',
    'content','Fixed non-production M2 qualification artifacts. Actor identity is retained only in real M1 Receipt/Event and normalized privately.',
    'type_fields',fields,'relations','{}'::jsonb));
  -- Call the genuine public M1 entry; the three invocations stay within this
  -- same PostgreSQL outer transaction.
  result:=public.whimwren_record_mutate(p_token_hash,input);
  if result->>'status' is distinct from 'committed' or coalesce((result->>'replayed')::boolean,false)
  then raise exception 'M1_M2_ISSUE_REJECTED_FAILED_OR_UNEXPECTED_REPLAY' using errcode='42501'; end if;
  select * into m from public.whimwren_memories x where x.user_id=b.user_id and x.id=new_record_id;
  select * into rr from public.whimwren_audit_receipts x where x.user_id=b.user_id and x.id=(result->>'receipt_id')::uuid;
  if m.id is null or m.version is distinct from 1 or m.receipt_id is distinct from rr.id or rr.status is distinct from 'committed'
     or rr.operation_family is distinct from 'record_mutation' or rr.binding_id is distinct from b.id
     or cardinality(rr.event_ids) is distinct from 1
  then raise exception 'M2_ISSUE_M1_RECEIPT_TARGET_VERSION_INVALID' using errcode='42501'; end if;
  select * into ev from public.whimwren_context_events x where x.user_id=b.user_id and x.id::text=rr.event_ids[1];
  if ev.id is null or ev.receipt_id is distinct from rr.id or ev.event_scope is distinct from s
     or ev.result is distinct from 'success' or ev.canonical_event_type is distinct from 'record_created'
     or ev.actor_user_id is distinct from b.user_id or ev.actor_binding_ref is distinct from b.id::text
  then raise exception 'M2_ISSUE_M1_EVENT_ACTOR_TRANSACTION_INVALID' using errcode='42501'; end if;
  perform whimwren_private.model_domain_normalize_row_successor(b,m);
  if n=1 then profile_ref:=jsonb_build_object('id',m.id,'version',m.version,'content_hash',m.content_hash);
  elsif n=2 then receipt_ref:=jsonb_build_object('id',m.id,'version',m.version,'content_hash',m.content_hash);
  else permission_ref:=jsonb_build_object('id',m.id,'version',m.version,'content_hash',m.content_hash);
  end if;
  receipt_ids:=receipt_ids||jsonb_build_array(rr.id); event_ids:=event_ids||jsonb_build_array(rr.event_ids[1]);
 end loop;
 select * into own from public.whimwren_memories x where x.user_id=b.user_id and x.id=decision_id;
 if own.id is null or own.version is distinct from 1 or own.lifecycle_status is distinct from 'active'
   or whimwren_private.record_currentness_fence(b.user_id,own.id,array[s]) is distinct from 'CURRENT'
 then raise exception 'FINAL_M2_ISSUE_DECISION_NOT_CURRENT' using errcode='42501'; end if;
 -- No exception catcher: any failed postcondition rolls back the Native use and
 -- all three M1 Records, Events and Receipts in the same outer transaction.
 return jsonb_build_object('status','COMMITTED_NON_PRODUCTION_M2_QUALIFICATION_ARTIFACTS_ONLY',
  'actual_execution','CANONICAL_RECORD_MUTATION',
  'experiment_profile_ref',profile_ref,'domain_authority_receipt_ref',receipt_ref,'data_permission_ref',permission_ref,
  'canonical_receipt_ids',receipt_ids,'canonical_event_ids',event_ids,
  'evaluated_at',to_char(now_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'authority_effect',authority_effect,'training_or_data_use_authorized',false,
  'data_gate','NOT_ISSUED','private_actor_fields_exposed',false);
end $ISSUE$;
revoke all on function public.whimwren_model_m2_qualification_issue_candidate(text,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function public.whimwren_model_m2_qualification_issue_candidate(text,jsonb) to whimwren_worker_gateway;

-- 4. Read-only validator ---------------------------------------------------------------

create or replace function public.whimwren_model_m2_qualification_refs_candidate(
 p_token_hash text,p_input jsonb
) returns jsonb language plpgsql volatile security definer set search_path='' as $READ$
declare
 s constant text:='project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
 pin constant text:='0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3';
 decision_id constant uuid:='d256f10a-c5f7-4957-b1bf-9bd7462c1222';
 decision_receipt constant text:='c762b6d9-8d4e-46cd-b974-0c75f36294ec';
 authority_effect constant text:='M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
 b public.whimwren_agent_bindings; p public.whimwren_memories; r public.whimwren_memories; q public.whimwren_memories;
 pid uuid; pv jsonb; rv jsonb; qv jsonb;
begin
 if jsonb_typeof(p_input) is distinct from 'object' or
    (select array_agg(x order by x) from jsonb_object_keys(p_input) x) is distinct from array['profile_record_id']::text[]
 then raise exception 'M2_READ_EXACT_INPUT_REQUIRED' using errcode='22023'; end if;
 if jsonb_typeof(p_input->'profile_record_id') is distinct from 'string'
    or coalesce(p_input->>'profile_record_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 then raise exception 'M2_READ_PROFILE_REF_REQUIRED' using errcode='22023'; end if;
 pid:=(p_input->>'profile_record_id')::uuid;
 b:=whimwren_private.resolve_binding_action_v12(p_token_hash,'context:read',s,'read');
 select * into p from public.whimwren_memories x where x.user_id=b.user_id and x.id=pid;
 select * into r from public.whimwren_memories x where x.user_id=b.user_id
   and x.type_fields->'model_m2_domain_authority_receipt'->'experiment_profile_ref' @> jsonb_build_object('id',pid);
 select * into q from public.whimwren_memories x where x.user_id=b.user_id
   and x.type_fields->'model_m2_data_permission'->'experiment_profile_ref' @> jsonb_build_object('id',pid);
 if p.id is null or p.record_type is distinct from 'state' or p.lifecycle_status is distinct from 'active'
   or r.id is null or r.record_type is distinct from 'state' or r.lifecycle_status is distinct from 'active'
   or q.id is null or q.record_type is distinct from 'decision' or q.lifecycle_status is distinct from 'active'
 then raise exception 'M2_READ_ARTIFACTS_NOT_FOUND' using errcode='42501'; end if;
 pv:=p.type_fields->'model_m2_experiment_authorization_profile';
 rv:=r.type_fields->'model_m2_domain_authority_receipt';
 qv:=q.type_fields->'model_m2_data_permission';
 if pv->>'schema_version' is distinct from 'clued.model-experiment-authorization-profile/2'
   or pv->>'status' is distinct from 'ISSUED' or pv->>'authority_effect' is distinct from authority_effect
   or pv->'fixed_candidate_binding'->>'candidate_revision_sha256' is distinct from pin
   or pv->'authority_and_sources'->>'candidate_package_sha256' is distinct from pin
   or pv->'authority_and_sources'->>'adopted_decision_id' is distinct from decision_id::text
   or pv->'authority_and_sources'->>'adopted_decision_receipt' is distinct from decision_receipt
   or rv->>'schema' is distinct from 'whimwren.model-m2-domain-authority-receipt/1'
   or rv->>'status' is distinct from 'ISSUED' or rv->>'authority_effect' is distinct from authority_effect
   or rv->>'candidate_revision_sha256' is distinct from pin
   or rv->>'adopted_decision_id' is distinct from decision_id::text
   or rv->>'adopted_decision_receipt' is distinct from decision_receipt
   or qv->>'schema' is distinct from 'whimwren.model-m2-data-permission/1'
   or qv->>'status' is distinct from 'ISSUED' or qv->>'authority_effect' is distinct from authority_effect
   or qv->>'data_scope' is distinct from 'FIXED_DETERMINISTIC_BASELINE_ONLY'
   or qv->>'experiment_profile_ref' is distinct from rv->>'experiment_profile_ref'
   or coalesce(qv->>'domain_authority_receipt_ref','')=''
   or jsonb_array_length(pv->'prohibited_operations')<9
 then raise exception 'M2_READ_ARTIFACT_INVALID' using errcode='42501'; end if;
 return jsonb_build_object('status','M2_DOMAIN_AUTHORITY_VALID',
  'profile_id',pv->>'profile_id','authority_effect',authority_effect,
  'experiment_profile_ref',jsonb_build_object('id',p.id,'version',p.version,'content_hash',p.content_hash),
  'domain_authority_receipt_ref',jsonb_build_object('id',r.id,'version',r.version,'content_hash',r.content_hash),
  'data_permission_ref',jsonb_build_object('id',q.id,'version',q.version,'content_hash',q.content_hash));
end $READ$;
revoke all on function public.whimwren_model_m2_qualification_refs_candidate(text,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function public.whimwren_model_m2_qualification_refs_candidate(text,jsonb) to whimwren_worker_gateway;
