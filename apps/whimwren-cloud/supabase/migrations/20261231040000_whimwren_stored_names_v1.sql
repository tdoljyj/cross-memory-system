-- Whimwren rename: the names stored in rows, hashed into keys, or written into outside formats.
--
-- One transaction changes the rows, the constraint and the functions together, so there is no period in which both
-- names are accepted. After this file:
--
-- * integration runtime: providers whimwren.oauth.v12 and whimwren.binding.v1, binding domain whimwren.default.v1,
--   verification contract whimwren.crv.v1, claim key material whimwren.integration-claim-key.v1 with
--   whimwren_principal_id, and the derivation and facts contracts whimwren.integration-derivation.v1 and
--   whimwren.integration-facts.v1. A claim key hashes its material, so the file stops if any claim key exists.
-- * CI heartbeat tokens hash as cv2 with whimwren.ci-heartbeat.v2; the file stops if a live heartbeat Binding exists.
-- * context policies: a new document must use whimwren.context-policy.v1. Documents signed under the old schema name
--   are immutable and their digests are recorded elsewhere, so those rows and the check that covers them stay.
-- * intake segments are written as application/vnd.whimwren.segment-input.v1+json, existing evidence rows included.
-- * a new Resource Center request must carry artifact_role whimwren_resource. The functions that read journalled
--   requests still recognise the old value, because the journal is history.
-- * issuer credentials: a new one must be cv2, and an active cv1 one becomes cv2 when its proof is next presented
--   (the database never holds the proof, so it cannot convert the row by itself). The conversion keeps the issuer,
--   the generation and the proof; a retired generation is never touched. Accepting cv1 at all ends in a later file,
--   once no live issuer is cv1.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. The old definitions, rows and constraint are
-- saved first in whimwren_private.b8_fn14_backup_v1 (kinds stored_function, stored_row, stored_constraint);
-- rollback/20261231040000_whimwren_stored_names_v1.rollback.sql puts them back.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.stored_patch(sig text, anchor text, replacement text) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if strpos(body, anchor) = 0 and strpos(body, replacement) > 0 then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) then
    raise exception 'whimwren_stored_names_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
declare
  hits bigint;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  -- Hashed values this file could not convert: none may exist.
  select count(*) into hits from whimwren_private.integration_claims_v1;
  if hits > 0 or exists (select 1 from whimwren_private.integrations_v1 where claim_key_sha256 is not null
                           and provider in ('clued.oauth.v12', 'clued.binding.v1')) then
    raise exception 'whimwren_stored_names_claim_key_exists';
  end if;
  if exists (select 1 from public.whimwren_agent_bindings where revoked_at is null and scopes @> array['ci:heartbeat']::text[]
               and token_hash like 'cv1:%') then
    raise exception 'whimwren_stored_names_live_heartbeat_binding';
  end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'stored_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'whimwren_private.integration_bind_core_v1(jsonb,uuid,jsonb,text,uuid,text)',
    'whimwren_private.integration_binding_identity_v1(uuid)',
    'whimwren_private.integration_claim_key_material_v1(uuid,text,text,text,text,text,text,text,text,text)',
    'whimwren_private.integration_restore_core_v1(jsonb,uuid,jsonb,text,text)',
    'whimwren_private.integration_touch_v1(uuid,uuid,jsonb)',
    'whimwren_private.integration_unowned_lineage_v1(uuid,timestamp with time zone)',
    'whimwren_private.integration_verify_baseline_core_v1(jsonb,uuid,jsonb,text)',
    'whimwren_private.integration_derive_v1(jsonb)',
    'whimwren_private.integration_facts_validate_v1(jsonb)',
    'whimwren_private.integration_normalize_detail_v1(uuid,timestamp with time zone)',
    'whimwren_private.integration_subject_digest_v1(uuid)',
    'whimwren_private.ci_heartbeat_token_hash_v1(text)',
    'whimwren_private.context_policy_normalize_v1(uuid,jsonb)',
    'whimwren_private.intake_submit_core_v1(uuid,uuid,jsonb,text)',
    'public.whimwren_resource_center_authority_v1(text,jsonb)',
    'whimwren_private.storage_cloud_job_mutation_v2(jsonb,jsonb)',
    'whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)',
    'whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)',
    'whimwren_private.issuer_credential_guard_v1()',
    'whimwren_private.issuer_credential_stage_v1(uuid,text)',
    'whimwren_private.issuer_resolve_identity_v1(text,text)',
    'whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)',
    'whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)'
  ]) s(sig) join pg_catalog.pg_proc p on p.oid = s.sig::regprocedure
  on conflict do nothing;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'stored_constraint', c.conname, jsonb_build_object('definition', pg_get_constraintdef(c.oid))
  from pg_catalog.pg_constraint c
  where c.conrelid = 'whimwren_private.integration_canonical_verifications_v1'::regclass
    and c.conname = 'integration_canonical_verifications_verification_contract_check'
    and strpos(pg_get_constraintdef(c.oid), 'clued.crv.v1') > 0
  on conflict do nothing;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'stored_row', 'provider:' || provider, to_jsonb(p) from whimwren_private.integration_providers_v1 p
    where provider in ('clued.oauth.v12', 'clued.binding.v1')
  union all select 'stored_row', 'domain:' || domain, to_jsonb(d) from whimwren_private.integration_binding_domains_v1 d
    where domain = 'clued.default.v1'
  union all select 'stored_row', 'integration:' || integration_id,
      jsonb_build_object('provider', provider, 'active_binding_domain', active_binding_domain)
    from whimwren_private.integrations_v1
    where provider in ('clued.oauth.v12', 'clued.binding.v1') or active_binding_domain = 'clued.default.v1'
  union all select 'stored_row', 'connection:' || connection_id, jsonb_build_object('provider', provider)
    from whimwren_private.integration_connections_v1 where provider in ('clued.oauth.v12', 'clued.binding.v1')
  union all select 'stored_row', 'verification:' || verification_id, jsonb_build_object('verification_contract', verification_contract)
    from whimwren_private.integration_canonical_verifications_v1 where verification_contract = 'clued.crv.v1'
  union all select 'stored_row', 'evidence:' || id, jsonb_build_object('mime_type', mime_type)
    from public.whimwren_evidence where mime_type = 'application/vnd.clued.segment-input.v1+json'
  on conflict do nothing;

  -- Rows: new parent, move the references, drop the old parent.
  insert into whimwren_private.integration_providers_v1(provider, connection_dimension, connection_source, host_native, registry_version)
  select 'whimwren' || substr(provider, length('clued') + 1), connection_dimension, connection_source, host_native, registry_version
    from whimwren_private.integration_providers_v1 where provider in ('clued.oauth.v12', 'clued.binding.v1')
  on conflict (provider) do nothing;
  insert into whimwren_private.integration_binding_domains_v1(domain, max_current_holders, registry_version)
  select 'whimwren.default.v1', max_current_holders, registry_version
    from whimwren_private.integration_binding_domains_v1 where domain = 'clued.default.v1'
  on conflict (domain) do nothing;
  update whimwren_private.integrations_v1 set provider = 'whimwren' || substr(provider, length('clued') + 1)
    where provider in ('clued.oauth.v12', 'clued.binding.v1');
  update whimwren_private.integrations_v1 set active_binding_domain = 'whimwren.default.v1'
    where active_binding_domain = 'clued.default.v1';
  update whimwren_private.integration_connections_v1 set provider = 'whimwren' || substr(provider, length('clued') + 1)
    where provider in ('clued.oauth.v12', 'clued.binding.v1');
  delete from whimwren_private.integration_providers_v1 where provider in ('clued.oauth.v12', 'clued.binding.v1');
  delete from whimwren_private.integration_binding_domains_v1 where domain = 'clued.default.v1';

  alter table whimwren_private.integration_canonical_verifications_v1
    drop constraint if exists integration_canonical_verifications_verification_contract_check;
  update whimwren_private.integration_canonical_verifications_v1 set verification_contract = 'whimwren.crv.v1'
    where verification_contract = 'clued.crv.v1';
  alter table whimwren_private.integration_canonical_verifications_v1
    add constraint integration_canonical_verifications_verification_contract_check check (verification_contract = 'whimwren.crv.v1');

  update public.whimwren_evidence set mime_type = 'application/vnd.whimwren.segment-input.v1+json'
    where mime_type = 'application/vnd.clued.segment-input.v1+json';

  -- Integration runtime.
  perform pg_temp.stored_patch('whimwren_private.integration_bind_core_v1(jsonb,uuid,jsonb,text,uuid,text)',
    $p$'clued.default.v1'$p$, $p$'whimwren.default.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_bind_core_v1(jsonb,uuid,jsonb,text,uuid,text)',
    $p$'clued.oauth.v12'$p$, $p$'whimwren.oauth.v12'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_binding_identity_v1(uuid)',
    $p$'clued.oauth.v12'$p$, $p$'whimwren.oauth.v12'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_binding_identity_v1(uuid)',
    $p$'clued.binding.v1'$p$, $p$'whimwren.binding.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_claim_key_material_v1(uuid,text,text,text,text,text,text,text,text,text)',
    $p$'clued.integration-claim-key.v1'$p$, $p$'whimwren.integration-claim-key.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_claim_key_material_v1(uuid,text,text,text,text,text,text,text,text,text)',
    $p$'clued_principal_id'$p$, $p$'whimwren_principal_id'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_restore_core_v1(jsonb,uuid,jsonb,text,text)',
    $p$'clued.oauth.v12'$p$, $p$'whimwren.oauth.v12'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_touch_v1(uuid,uuid,jsonb)',
    $p$'clued_principal_id'$p$, $p$'whimwren_principal_id'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_unowned_lineage_v1(uuid,timestamp with time zone)',
    $p$'clued.oauth.v12'$p$, $p$'whimwren.oauth.v12'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_verify_baseline_core_v1(jsonb,uuid,jsonb,text)',
    $p$'clued.crv.v1'$p$, $p$'whimwren.crv.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_derive_v1(jsonb)',
    $p$'clued.integration-derivation.v1'$p$, $p$'whimwren.integration-derivation.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_facts_validate_v1(jsonb)',
    $p$'clued.integration-derivation.v1'$p$, $p$'whimwren.integration-derivation.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_facts_validate_v1(jsonb)',
    $p$'clued.integration-facts.v1'$p$, $p$'whimwren.integration-facts.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_normalize_detail_v1(uuid,timestamp with time zone)',
    $p$'clued.integration-derivation.v1'$p$, $p$'whimwren.integration-derivation.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_normalize_detail_v1(uuid,timestamp with time zone)',
    $p$'clued.integration-facts.v1'$p$, $p$'whimwren.integration-facts.v1'$p$);
  perform pg_temp.stored_patch('whimwren_private.integration_subject_digest_v1(uuid)',
    $p$'clued.integration-derivation.v1'$p$, $p$'whimwren.integration-derivation.v1'$p$);

  -- CI heartbeat tokens.
  perform pg_temp.stored_patch('whimwren_private.ci_heartbeat_token_hash_v1(text)', $p$'cv1:'$p$, $p$'cv2:'$p$);
  perform pg_temp.stored_patch('whimwren_private.ci_heartbeat_token_hash_v1(text)',
    $p$'clued.ci-heartbeat.v1:'$p$, $p$'whimwren.ci-heartbeat.v2:'$p$);

  -- Context policies, intake segments, Resource Center requests: the new name only.
  perform pg_temp.stored_patch('whimwren_private.context_policy_normalize_v1(uuid,jsonb)',
    $p$('"whimwren.context-policy.v1"'::jsonb,'"clued.context-policy.v1"'::jsonb)$p$, $p$('"whimwren.context-policy.v1"'::jsonb)$p$);
  perform pg_temp.stored_patch('whimwren_private.intake_submit_core_v1(uuid,uuid,jsonb,text)',
    $p$'application/vnd.clued.segment-input.v1+json'$p$, $p$'application/vnd.whimwren.segment-input.v1+json'$p$);
  perform pg_temp.stored_patch(s.sig, $p$('clued_resource','whimwren_resource')$p$, $p$('whimwren_resource')$p$)
    from unnest(array['public.whimwren_resource_center_authority_v1(text,jsonb)',
      'whimwren_private.storage_cloud_job_mutation_v2(jsonb,jsonb)',
      'whimwren_private.storage_job_begin_v1(uuid,uuid,text,jsonb)',
      'whimwren_private.storage_job_begin_v2(uuid,uuid,text,jsonb)']) s(sig);

  -- Issuer credentials: conversions waiting for the end of their transaction (normally empty).
  create table if not exists whimwren_private.issuer_credential_upgrades_v2(
    issuer_id uuid not null,
    generation bigint not null,
    old_verifier text not null check (old_verifier ~ '^cv1:[0-9a-f]{64}$'),
    new_verifier text not null check (new_verifier ~ '^cv2:[0-9a-f]{64}$'),
    queued_at timestamptz not null default pg_catalog.clock_timestamp(),
    primary key (issuer_id, generation));
  alter table whimwren_private.issuer_credential_upgrades_v2 enable row level security;
  revoke all on whimwren_private.issuer_credential_upgrades_v2 from public, anon, authenticated, service_role;

  create or replace function whimwren_private.issuer_credential_upgrade_apply_v2() returns trigger
  language plpgsql security definer set search_path = '' as $fn$
  begin
    begin
      -- nowait: the resolvers hold the row for share, so a busy one is left for a later use rather than waited for
      perform 1 from whimwren_private.issuer_credentials_v1
       where issuer_id = new.issuer_id and generation = new.generation and verifier = new.old_verifier and state = 'active'
       for update nowait;
      if found then
        update whimwren_private.issuer_credentials_v1 set verifier = new.new_verifier
         where issuer_id = new.issuer_id and generation = new.generation;
      end if;
    exception when others then
      null; -- the credential stays cv1, which is still accepted; it is converted on a later use
    end;
    delete from whimwren_private.issuer_credential_upgrades_v2 where issuer_id = new.issuer_id and generation = new.generation;
    return null;
  end $fn$;
  revoke all on function whimwren_private.issuer_credential_upgrade_apply_v2() from public, anon, authenticated, service_role;

  if not exists (select 1 from pg_catalog.pg_trigger
                  where tgrelid = 'whimwren_private.issuer_credential_upgrades_v2'::regclass and tgname = 'issuer_credential_upgrade_at_commit_v2') then
    create constraint trigger issuer_credential_upgrade_at_commit_v2 after insert on whimwren_private.issuer_credential_upgrades_v2
      deferrable initially deferred for each row execute function whimwren_private.issuer_credential_upgrade_apply_v2();
  end if;

  -- Queue the conversion of the credential whose proof the caller just presented. Never raises.
  create or replace function whimwren_private.issuer_credential_upgrade_v2(p_issuer uuid, p_generation bigint, p_verifier text, p_proof text)
  returns void language plpgsql security definer set search_path = '' as $fn$
  begin
    if p_verifier !~ '^cv1:' or pg_catalog.current_setting('transaction_read_only') = 'on' then return; end if;
    begin
      insert into whimwren_private.issuer_credential_upgrades_v2(issuer_id, generation, old_verifier, new_verifier)
      values (p_issuer, p_generation, p_verifier, whimwren_private.credential_verifier_v2(p_proof))
      on conflict do nothing;
    exception when others then
      null;
    end;
  end $fn$;
  revoke all on function whimwren_private.issuer_credential_upgrade_v2(uuid, bigint, text, text) from public, anon, authenticated, service_role;

  perform pg_temp.stored_patch(s.sig, $p$  return i.legacy_key;$p$,
    $p$  perform whimwren_private.issuer_credential_upgrade_v2(c.issuer_id,c.generation,c.verifier,p_proof);
  return i.legacy_key;$p$)
    from unnest(array['whimwren_private.issuer_resolve_identity_v1(text,text)',
      'whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)',
      'whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)']) s(sig)
    where strpos(pg_get_functiondef(s.sig::regprocedure), 'issuer_credential_upgrade_v2(') = 0;

  -- The history guard allows one more change: the verifier of an active cv1 row becomes cv2, nothing else with it.
  perform pg_temp.stored_patch('whimwren_private.issuer_credential_guard_v1()', $p$begin
  if tg_op='DELETE'$p$, $p$begin
  if tg_op='UPDATE' and old.state='active' and old.verifier ~ '^cv1:' and new.verifier ~ '^cv2:'
    and to_jsonb(new)-'verifier' = to_jsonb(old)-'verifier' then return new; end if;
  if tg_op='DELETE'$p$)
    where strpos(pg_get_functiondef('whimwren_private.issuer_credential_guard_v1()'::regprocedure), $p$new.verifier ~ '^cv2:'$p$) = 0;
  perform pg_temp.stored_patch('whimwren_private.issuer_credential_stage_v1(uuid,text)',
    $p$'^cv[12]:[0-9a-f]{64}$'$p$, $p$'^cv2:[0-9a-f]{64}$'$p$);
end $do$;

-- Guard: no function or current row still carries a name this file replaced.
do $do$
declare
  hits text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  select string_agg(p.oid::regprocedure::text, ', ') into hits
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and n.nspname in ('public', 'whimwren_private')
     and p.prosrc ~ ('clued\.(default\.v1|oauth\.v12|binding\.v1|crv\.v1|integration-(claim-key|derivation|facts)\.v1|ci-heartbeat\.v1|context-policy\.v1)'
       || '|clued_principal_id|vnd\.clued\.');
  if hits is not null then raise exception 'whimwren_stored_names_function_left: %', hits; end if;
  select string_agg(q.what, ', ') into hits from (
    select 'providers' what from whimwren_private.integration_providers_v1 where provider like 'clued%'
    union all select 'domains' from whimwren_private.integration_binding_domains_v1 where domain like 'clued%'
    union all select 'integrations' from whimwren_private.integrations_v1 where provider like 'clued%' or active_binding_domain like 'clued%'
    union all select 'connections' from whimwren_private.integration_connections_v1 where provider like 'clued%'
    union all select 'verifications' from whimwren_private.integration_canonical_verifications_v1 where verification_contract like 'clued%'
    union all select 'evidence' from public.whimwren_evidence where mime_type like '%vnd.clued.%') q;
  if hits is not null then raise exception 'whimwren_stored_names_row_left: %', hits; end if;
end $do$;
