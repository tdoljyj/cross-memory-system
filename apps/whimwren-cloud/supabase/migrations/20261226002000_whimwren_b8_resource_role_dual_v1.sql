-- Whimwren rename B8, Resource Center artifact role, step 1 ("accept both").
--
-- A Resource Center mutation carries mutation.artifact_role. Fourteen database functions require it to be exactly
-- 'clued_resource'. This file makes each of them accept 'whimwren_resource' as well:
--
-- * whimwren_resource_center_authority_v1: the request check takes either value, and the resolved authority echoes the
--   value the request carried, so a caller that still sends the old value gets the old value back (the kernel host and
--   filesystem adapter compare it exactly) and a caller that sends the new value gets the new one.
-- * storage_settle_authority_v1: the settled authority echoes the value of the journalled request (m.exact_request);
--   anything else stays 'clued_resource', as before.
-- * The job, attempt, conflict and registration checks compare the journalled request's mutation with the job's
--   mutation plus artifact_role 'clued_resource'. They now compare the two without artifact_role, and require the
--   journalled request's artifact_role to be one of the two values (whimwren_private.resource_mutation_differs_v1).
--   So a request journalled with either value matches its job, and nothing else changes.
-- * The remaining checks of an artifact_role value take either value.
--
-- Senders are unchanged (kernel/host and kernel/policy still send 'clued_resource'); they switch in their own slice
-- after this file is live, and a later file drops 'clued_resource' once no live request carries it. Journalled rows are
-- not touched: 358 of 359 resource_center_mutations_v1 rows hold the old value, the newest from 2026-11-01, and stay as
-- history.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. The old definitions are saved in
-- whimwren_private.b8_fn14_backup_v1 (kind b8res_function, old_value->>'definition') first; to go back, a later file
-- executes those saved definitions and drops resource_mutation_differs_v1.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone: the functions
-- are not there under these names yet.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8res_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8res_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8res_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where (n.nspname = 'public' and p.proname = 'whimwren_resource_center_authority_v1')
     or (n.nspname = 'whimwren_private' and p.proname in ('storage_cloud_job_mutation_v2','storage_conflict_verified_v1',
       'storage_current_registration_plan_v1','storage_job_begin_v1','storage_job_begin_v2',
       'storage_job_provider_attempt_v1','storage_job_provider_attempt_v2','storage_legacy_create_absent_candidate_v1',
       'storage_legacy_directory_candidate_v1','storage_native_load_before_conflict_v1',
       'storage_scheduled_before_conflict_v1','storage_settle_authority_v1','storage_verified_before_conflict_v1'))
  on conflict do nothing;

  -- True when the journalled mutation a does not match the job mutation b: they differ apart from artifact_role, or a's
  -- artifact_role is neither accepted value. Before this file the checks were a is distinct from
  -- b || {"artifact_role":"clued_resource"}.
  create or replace function whimwren_private.resource_mutation_differs_v1(a jsonb, b jsonb) returns boolean
  language sql immutable set search_path = '' as $fn$
    select case when pg_catalog.jsonb_typeof(a) = 'object' and pg_catalog.jsonb_typeof(b) = 'object'
      then not (coalesce(a->>'artifact_role', '') in ('clued_resource', 'whimwren_resource')
                and (a - 'artifact_role') = (b - 'artifact_role'))
      else true end
  $fn$;
  revoke all on function whimwren_private.resource_mutation_differs_v1(jsonb, jsonb) from public;

  -- Resource Center authority: request check and resolved authority.
  perform pg_temp.b8res_patch($p$public.whimwren_resource_center_authority_v1(text,jsonb)$p$,
    $p$coalesce(v_mutation->>'artifact_role','')<>'clued_resource'$p$,
    $p$coalesce(v_mutation->>'artifact_role','') not in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$public.whimwren_resource_center_authority_v1(text,jsonb)$p$,
    $p$'artifact_role','clued_resource','governance_class',v_selected.governance_class$p$,
    $p$'artifact_role',v_mutation->>'artifact_role','governance_class',v_selected.governance_class$p$, 1);

  -- Settled authority echoes the journalled request's value.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_settle_authority_v1(uuid,whimwren_private.resource_center_profiles_v1,whimwren_private.resource_center_mutations_v1,jsonb,whimwren_private.resource_center_artifacts_v1)$p$,
    $p$'artifact_role','clued_resource','governance_class',selected.governance_class$p$,
    $p$'artifact_role',case when m.exact_request->'mutation'->>'artifact_role'='whimwren_resource' then 'whimwren_resource' else 'clued_resource' end,'governance_class',selected.governance_class$p$, 1);

  -- Cloud job mutation: the authority it is given.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_cloud_job_mutation_v2(jsonb,jsonb)$p$,
    $p$p_authority->>'artifact_role' is distinct from 'clued_resource'$p$,
    $p$coalesce(p_authority->>'artifact_role','') not in ('clued_resource','whimwren_resource')$p$, 1);

  -- Job begin (v1 and v2): the authority mutation and the prepared request.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)$p$,
    $p$am->>'artifact_role' is distinct from 'clued_resource'$p$,
    $p$coalesce(am->>'artifact_role','') not in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)$p$,
    $p$p_prepare->'exact_request'->'mutation' is distinct from (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(p_prepare->'exact_request'->'mutation',j.mutation)$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)$p$,
    $p$am->>'artifact_role' is distinct from 'clued_resource'$p$,
    $p$coalesce(am->>'artifact_role','') not in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)$p$,
    $p$p_prepare->'exact_request'->'mutation' is distinct from (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(p_prepare->'exact_request'->'mutation',j.mutation)$p$, 1);

  -- Provider attempt (v1 and v2), native load and scheduled conflict: the journalled request against the job.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_provider_attempt_v1(uuid,uuid,text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from
      (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from
      (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_native_load_before_conflict_v1(text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from
      (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_scheduled_before_conflict_v1(text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from
      (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);

  -- Verified conflicts.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$,
    $p$m.exact_request->'mutation' is distinct from (j.mutation||jsonb_build_object('artifact_role','clued_resource'))$p$,
    $p$whimwren_private.resource_mutation_differs_v1(m.exact_request->'mutation',j.mutation)$p$, 1);

  -- Directory registration plan.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_current_registration_plan_v1(text,uuid,uuid)$p$,
    $p$m.exact_request->'mutation'->>'artifact_role' is distinct from 'clued_resource'$p$,
    $p$coalesce(m.exact_request->'mutation'->>'artifact_role','') not in ('clued_resource','whimwren_resource')$p$, 1);

  -- Legacy create and directory recovery candidates.
  perform pg_temp.b8res_patch($p$whimwren_private.storage_legacy_create_absent_candidate_v1(whimwren_private.storage_jobs_v1)$p$,
    $p$m.exact_request->'mutation'->>'artifact_role'='clued_resource'$p$,
    $p$m.exact_request->'mutation'->>'artifact_role' in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_legacy_create_absent_candidate_v1(whimwren_private.storage_jobs_v1)$p$,
    $p$coalesce(j.mutation->>'artifact_role','clued_resource')='clued_resource'$p$,
    $p$coalesce(j.mutation->>'artifact_role','clued_resource') in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_legacy_directory_candidate_v1(whimwren_private.storage_jobs_v1)$p$,
    $p$m.exact_request->'mutation'->>'artifact_role'='clued_resource'$p$,
    $p$m.exact_request->'mutation'->>'artifact_role' in ('clued_resource','whimwren_resource')$p$, 1);
  perform pg_temp.b8res_patch($p$whimwren_private.storage_legacy_directory_candidate_v1(whimwren_private.storage_jobs_v1)$p$,
    $p$coalesce(j.mutation->>'artifact_role','clued_resource')='clued_resource'$p$,
    $p$coalesce(j.mutation->>'artifact_role','clued_resource') in ('clued_resource','whimwren_resource')$p$, 1);
end $do$;
