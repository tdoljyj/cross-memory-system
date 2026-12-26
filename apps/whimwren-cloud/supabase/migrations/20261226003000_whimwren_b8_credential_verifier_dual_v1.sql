-- Whimwren rename B8, credential verifier v2, step 1 of 2 ("accept both").
--
-- Credentials are stored as verifiers: 'cv1:' || sha256hex('clued.credential-verifier.v1:' || proof), computed by
-- whimwren_private.credential_verifier_v1 (20261008210000). The new form is
-- 'cv2:' || sha256hex('whimwren.credential-verifier.v2:' || proof). This file makes every place that checks or compares a
-- stored verifier accept both forms, so that a row holding cv2 works everywhere a cv1 row works. It writes nothing new
-- as cv2 and converts no row: for existing cv1 data nothing changes.
--
-- * New whimwren_private.credential_verifiers_v2(proof) returns the verifiers a stored value may equal: array['cv0:']
--   (matches nothing) for anything that is not a 64-hex proof; for an internal proof of this transaction
--   (credential_internal_proof_v1) only the stored value it maps to, cv1 or cv2; otherwise array[cv2, cv1].
--   New whimwren_private.credential_verifier_v2(proof) computes the cv2 form only (for step 2's writers; 'cv0:' for
--   anything that is not a proof; it does not look at internal proofs).
-- * Comparisons with a caller's proof (82 places in 56 functions, all of production's that are not the credential
--   functions themselves, their forwarding shells or the three writers):
--   - stored = credential_verifier_v1(p)          ->  stored = any(credential_verifiers_v2(p))
--   - stored <> credential_verifier_v1(p)         ->  stored <> all(credential_verifiers_v2(p))   (neither form)
--   - stored is distinct from credential_verifier_v1(p) -> not coalesce(stored = any(...), false)
--   - credential_verifier_v1(h) in (a, b, c)      ->  credential_verifiers_v2(h) && array[a, b, c]  (inside an if
--     whose other terms are or-ed: a NULL member gave NULL, now false; both leave the branch untaken)
--   - the three issuer resolvers' inline cv1 computation -> = any(credential_verifiers_v2(p))
--   - Resource Center renew's replay check compared the stored request with credential_request_verifiers_v1(request)
--     as one jsonb; it now goes through credential_request_matches_v2, which compares the other keys exactly and each
--     of reader_hash, writer_hash, renewal_hash against both forms.
-- * Format checks ^cv1: become ^cv[12]: in the normalize trigger function, credential_request_verifiers_v1, the
--   internal-proof map (credential_internal_proof_v1, credential_verifier_v1), the mutation journal and
--   issuer_credential_stage_v1. The trigger and credential_request_verifiers_v1 still turn a raw proof into cv1, and
--   now leave cv1 and cv2 alone.
-- * The nine check constraints ^cv1:[0-9a-f]{64}$ become ^cv[12]:[0-9a-f]{64}$ (dropped and added again under the
--   same names; the tables are small).
-- * Not changed: the writers (ci_renew_binding_v1, the trigger, credential_request_verifiers_v1 still write cv1), the
--   CI heartbeat hash (ci_heartbeat_token_hash_v1 only borrows the cv1: prefix), and every row.
-- A guard at the end stops the file when any function other than the credential functions, the forwarding shell and
-- those writers still calls credential_verifier_v1, or when any ^cv1: format check or cv1 check constraint is left.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. The old definitions are saved in
-- whimwren_private.b8_fn14_backup_v1 (kind b8cv2_function, old_value->>'definition') and the old constraints (kind
-- b8cv2_constraint, old_value->>'definition') first. Rollback, valid while no cv2 value has been written: a later file
-- executes the saved definitions, restores the saved constraints and drops credential_verifiers_v2,
-- credential_verifier_v2 and credential_request_matches_v2.
--
-- Step 2 (a separate file) writes new credentials as cv2.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8cv2_patch(sig text, anchor text, replacement text, times integer,
  optional boolean default false) returns void
language plpgsql as $fn$
declare body text;
begin
  if optional and to_regprocedure(sig) is null then return; end if;
  body := pg_get_functiondef(sig::regprocedure);
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8cv2_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8cv2_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'public.whimwren_authorization_revoke_self_v12(text)',
    'public.whimwren_authorization_status_v12(text)',
    'public.whimwren_ci_connection_renew_v1(jsonb)',
    'public.whimwren_development_call_v14(text,jsonb)',
    'public.whimwren_integration_revoke_self_v1(text,jsonb)',
    'public.whimwren_mcp_mtpe_owner_pin(text,jsonb)',
    'public.whimwren_mcp_restore_before_currentness(text,jsonb)',
    'public.whimwren_mcp_search_context(text,jsonb)',
    'public.whimwren_project_list(text,jsonb)',
    'public.whimwren_project_list_v2(text,jsonb)',
    'public.whimwren_resolve_binding(text,text)',
    'public.whimwren_resource_center_authority_v1(text,jsonb)',
    'public.whimwren_resource_center_mutation_journal_v1(uuid,jsonb)',
    'public.whimwren_resource_center_renew_v1(text,jsonb)',
    'public.whimwren_resource_center_renewal_admin_v1(uuid,jsonb)',
    'public.whimwren_resource_center_write_v1(text,jsonb)',
    'public.whimwren_resource_center_writer_admin_v1(uuid,jsonb)',
    'public.whimwren_storage_connections_v1(text)',
    'public.whimwren_storage_jobs_router_v2(text,jsonb)',
    'public.whimwren_storage_jobs_v1(text,jsonb)',
    'whimwren_private.authorization_writer_binding_hint_v2(text)',
    'whimwren_private.authorization_writer_project_hint_v2(text,boolean)',
    'whimwren_private.connection_permission_binding_v1(text)',
    'whimwren_private.credential_columns_normalize_v1()',
    'whimwren_private.credential_internal_proof_v1(text)',
    'whimwren_private.credential_request_verifiers_v1(jsonb)',
    'whimwren_private.credential_verifier_v1(text)',
    'whimwren_private.custom_priority_agent_v1(text,jsonb)',
    'whimwren_private.ii_priv_storage_read_reserve_v1(text,text,jsonb)',
    'whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)',
    'whimwren_private.ii_pub_clued_storage_read_v1(text,text,jsonb)',
    'whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)',
    'whimwren_private.issuer_credential_stage_v1(uuid,text)',
    'whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)',
    'whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)',
    'whimwren_private.issuer_resolve_identity_v1(text,text)',
    'whimwren_private.owner_request_status_binding_v1(text,jsonb)',
    'whimwren_private.project_owner_create_binding_v1(text)',
    'whimwren_private.project_owner_create_refusal_v1(text,jsonb)',
    'whimwren_private.resolve_binding(text,text,text)',
    'whimwren_private.resolve_binding_action_v12(text,text,text,text)',
    'whimwren_private.session_context_input(text,text,jsonb)',
    'whimwren_private.storage_binding_v1(text,uuid,text)',
    'whimwren_private.storage_cloud_before_registration_v1(text,jsonb)',
    'whimwren_private.storage_connection_path_v1(text,uuid,text)',
    'whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)',
    'whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)',
    'whimwren_private.storage_job_finalize_v2(uuid,uuid,text,jsonb)',
    'whimwren_private.storage_job_history_v2(text,uuid,uuid,text)',
    'whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)',
    'whimwren_private.storage_jobs_mode_v2(text,jsonb,text)',
    'whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)',
    'whimwren_private.storage_read_evaluate_v1(text,uuid,text)',
    'whimwren_private.storage_route_destination_v1(text,uuid,text)',
    'whimwren_private.work_claim_carry_main_merge_v1(text,jsonb)',
    'whimwren_private.work_claim_resolve_pr_v1(text,jsonb)',
    'whimwren_private.p5_resolve_binding(text,jsonb,text)']) s(sig)
  join pg_catalog.pg_proc p on p.oid = to_regprocedure(s.sig)
  on conflict do nothing;

  -- cv2 only. 'cv0:' (matches nothing) for anything that is not a proof.
  create or replace function whimwren_private.credential_verifier_v2(p_proof text) returns text
  language sql stable set search_path = '' as $fn$
    select case when p_proof is null or p_proof !~ '^[0-9a-f]{64}$' then 'cv0:'
      else 'cv2:' || pg_catalog.encode(extensions.digest('whimwren.credential-verifier.v2:' || p_proof, 'sha256'), 'hex') end
  $fn$;

  -- Every verifier a stored value may equal for this proof. An internal proof (credential_internal_proof_v1) maps to
  -- its stored value only, cv1 or cv2, as credential_verifier_v1 does.
  create or replace function whimwren_private.credential_verifiers_v2(p_proof text) returns text[]
  language plpgsql stable set search_path = '' as $fn$
  declare
    internal text;
    mapped text;
  begin
    if p_proof is null or p_proof !~ '^[0-9a-f]{64}$' then
      return array['cv0:'];
    end if;
    internal := nullif(pg_catalog.current_setting('clued.credential_internal_v1', true), '');
    if internal is not null then
      mapped := internal::jsonb ->> p_proof;
      if mapped ~ '^cv[12]:[0-9a-f]{64}$' then
        return array[mapped];
      end if;
    end if;
    return array[whimwren_private.credential_verifier_v2(p_proof),
      'cv1:' || pg_catalog.encode(extensions.digest('clued.credential-verifier.v1:' || p_proof, 'sha256'), 'hex')];
  end $fn$;

  -- Resource Center renew's replay check. Before this file: p_stored = credential_request_verifiers_v1(p_request).
  -- Keys other than the three credential keys compare exactly; a credential key that the request gives as a raw proof
  -- matches a stored cv1 or cv2 verifier of it; one it gives as a verifier (or not as a string) compares exactly.
  -- Anything that is not two objects is no match (renew only calls it with an object request).
  create or replace function whimwren_private.credential_request_matches_v2(p_stored jsonb, p_request jsonb)
  returns boolean language sql stable set search_path = '' as $fn$
    select case when pg_catalog.jsonb_typeof(p_stored) = 'object' and pg_catalog.jsonb_typeof(p_request) = 'object' then
      (p_stored - array['reader_hash', 'writer_hash', 'renewal_hash']) = (p_request - array['reader_hash', 'writer_hash', 'renewal_hash'])
      and not exists (
        select 1 from pg_catalog.unnest(array['reader_hash', 'writer_hash', 'renewal_hash']) k
         where not case
           when pg_catalog.jsonb_typeof(p_request -> k) = 'string' and (p_request ->> k) !~ '^cv[12]:' then
             coalesce(pg_catalog.jsonb_typeof(p_stored -> k) = 'string'
               and (p_stored ->> k) = any(whimwren_private.credential_verifiers_v2(p_request ->> k)), false)
           else coalesce((p_stored -> k) = (p_request -> k), (p_stored -> k) is null and (p_request -> k) is null)
         end)
      else false end
  $fn$;

  revoke all on function whimwren_private.credential_verifier_v2(text) from public, anon, authenticated, service_role;
  revoke all on function whimwren_private.credential_verifiers_v2(text) from public, anon, authenticated, service_role;
  revoke all on function whimwren_private.credential_request_matches_v2(jsonb, jsonb)
    from public, anon, authenticated, service_role;


  -- public.whimwren_authorization_revoke_self_v12(text)
  perform pg_temp.b8cv2_patch($p$public.whimwren_authorization_revoke_self_v12(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_authorization_status_v12(text)
  perform pg_temp.b8cv2_patch($p$public.whimwren_authorization_status_v12(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_ci_connection_renew_v1(jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_ci_connection_renew_v1(jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_input->>'old_token_hash')$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_input->>'old_token_hash'))$p$, 2);
  perform pg_temp.b8cv2_patch($p$public.whimwren_ci_connection_renew_v1(jsonb)$p$,
    $p$prior.replacement_verifier<>whimwren_private.credential_verifier_v1(next_proof)$p$,
    $p$prior.replacement_verifier<>all(whimwren_private.credential_verifiers_v2(next_proof))$p$, 1);
  perform pg_temp.b8cv2_patch($p$public.whimwren_ci_connection_renew_v1(jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(next_proof)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(next_proof))$p$, 1);

  -- public.whimwren_development_call_v14(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_development_call_v14(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_integration_revoke_self_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_integration_revoke_self_v1(text,jsonb)$p$,
    $p$ = whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$ = any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_mcp_mtpe_owner_pin(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_mcp_mtpe_owner_pin(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_mcp_restore_before_currentness(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_mcp_restore_before_currentness(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_mcp_search_context(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_mcp_search_context(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 2);

  -- public.whimwren_project_list(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_project_list(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_project_list_v2(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_project_list_v2(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_resolve_binding(text,text)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resolve_binding(text,text)$p$,
    $p$ = whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$ = any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_resource_center_authority_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_authority_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_resource_center_mutation_journal_v1(uuid,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_mutation_journal_v1(uuid,jsonb)$p$,
    $p$p_input->>'authority_token_hash' ~ '^cv1:'$p$,
    $p$p_input->>'authority_token_hash' ~ '^cv[12]:'$p$, 1);

  -- public.whimwren_resource_center_renew_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renew_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 3);
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renew_v1(text,jsonb)$p$,
    $p$g.token_hash<>whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$g.token_hash<>all(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renew_v1(text,jsonb)$p$,
    $p$prior.request=whimwren_private.credential_request_verifiers_v1(p_request)$p$,
    $p$whimwren_private.credential_request_matches_v2(prior.request,p_request)$p$, 1);
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renew_v1(text,jsonb)$p$,
    $p$whimwren_private.credential_verifier_v1(h) in (b.token_hash,w.token_hash,g.token_hash)$p$,
    $p$whimwren_private.credential_verifiers_v2(h) && array[b.token_hash,w.token_hash,g.token_hash]$p$, 1);
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renew_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(h)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(h))$p$, 9);

  -- public.whimwren_resource_center_renewal_admin_v1(uuid,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_renewal_admin_v1(uuid,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_input->>'token_hash')$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_input->>'token_hash'))$p$, 2);

  -- public.whimwren_resource_center_write_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_write_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 2);

  -- public.whimwren_resource_center_writer_admin_v1(uuid,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_resource_center_writer_admin_v1(uuid,jsonb)$p$,
    $p$whimwren_private.credential_verifier_v1(p_input->>'token_hash')=v_binding.token_hash$p$,
    $p$v_binding.token_hash=any(whimwren_private.credential_verifiers_v2(p_input->>'token_hash'))$p$, 1);

  -- public.whimwren_storage_connections_v1(text)
  perform pg_temp.b8cv2_patch($p$public.whimwren_storage_connections_v1(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_storage_jobs_router_v2(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_storage_jobs_router_v2(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- public.whimwren_storage_jobs_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$public.whimwren_storage_jobs_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.authorization_writer_binding_hint_v2(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.authorization_writer_binding_hint_v2(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_proof)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_proof))$p$, 1);

  -- whimwren_private.authorization_writer_project_hint_v2(text,boolean)
  perform pg_temp.b8cv2_patch($p$whimwren_private.authorization_writer_project_hint_v2(text,boolean)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_proof)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_proof))$p$, 1);

  -- whimwren_private.connection_permission_binding_v1(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.connection_permission_binding_v1(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.credential_columns_normalize_v1()
  perform pg_temp.b8cv2_patch($p$whimwren_private.credential_columns_normalize_v1()$p$,
    $p$val !~ '^cv1:[0-9a-f]{64}$'$p$,
    $p$val !~ '^cv[12]:[0-9a-f]{64}$'$p$, 1);

  -- whimwren_private.credential_internal_proof_v1(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.credential_internal_proof_v1(text)$p$,
    $p$p_verifier !~ '^cv1:[0-9a-f]{64}$'$p$,
    $p$p_verifier !~ '^cv[12]:[0-9a-f]{64}$'$p$, 1);

  -- whimwren_private.credential_request_verifiers_v1(jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.credential_request_verifiers_v1(jsonb)$p$,
    $p$p_request ->> k !~ '^cv1:'$p$,
    $p$p_request ->> k !~ '^cv[12]:'$p$, 1);

  -- whimwren_private.credential_verifier_v1(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.credential_verifier_v1(text)$p$,
    $p$mapped ~ '^cv1:[0-9a-f]{64}$'$p$,
    $p$mapped ~ '^cv[12]:[0-9a-f]{64}$'$p$, 1);

  -- whimwren_private.custom_priority_agent_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.custom_priority_agent_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.ii_priv_storage_read_reserve_v1(text,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.ii_priv_storage_read_reserve_v1(text,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(reader_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(reader_hash))$p$, 1);
  perform pg_temp.b8cv2_patch($p$whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(writer_hash))$p$, 1);

  -- whimwren_private.ii_pub_clued_storage_read_v1(text,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.ii_pub_clued_storage_read_v1(text,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)
  perform pg_temp.b8cv2_patch($p$whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)$p$,
    $p$ = whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$ = any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);
  perform pg_temp.b8cv2_patch($p$whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)$p$,
    $p$b.token_hash is distinct from whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$not coalesce(b.token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash)),false)$p$, 1);

  -- whimwren_private.issuer_credential_stage_v1(uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.issuer_credential_stage_v1(uuid,text)$p$,
    $p$coalesce(p_verifier,'') !~ '^cv1:[0-9a-f]{64}$'$p$,
    $p$coalesce(p_verifier,'') !~ '^cv[12]:[0-9a-f]{64}$'$p$, 1);

  -- whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)$p$,
    $p$c0.verifier='cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||p_proof,'sha256'),'hex')$p$,
    $p$c0.verifier=any(whimwren_private.credential_verifiers_v2(p_proof))$p$, 1);

  -- whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)$p$,
    $p$c0.verifier='cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||p_proof,'sha256'),'hex')$p$,
    $p$c0.verifier=any(whimwren_private.credential_verifiers_v2(p_proof))$p$, 1);

  -- whimwren_private.issuer_resolve_identity_v1(text,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.issuer_resolve_identity_v1(text,text)$p$,
    $p$c0.verifier='cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||p_proof,'sha256'),'hex')$p$,
    $p$c0.verifier=any(whimwren_private.credential_verifiers_v2(p_proof))$p$, 1);

  -- whimwren_private.owner_request_status_binding_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.owner_request_status_binding_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.project_owner_create_binding_v1(text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.project_owner_create_binding_v1(text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.project_owner_create_refusal_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.project_owner_create_refusal_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.resolve_binding(text,text,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.resolve_binding(text,text,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.resolve_binding_action_v12(text,text,text,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.resolve_binding_action_v12(text,text,text,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.session_context_input(text,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.session_context_input(text,text,jsonb)$p$,
    $p$ = whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$ = any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.storage_binding_v1(text,uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_binding_v1(text,uuid,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 1);

  -- whimwren_private.storage_cloud_before_registration_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_cloud_before_registration_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(reader_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(reader_hash))$p$, 1);
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_cloud_before_registration_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(writer_hash))$p$, 1);

  -- whimwren_private.storage_connection_path_v1(text,uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_connection_path_v1(text,uuid,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 1);

  -- whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_writer_hash))$p$, 1);

  -- whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_writer_hash))$p$, 1);

  -- whimwren_private.storage_job_finalize_v2(uuid,uuid,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_job_finalize_v2(uuid,uuid,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_writer_hash))$p$, 1);

  -- whimwren_private.storage_job_history_v2(text,uuid,uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_job_history_v2(text,uuid,uuid,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 2);

  -- whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_writer_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_writer_hash))$p$, 1);

  -- whimwren_private.storage_jobs_mode_v2(text,jsonb,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_jobs_mode_v2(text,jsonb,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 1);

  -- whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 2);

  -- whimwren_private.storage_read_evaluate_v1(text,uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_read_evaluate_v1(text,uuid,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 2);

  -- whimwren_private.storage_route_destination_v1(text,uuid,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.storage_route_destination_v1(text,uuid,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_hash))$p$, 1);

  -- whimwren_private.work_claim_carry_main_merge_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.work_claim_carry_main_merge_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.work_claim_resolve_pr_v1(text,jsonb)
  perform pg_temp.b8cv2_patch($p$whimwren_private.work_claim_resolve_pr_v1(text,jsonb)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1);

  -- whimwren_private.p5_resolve_binding(text,jsonb,text)
  perform pg_temp.b8cv2_patch($p$whimwren_private.p5_resolve_binding(text,jsonb,text)$p$,
    $p$=whimwren_private.credential_verifier_v1(p_token_hash)$p$,
    $p$=any(whimwren_private.credential_verifiers_v2(p_token_hash))$p$, 1, true);
end $do$;

-- The nine check constraints. Each is found by table and definition, saved, then dropped and added again under its name.
do $do$
declare
  r record;
  old_def text;
  new_def text;
  n integer := 0;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  for r in
    select c.oid, c.conrelid, c.conrelid::regclass::text tbl, c.conname, a.attname, pg_get_constraintdef(c.oid) def
      from pg_catalog.pg_constraint c
      join pg_catalog.pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
     where c.contype = 'c' and cardinality(c.conkey) = 1
       and c.conrelid in ('public.whimwren_agent_bindings'::regclass, 'whimwren_private.issuer_credentials_v1'::regclass,
         'whimwren_private.resource_center_bindings_v1'::regclass, 'whimwren_private.resource_center_mutations_v1'::regclass,
         'whimwren_private.resource_center_renewals_v1'::regclass, 'whimwren_private.resource_center_rotations_v1'::regclass,
         'whimwren_private.resource_center_writer_bindings_v1'::regclass)
       and pg_get_constraintdef(c.oid) ~ 'cv'
     order by 3, 4
  loop
    old_def := format('CHECK ((%s ~ %L::text))', quote_ident(r.attname), '^cv1:[0-9a-f]{64}$');
    new_def := format('CHECK ((%s ~ %L::text))', quote_ident(r.attname), '^cv[12]:[0-9a-f]{64}$');
    if r.def = old_def then
      insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
      values ('b8cv2_constraint', r.tbl || '.' || r.conname,
        jsonb_build_object('table', r.tbl, 'name', r.conname, 'definition', r.def))
      on conflict do nothing;
      execute format('alter table %s drop constraint %I, add constraint %I check (%I ~ %L)',
        r.tbl, r.conname, r.conname, r.attname, '^cv[12]:[0-9a-f]{64}$');
    elsif r.def <> new_def then
      raise exception 'whimwren_b8cv2_constraint_unexpected: %.% %', r.tbl, r.conname, r.def;
    end if;
    n := n + 1;
  end loop;
  if n <> 9 then
    raise exception 'whimwren_b8cv2_constraint_count: % (expected 9)', n;
  end if;
end $do$;

-- Guard: nothing is left that sees only cv1.
do $do$
declare
  hits text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  -- credential_verifier_v1 is called only by itself, its forwarding shell and the writers.
  select string_agg(n.nspname || '.' || p.proname, ', ' order by 1) into hits
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and n.nspname not in ('information_schema') and n.nspname !~ '^pg_'
     and strpos(pg_catalog.pg_get_functiondef(p.oid), 'credential_verifier_v1(') > 0
     and (n.nspname, p.proname) not in (('whimwren_private', 'credential_verifier_v1'), ('clued_private', 'credential_verifier_v1'),
       ('whimwren_private', 'credential_request_verifiers_v1'), ('whimwren_private', 'credential_columns_normalize_v1'),
       ('whimwren_private', 'ci_renew_binding_v1'));
  if hits is not null then raise exception 'whimwren_b8cv2_single_format_comparison: %', hits; end if;
  -- No cv1-only format check, whole-request comparison or inline cv1 computation outside the verifier functions.
  -- A trigger function that computes cv1 inline only writes a new value, and writers keep writing cv1 in this step.
  select string_agg(n.nspname || '.' || p.proname, ', ' order by 1) into hits
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and n.nspname not in ('information_schema') and n.nspname !~ '^pg_'
     and (strpos(pg_catalog.pg_get_functiondef(p.oid), '^cv1:') > 0
       or pg_catalog.pg_get_functiondef(p.oid) ~ '=\s*whimwren_private\.credential_request_verifiers_v1\('
       or (strpos(pg_catalog.pg_get_functiondef(p.oid), 'clued.credential-verifier.v1:') > 0
           and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
           and (n.nspname, p.proname) not in (('whimwren_private', 'credential_verifier_v1'),
             ('whimwren_private', 'credential_verifiers_v2'))));
  if hits is not null then raise exception 'whimwren_b8cv2_single_format_check: %', hits; end if;
  if exists (select 1 from pg_catalog.pg_constraint where contype = 'c' and pg_get_constraintdef(oid) ~ '\^cv1:') then
    raise exception 'whimwren_b8cv2_single_format_constraint';
  end if;
end $do$;
