-- Generic adapter rule, batch 2a (Agent Contract v90 section 9; proposal section 3): the adapter
-- registry's canonical record lives on the server, a task carries its reuse declaration as structured
-- type_fields, and claiming an implementation task whose declaration is missing or disagrees with the
-- registry is refused by the server (a direct claim is refused the same way; the check sits inside
-- work_claim_issue, after the occupancy check, so it also covers takeover).
--
-- Bootstrap: the Owner approved the first core and the Claude Code first adapter on 2027-01-02 and
-- set the core-extraction deadline two weeks out, 2027-01-16. config/adapter-registry.json is a
-- mirror of these tables for offline CI reads, never the canonical record.
--
-- Known gap against the proposal's pending -> effective flow: there is no proposal/approval door
-- yet. These tables are writable by no gateway or connection role (revoked from public, anon,
-- authenticated and service_role; row level security on, no policy), so an implementer cannot write
-- the canonical record directly; a change lands only by migration, after the non-implementer or
-- Owner approval the contract requires for it. A pending row recorded by such a migration is not
-- claimable (a pending core never satisfies a declaration; a pending_registration adapter satisfies
-- one only with an approver recorded) until a later migration marks it effective. The self-service
-- pending -> mirror -> effective pipeline, task-creation hints, and work_next / claim results
-- carrying the declaration back are later batches, not this one.
set local lock_timeout='5s';

-- The registered cores. There are only ever two deployments: the server core and the shared-library
-- core shipped with each adapter; never one core copy per host.
create table whimwren_private.adapter_registry_core_v1 (
  core_id text primary key check (core_id ~ '^[a-z0-9][a-z0-9._-]*$'),
  deployment text not null check (deployment in ('server','shared_library')),
  interface_version integer not null check (interface_version >= 1),
  status text not null check (status in ('pending','effective','planned_extraction')),
  approved_by text,
  approved_at timestamptz,
  extraction_deadline date,
  coupling_debt jsonb not null default '[]'::jsonb check (jsonb_typeof(coupling_debt)='array'),
  updated_at timestamptz not null default now()
);
create unique index adapter_registry_core_deployment_v1
  on whimwren_private.adapter_registry_core_v1(deployment);

-- The registered host adapters (and capability-only hosts with no adapter yet). capability_level is
-- the registered level a declaration must match; gaps keep known shortfalls on the record.
create table whimwren_private.adapter_registry_host_v1 (
  adapter_id text primary key check (adapter_id ~ '^[a-z0-9][a-z0-9._-]*$'),
  host_kind text not null unique,
  core_id text not null references whimwren_private.adapter_registry_core_v1(core_id),
  core_interface_version integer not null check (core_interface_version >= 1),
  capability_level text not null check (capability_level in ('L0','L1','L2','L3')),
  registration_status text not null
    check (registration_status in ('registered','pending_registration','capability_only')),
  status text not null check (status in ('pending','effective')),
  approved_by text,
  approved_at timestamptz,
  degradation_notice text not null default '',
  gaps jsonb not null default '[]'::jsonb check (jsonb_typeof(gaps)='array'),
  updated_at timestamptz not null default now()
);

-- Which core owns each product semantic. A semantic has exactly one owner; the other side may only
-- call or generate it, never reimplement it.
create table whimwren_private.adapter_registry_semantic_v1 (
  semantic_id text primary key,
  owner_core_id text not null references whimwren_private.adapter_registry_core_v1(core_id),
  description text not null,
  migration_state text not null
    check (migration_state in ('in_owner_core','still_host_coupled','pending')),
  status text not null check (status in ('pending','effective')),
  approved_by text,
  approved_at timestamptz,
  extraction_deadline date,
  updated_at timestamptz not null default now()
);

alter table whimwren_private.adapter_registry_core_v1 enable row level security;
alter table whimwren_private.adapter_registry_host_v1 enable row level security;
alter table whimwren_private.adapter_registry_semantic_v1 enable row level security;
revoke all on table whimwren_private.adapter_registry_core_v1,
  whimwren_private.adapter_registry_host_v1,
  whimwren_private.adapter_registry_semantic_v1
  from public,anon,authenticated,service_role;

-- Bootstrap seed, mirroring config/adapter-registry.json as approved by the Owner on 2027-01-02.
insert into whimwren_private.adapter_registry_core_v1
  (core_id,deployment,interface_version,status,approved_by,approved_at,extraction_deadline,coupling_debt)
values
  ('whimwren.core.server','server',1,'effective','owner','2027-01-02T00:00:00+08:00','2027-01-16',
   '["integrations/claude-code/whimwren/hooks/whimwren_rules.py: rule capture/screening semantics still run in the Claude Code plugin instead of the shared-library core",
     "integrations/claude-code/whimwren/hooks/whimwren_capture_guard.py: stop-check semantics still host-coupled",
     "integrations/claude-code/whimwren/hooks/whimwren_work_claim_guard.py: write-set interception policy still host-coupled",
     "integrations/claude-code/whimwren/hooks/whimwren_client_report.py: client_report assembly still host-coupled"]'::jsonb),
  ('whimwren.core.shared','shared_library',1,'planned_extraction','owner','2027-01-02T00:00:00+08:00','2027-01-16','[]'::jsonb);

insert into whimwren_private.adapter_registry_host_v1
  (adapter_id,host_kind,core_id,core_interface_version,capability_level,registration_status,status,
   approved_by,approved_at,degradation_notice,gaps)
values
  ('adapter.claude-code','claude-code','whimwren.core.server',1,'L3','registered','effective',
   'owner','2027-01-02T00:00:00+08:00',
   'Full hooks on Claude Code. Shell commands that write local memory files directly are not reliably intercepted; hook failure modes beyond a normal deny are not yet probe-registered.',
   '[{"kind":"core_extraction_debt","deadline":"2027-01-16","exception_id":null,"task_ref":null,
      "description":"First adapter: product semantics still live in the Claude Code plugin hooks; extract to whimwren.core.shared before a second adapter onboards, and add no new product semantics to the host-specific implementation meanwhile."},
     {"kind":"probe_evidence_missing","deadline":"2027-01-16","exception_id":null,"task_ref":null,
      "description":"Safety probes are registered from repository tests without a host version and cover only the normal-deny failure mode; re-probe against a named host version covering crash/timeout/malformed/disabled/unauthorized modes."}]'::jsonb),
  ('adapter.codex','codex','whimwren.core.server',1,'L1','capability_only','effective',
   'owner','2027-01-02T00:00:00+08:00',
   'Codex is connected by MCP and Skill only: rules are fetched by resume and saving relies on the agent. The safety floor (write-set and local-memory interception) is not achieved on this host; this is a known gap, not parity with a full-hook host. Host capabilities are unprobed, so false above means unmeasured and counts as unsupported.',
   '[{"kind":"plugin_name_mismatch","deadline":"2027-01-16","exception_id":null,"task_ref":null,
      "description":"The Codex package retains its technical name so it updates the personal installation; it does not yet publish under the canonical plugin name whimwren."},
     {"kind":"other","deadline":"2027-01-16","exception_id":null,"task_ref":null,
      "description":"Second-adapter onboarding waits for core extraction (or a time-boxed exception) and a host-capability probe; until then Codex stays capability_only at L1."}]'::jsonb);

insert into whimwren_private.adapter_registry_semantic_v1
  (semantic_id,owner_core_id,description,migration_state,status,approved_by,approved_at,extraction_deadline)
values
  ('rule-screening','whimwren.core.server','Standing-rule screening and desensitization','still_host_coupled','effective','owner','2027-01-02T00:00:00+08:00','2027-01-16'),
  ('retention-settlement','whimwren.core.server','Retained-message settlement','in_owner_core','effective','owner','2027-01-02T00:00:00+08:00',null),
  ('reminder-judgement','whimwren.core.server','Client advisory and reminder judgement','in_owner_core','effective','owner','2027-01-02T00:00:00+08:00',null),
  ('interception-policy','whimwren.core.shared','Write-set and local-memory interception policy','still_host_coupled','effective','owner','2027-01-02T00:00:00+08:00','2027-01-16'),
  ('state-transitions','whimwren.core.server','Record and claim state machines','in_owner_core','effective','owner','2027-01-02T00:00:00+08:00',null),
  ('idempotency','whimwren.core.server','Idempotency rules','in_owner_core','effective','owner','2027-01-02T00:00:00+08:00',null),
  ('stop-check','whimwren.core.shared','Stop / closeout check semantics','still_host_coupled','effective','owner','2027-01-02T00:00:00+08:00','2027-01-16'),
  ('client-report-assembly','whimwren.core.shared','client_report assembly for resume advisories','still_host_coupled','effective','owner','2027-01-02T00:00:00+08:00','2027-01-16');

-- The one shape of the two structured task fields, shared by the write check and the claim check.
-- Returns the bad field paths; empty when the fields present are well formed. Absent or null fields
-- are well formed here: whether a declaration is required at all is the claim check's business.
create function whimwren_private.adapter_declaration_fields_v1(p_fields jsonb) returns text[]
language plpgsql immutable set search_path='' as $$
declare v_decl jsonb; v_sem jsonb; v_bad text[]:='{}'; v_key text;
begin
  if jsonb_typeof(p_fields) is distinct from 'object' then return array['type_fields']; end if;
  if jsonb_typeof(p_fields->'adapter_task_kind')<>'null'
    and coalesce(p_fields->>'adapter_task_kind','') not in
      ('implementation','discussion','survey','capability_inventory')
  then v_bad:=v_bad||'adapter_task_kind'::text; end if;

  v_decl:=p_fields->'adapter_reuse_declaration';
  if v_decl is null or jsonb_typeof(v_decl)='null' then return v_bad; end if;
  if jsonb_typeof(v_decl) is distinct from 'object' then
    return v_bad||'adapter_reuse_declaration'::text;
  end if;
  for v_key in select jsonb_object_keys(v_decl) loop
    if v_key not in ('core_id','core_interface_version','adapter_id','capability_level',
        'degradation_notice','new_product_semantics','conformance_test_plan') then
      v_bad:=v_bad||('adapter_reuse_declaration.'||v_key);
    end if;
  end loop;
  if coalesce(v_decl->>'core_id','') !~ '^[a-z0-9][a-z0-9._-]*$'
    then v_bad:=v_bad||'adapter_reuse_declaration.core_id'::text; end if;
  if jsonb_typeof(v_decl->'core_interface_version') is distinct from 'number'
    or coalesce(v_decl->>'core_interface_version','') !~ '^[1-9][0-9]*$'
    then v_bad:=v_bad||'adapter_reuse_declaration.core_interface_version'::text; end if;
  if coalesce(v_decl->>'adapter_id','') !~ '^[a-z0-9][a-z0-9._-]*$'
    then v_bad:=v_bad||'adapter_reuse_declaration.adapter_id'::text; end if;
  if coalesce(v_decl->>'capability_level','') not in ('L0','L1','L2','L3')
    then v_bad:=v_bad||'adapter_reuse_declaration.capability_level'::text; end if;
  if coalesce(v_decl->>'degradation_notice','') ~ '^\s*$'
    then v_bad:=v_bad||'adapter_reuse_declaration.degradation_notice'::text; end if;
  if coalesce(v_decl->>'conformance_test_plan','') ~ '^\s*$'
    then v_bad:=v_bad||'adapter_reuse_declaration.conformance_test_plan'::text; end if;
  v_sem:=v_decl->'new_product_semantics';
  if jsonb_typeof(v_sem) is distinct from 'object'
    or jsonb_typeof(v_sem->'present') is distinct from 'boolean'
    or v_sem-'present'-'ref'<>'{}'::jsonb
    or (v_sem->>'present'='true' and coalesce(v_sem->>'ref','') ~ '^\s*$')
    or (v_sem->>'present'='false' and jsonb_typeof(v_sem->'ref')<>'null')
  then v_bad:=v_bad||'adapter_reuse_declaration.new_product_semantics'::text; end if;
  return v_bad;
end $$;

-- Write-time shape check, hooked into the record mutation path beside the board field check. It only
-- looks at writes that carry one of the two fields, on tasks, in any project; every other write
-- returns exactly what it returned before. Registry agreement is checked at claim time, not here, so
-- a task can be created or reclassified before its declaration is complete.
create function whimwren_private.adapter_declaration_write_check_v1(p_user_id uuid,p_binding_id uuid,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_fields jsonb:=p_input->'mutation'->'type_fields'; v_bad text[];
begin
  if jsonb_typeof(v_fields) is distinct from 'object'
    or not (v_fields ? 'adapter_task_kind' or v_fields ? 'adapter_reuse_declaration') then
    return null;
  end if;
  if p_input->>'operation'='create' then
    if p_input->>'record_type' is distinct from 'task' then return null; end if;
  else
    if coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return null; end if;
    if not exists(select 1 from public.whimwren_memories m
        where m.id=(p_input->>'id')::uuid and m.user_id=p_user_id and m.record_type='task') then
      return null;
    end if;
  end if;
  -- The same request again gets its first answer, whatever the registry says since.
  if exists(select 1 from public.whimwren_audit_receipts r where r.user_id=p_user_id
      and r.operation_family='record_mutation'
      and r.idempotency_key=btrim(coalesce(p_input->>'idempotency_key',''))
      and r.owns_idempotency_key) then return null; end if;
  v_bad:=whimwren_private.adapter_declaration_fields_v1(v_fields);
  if cardinality(v_bad)>0 then
    return jsonb_build_object('status','rejected','error_code','adapter_declaration_invalid',
      'fields',to_jsonb(v_bad),
      'next_step','adapter_task_kind is implementation, discussion, survey or capability_inventory. '
        ||'adapter_reuse_declaration is {"core_id": a registered core id, "core_interface_version": 1, '
        ||'"adapter_id": a registered adapter id, "capability_level": "L0" to "L3", '
        ||'"degradation_notice": text, "new_product_semantics": {"present": false, "ref": null} or '
        ||'{"present": true, "ref": the core change or exception record}, '
        ||'"conformance_test_plan": text}. Send null to remove a field. The registry mirror is '
        ||'config/adapter-registry.json; the canonical record is on the server.');
  end if;
  return null;
end $$;

-- Claim-time check. Null when the claim may proceed; otherwise the logged rejection to return.
-- Only implementation tasks are checked: discussion, survey and capability-inventory tasks, and
-- tasks with no adapter_task_kind at all, claim as before (the diff reconciliation in CI is what
-- catches an implementation task mislabelled as discussion).
create function whimwren_private.adapter_claim_rejection_v1(
  p_binding public.whimwren_agent_bindings,p_task public.whimwren_memories,p_operation text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_decl jsonb:=p_task.type_fields->'adapter_reuse_declaration';
  v_bad text[];
  v_core whimwren_private.adapter_registry_core_v1;
  v_host whimwren_private.adapter_registry_host_v1;
  v_example constant text:='Set type_fields.adapter_reuse_declaration on the task to '
    ||'{"core_id":"whimwren.core.server","core_interface_version":1,"adapter_id":"adapter.claude-code",'
    ||'"capability_level":"L3","degradation_notice":"<what this host cannot do>",'
    ||'"new_product_semantics":{"present":false,"ref":null},'
    ||'"conformance_test_plan":"<the conformance tests this change runs>"} '
    ||'(adjust the values to the registered core and adapter this task reuses), then claim again. '
    ||'The registry mirror is config/adapter-registry.json; the canonical record is on the server.';
begin
  if p_task.type_fields->>'adapter_task_kind' is distinct from 'implementation' then return null; end if;
  if jsonb_typeof(v_decl) is distinct from 'object' then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_required',
      jsonb_build_object('task_id',p_task.id,
        'missing_fields',to_jsonb(array['core_id','core_interface_version','adapter_id',
          'capability_level','degradation_notice','new_product_semantics','conformance_test_plan']),
        'next_step','This is an implementation task for a host adapter and it has no reuse declaration. '
          ||v_example));
  end if;
  v_bad:=whimwren_private.adapter_declaration_fields_v1(
    jsonb_build_object('adapter_reuse_declaration',v_decl));
  if cardinality(v_bad)>0 then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_invalid',
      jsonb_build_object('task_id',p_task.id,'reason','declaration_malformed','fields',to_jsonb(v_bad),
        'next_step','The reuse declaration on this task is malformed. '||v_example));
  end if;
  select c.* into v_core from whimwren_private.adapter_registry_core_v1 c
    where c.core_id=v_decl->>'core_id';
  if v_core.core_id is null or v_core.status='pending' then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_invalid',
      jsonb_build_object('task_id',p_task.id,'reason','core_not_registered',
        'core_id',v_decl->>'core_id',
        'registered_core_ids',(select coalesce(jsonb_agg(c.core_id order by c.core_id),'[]'::jsonb)
          from whimwren_private.adapter_registry_core_v1 c where c.status<>'pending'),
        'next_step','The declaration names a core that is not registered. Declaring a new core_id is '
          ||'itself a violation: reuse a registered core, or get the Owner''s architecture approval '
          ||'for a new core first (contract section 9). '||v_example));
  end if;
  if (v_decl->>'core_interface_version')::integer<>v_core.interface_version then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_invalid',
      jsonb_build_object('task_id',p_task.id,'reason','core_interface_version_mismatch',
        'core_id',v_core.core_id,'registered_interface_version',v_core.interface_version,
        'next_step','The declaration''s core_interface_version does not match the registered '
          ||'interface version of '||v_core.core_id||'. '||v_example));
  end if;
  select h.* into v_host from whimwren_private.adapter_registry_host_v1 h
    where h.adapter_id=v_decl->>'adapter_id';
  if v_host.adapter_id is null
    or (v_host.registration_status='pending_registration' and v_host.approved_by is null)
    or (v_host.status='pending' and v_host.registration_status<>'pending_registration') then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_invalid',
      jsonb_build_object('task_id',p_task.id,'reason','adapter_not_registered',
        'adapter_id',v_decl->>'adapter_id',
        'registered_adapter_ids',(select coalesce(jsonb_agg(h.adapter_id order by h.adapter_id),'[]'::jsonb)
          from whimwren_private.adapter_registry_host_v1 h
          where h.status='effective' or h.approved_by is not null),
        'next_step','The declaration names an adapter that is not registered and has no approved '
          ||'pending registration. A new adapter is registered (pending, approved by a '
          ||'non-implementer) before it is claimed. '||v_example));
  end if;
  if v_decl->>'capability_level'<>v_host.capability_level then
    return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,
      'work_claim_adapter_declaration_invalid',
      jsonb_build_object('task_id',p_task.id,'reason','capability_level_mismatch',
        'adapter_id',v_host.adapter_id,'registered_capability_level',v_host.capability_level,
        'next_step','The declaration''s capability_level does not match the registered level of '
          ||v_host.adapter_id||' ('||v_host.capability_level||'). '||v_example));
  end if;
  return null;
end $$;

-- Rewrites an existing function. Each anchor must occur exactly once; CREATE OR REPLACE keeps owner,
-- grants and SET.
create function whimwren_private.adapter2a_patch_v1(p_function regprocedure,p_anchors text[],p_news text[])
returns void language plpgsql set search_path='' as $$
declare v_def text; v_count integer; i integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(p_function),E'\r\n',E'\n');
  for i in 1..array_length(p_anchors,1) loop
    v_count:=(length(v_def)-length(replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),'')))/length(replace(p_anchors[i],E'\r\n',E'\n'));
    if v_count<>1 then raise exception 'adapter2a: % anchor % (%)',p_function,i,v_count; end if;
    v_def:=replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),replace(p_news[i],E'\r\n',E'\n'));
  end loop;
  execute v_def;
end $$;

-- Claim and takeover: an implementation task for a host adapter needs a reuse declaration that
-- agrees with the registry, before any rate token or grant use.
select whimwren_private.adapter2a_patch_v1(
  'whimwren_private.work_claim_issue(public.whimwren_agent_bindings,jsonb,public.whimwren_memories,whimwren_private.work_claims_v1,text)',
  array[$a$  -- Continuation (Decision 754dff5d): a new claim$a$],
  array[$r$  -- Generic adapter rule (contract section 9): no declaration, no implementation claim.
  declare v_adapter_rejection jsonb;
  begin
    v_adapter_rejection:=whimwren_private.adapter_claim_rejection_v1(p_binding,p_task,p_operation);
    if v_adapter_rejection is not null then return v_adapter_rejection; end if;
  end;

  -- Continuation (Decision 754dff5d): a new claim$r$]);

-- The declaration fields have one shape wherever a task is written.
select whimwren_private.adapter2a_patch_v1(
  'whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
  array[$a$  v_notice:=whimwren_private.task_board_write_check_v1(p_user_id,p_binding_id,p_input);$a$],
  array[$r$  v_notice:=whimwren_private.adapter_declaration_write_check_v1(p_user_id,p_binding_id,p_input);
  if v_notice is not null then return v_notice; end if;
  v_notice:=whimwren_private.task_board_write_check_v1(p_user_id,p_binding_id,p_input);$r$]);

drop function whimwren_private.adapter2a_patch_v1(regprocedure,text[],text[]);
revoke all on function whimwren_private.adapter_declaration_fields_v1(jsonb),
  whimwren_private.adapter_declaration_write_check_v1(uuid,uuid,jsonb),
  whimwren_private.adapter_claim_rejection_v1(public.whimwren_agent_bindings,public.whimwren_memories,text)
  from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
