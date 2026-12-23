-- Whimwren rename B8, cloud storage step 3 ("move stored ids"), task 489152fa. Draft.
--
-- After 20261223170000 every new row is written with whimwren.<x>. This file moves the stored ids that can be moved
-- without breaking a digest, signature, consent record or ciphertext, and leaves the rest to the flows that rewrite
-- them. Audit and history logs (context events, memories, audit receipts, imprint history, search text) are not
-- touched, by the Owner's decision.
--
-- Moved here:
-- * resource_center_profiles_v1.policy_version of every profile that is still in use (no connection, or a
--   connection that is not revoked). Each reader takes both forms: the authority lookup and the mutation journal
--   compare it folded (20261223170000), and storage_policy_scope_digest_v2/v3 hash it in the family of the policy's
--   own scope id, so an existing clued.* policy keeps its digest. The check at the end proves that: every active
--   policy whose stored digest matched before still matches.
--
-- Not moved, and why (each is rewritten by the flow named, or stays as history):
-- * storage_account_policies_v2 (scope_contract, disclosure_version): scope_digest is a hash of scope_contract, and
--   storage jobs keep the digest of the policy they ran under (job history and recovery compare it). Re-signing the
--   active policy in place would orphan those jobs; a new policy, signed over whimwren ids, is written when the
--   Owner reconnects or changes access (owner lifecycle / write access / onboarding).
-- * storage_connections_v1.credential_envelope and storage_oauth_attempts_v1.verifier_envelope: the contract id is
--   authenticated data of the AES-GCM ciphertext and the key lives only in the Worker. The Worker seals with the
--   whimwren id from 20261223170000 on, so a credential is re-encrypted when it is next sealed (refresh or
--   reconnect).
-- * storage_read_access_v1 and storage_client_capabilities_v2: immutable records tied to a consent or qualification
--   receipt (their guards refuse an in-place change); the next grant or qualification writes a whimwren row.
-- * resource_center_profiles_v1.cloud_runtime: storage_registration_program_authority_v1 recomputes its digest and
--   compares it with the one in the qualification event; the next cloud qualification writes a whimwren runtime.
-- * Digest- or receipt-bound rows: transition manifests, client registrations and request links, owner lifecycle
--   confirmations, resource-center mutations, storage jobs, semantic attempts and verifications, expired OAuth and
--   onboarding attempts, issuer_function_sources_v1 (archive).
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $guard$
begin
  -- The readers must take both forms before any stored id moves.
  if not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'whimwren_resource_center_mutation_journal_v1'
        and p.prosrc like '%regexp_replace(v_exact_binding->>''policy_version''%') then
    raise exception 'whimwren_b8m_requires_20261223170000: mutation journal';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'whimwren' || '_private' and p.proname = 'storage_policy_scope_digest_v3'
        and p.prosrc like '%whimwren.storage-account-scope/3%') then
    raise exception 'whimwren_b8m_requires_20261223170000: scope digest';
  end if;
end $guard$;

create temporary table b8m_policy_digest_before on commit drop as
  select p.id, p.scope_digest = whimwren_private.storage_policy_scope_digest_v3(p.connection_id, p.scope_contract, p.actions) as matched
  from whimwren_private.storage_account_policies_v2 p
  where p.state = 'active';

update whimwren_private.resource_center_profiles_v1 p
  set policy_version = 'whimwren.resource-center-mutation-policy/1'
  where p.policy_version = 'clued.resource-center-mutation-policy/1'
    and (not exists (select 1 from whimwren_private.storage_connections_v1 c where c.profile_id = p.id)
      or exists (select 1 from whimwren_private.storage_connections_v1 c where c.profile_id = p.id and c.state <> 'revoked'));

do $check$
declare broken integer;
begin
  select count(*) into broken
  from b8m_policy_digest_before b
  join whimwren_private.storage_account_policies_v2 p on p.id = b.id
  where b.matched
    and p.scope_digest is distinct from whimwren_private.storage_policy_scope_digest_v3(p.connection_id, p.scope_contract, p.actions);
  if broken > 0 then
    raise exception 'whimwren_b8m_policy_digest_changed: % active policies', broken;
  end if;
end $check$;
