-- clued-release: breaking 删 whimwren_private.storage_contract_ids_fold_v1(jsonb)：只有库内 9 个存储函数调用它，本迁移同一事务里先把它们改成 storage_contract_ids_fold_v2 再删；EXECUTE 只授给 postgres，Worker 与任何 API 角色都不调
-- Whimwren rename B8, cloud storage step 4 ("contract": only the new name in code), task 489152fa. Draft.
--
-- After 20261223150000 (readers accept both), 20261224210000 (writers emit whimwren.<x>), 20261224211000 (stored ids
-- moved) and 20261224212000 (old ciphertext purged), this file makes every function body, CHECK constraint and column
-- default name only whimwren.(storage|resource-center)-<x>. The old spelling survives in one place, the translation
-- helpers below, which historical rows the Owner chose to keep (revoked policies, old job snapshots, receipts,
-- append-only logs, hashes computed over the old strings) are read through:
--
-- * storage_contract_id_v1(text): clued.(storage|resource-center)-<x> -> whimwren.<same>, anything else unchanged.
--   Every scalar comparison of a stored or submitted id now reads storage_contract_id_v1(<value>) <op> 'whimwren.<x>'
--   (it replaces both step 1's regexp_replace(<value>,...,'clued.\1') <op> 'clued.<x>' and step 2's
--   regexp_replace(<value>,'^clued\.(...)','whimwren.\1'); both forms of a value compare the same as before).
-- * storage_contract_ids_fold_v2(jsonb): the same mapping over every string of the exact contract-id shape in a JSON
--   value. Each whole-object comparison reads fold_v2(<value>) = fold_v2(<object built with whimwren ids>): the
--   expected object can embed stored values (a job's binding, a stored attempt), which are folded as well, so a
--   stored clued id and a new whimwren id inside it compare equal (step 1's fold_v1 left that side unfolded).
-- * storage_contract_id_legacy_v1(text): whimwren.<x> -> clued.<x>. Used only where an id is hashed and the hash must
--   still equal one computed over the old string (scope digest v2 and the clued branch of v3, client redirect identity
--   v3, client registration request digest v2, the inline staging id, the policy transition inventory that signed
--   manifests carry, the scope id default the reviewed policy transition inserts under, and the m1 receipt requests of
--   storage_master_initialize_v1 and the onboarding read receipt, which an idempotency replay recomputes). Each such
--   site now reads storage_contract_id_legacy_v1('whimwren.<x>'): the hashed bytes are unchanged.
--
-- Provider attempts: the receipt of a recorded attempt hashes the attempt the Worker sent (m.provider_attempt). The
-- two verified-settlement functions and the legacy create registration plan recomputed that hash from the expected
-- object, which only equals the stored attempt while both use the same spelling; they now hash m.provider_attempt
-- itself, after checking fold_v2(m.provider_attempt) = expected (same bytes for every recorded clued attempt, and a
-- whimwren attempt verifies too). The attempt helpers (storage_*_attempt_v1) now build whimwren objects, so the two
-- places that compared a stored attempt with one of them unfolded (current registration plan, legacy directory
-- candidate) compare fold_v2(m.provider_attempt).
--
-- Patched in place: each function is changed only from the exact body production held on 2026-12-24 (md5 of prosrc;
-- the full migration chain builds the same bytes), every anchor must occur the stated number of times, and the result
-- must have the stated md5. A body that already has the result md5 is skipped, so the file can run again.
-- CHECK constraints are swapped only from the exact definition production holds, and are skipped once swapped.
--
-- Data: the 3 profiles of revoked connections still holding clued.resource-center-mutation-policy/1 are respelled (no
-- function compares profile.policy_version unfolded with another stored value; the scope digests hash it in the
-- family of the policy's own scope id, so no digest changes; checked at the end). storage_read_access_v1 rows are not
-- respelled: the table's immutability trigger refuses any change but revocation, and each row's disclosure_version is
-- the consent its receipt was granted under.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function whimwren_private.storage_contract_id_v1(v text) returns text
language sql immutable strict parallel safe set search_path to '' as $fn$
  select case when v ~ '^clued\.(storage|resource-center)-' then 'whimwren.' || substr(v, 7) else v end
$fn$;
create or replace function whimwren_private.storage_contract_id_legacy_v1(v text) returns text
language sql immutable strict parallel safe set search_path to '' as $fn$
  select case when v ~ '^whimwren\.(storage|resource-center)-' then 'clued.' || substr(v, 10) else v end
$fn$;
create or replace function whimwren_private.storage_contract_ids_fold_v2(v jsonb) returns jsonb
language sql immutable strict parallel safe set search_path to '' as $fold$
  select case jsonb_typeof(v)
    when 'string' then case when (v #>> '{}') ~ '^clued\.(storage|resource-center)-[a-z0-9.-]+/[0-9]+$'
      then to_jsonb('whimwren.' || substr(v #>> '{}', 7)) else v end
    when 'object' then (select coalesce(jsonb_object_agg(e.key, whimwren_private.storage_contract_ids_fold_v2(e.value)), '{}'::jsonb)
      from jsonb_each(v) e)
    when 'array' then (select coalesce(jsonb_agg(whimwren_private.storage_contract_ids_fold_v2(a.value) order by a.n), '[]'::jsonb)
      from jsonb_array_elements(v) with ordinality a(value, n))
    else v end
$fold$;
revoke all on function whimwren_private.storage_contract_id_v1(text) from public, anon, authenticated, service_role;
revoke all on function whimwren_private.storage_contract_id_legacy_v1(text) from public, anon, authenticated, service_role;
revoke all on function whimwren_private.storage_contract_ids_fold_v2(jsonb) from public, anon, authenticated, service_role;

-- Which policies' stored scope digest recomputes equal before anything changes (checked again at the end).
create temporary table b8k_policy_digest_before on commit drop as
  select p.id, p.scope_digest = whimwren_private.storage_policy_scope_digest_v3(p.connection_id, p.scope_contract, p.actions) as matched
  from whimwren_private.storage_account_policies_v2 p;

-- 1. CHECK constraints: each now names only the whimwren id and reads the column through storage_contract_id_v1, so a
--    historical clued row still passes. Swapped only from the exact definition production holds (md5 of
--    pg_get_constraintdef); one that already calls storage_contract_id_v1 is left alone (a second run).
create or replace function pg_temp.b8k_check(tbl text, con text, old_md5 text, def text) returns void language plpgsql as $chk$
declare cur text;
begin
  select pg_get_constraintdef(k.oid) into cur from pg_constraint k
    where k.conrelid = ('whimwren_private.' || tbl)::regclass and k.conname = con;
  if cur is null then raise exception 'whimwren_b8k_constraint_missing: %.%', tbl, con; end if;
  if position('storage_contract_id_v1(' in cur) > 0 then return; end if;
  -- A test database built under the old names (no rename expand yet) prints clued_private where production prints
  -- whimwren_private; the pinned md5 is of the production text. Spelled in two parts so the tests' name translation
  -- leaves it alone (as in 20261223150000).
  if md5(replace(cur, 'clued' || '_private.', 'whimwren' || '_private.')) <> old_md5 then
    raise exception 'whimwren_b8k_constraint_changed: %.%', tbl, con;
  end if;
  execute format('alter table whimwren_private.%I drop constraint %I, add constraint %I %s not valid', tbl, con, con, def);
  execute format('alter table whimwren_private.%I validate constraint %I', tbl, con);
end $chk$;

select pg_temp.b8k_check($p$resource_center_profiles_v1$p$, $p$resource_center_profiles_v1_policy_version_check$p$, $p$6dbb8755469e84ee8fc7f8d70f473616$p$, $p$check (whimwren_private.storage_contract_id_v1(policy_version) = 'whimwren.resource-center-mutation-policy/1')$p$);
select pg_temp.b8k_check($p$storage_account_policies_v2$p$, $p$storage_account_policies_v2_scope_contract_check$p$, $p$3616b11e02ada587f65eed6e25109c11$p$, $p$check (whimwren_private.storage_contract_id_v1(scope_contract) in ('whimwren.storage-account-scope/2','whimwren.storage-account-scope/3'))$p$);
select pg_temp.b8k_check($p$storage_account_policies_v2$p$, $p$storage_account_policies_v2_actions_check$p$, $p$8a80feab00f8402e41708f057a932a02$p$, $p$check (actions = array['inspect','create_file','create_topic'] or (whimwren_private.storage_contract_id_v1(scope_contract) = 'whimwren.storage-account-scope/3' and whimwren_private.storage_write_actions_v1(actions)))$p$);
select pg_temp.b8k_check($p$storage_client_capabilities_v2$p$, $p$storage_client_capabilities_v2_protocol_check$p$, $p$b095e4324c07fb324fc7a3eb42a1a4a2$p$, $p$check (whimwren_private.storage_contract_id_v1(protocol) = 'whimwren.storage-agent/1')$p$);
select pg_temp.b8k_check($p$storage_oauth_attempts_v1$p$, $p$storage_oauth_full_scope_v1$p$, $p$1bd301f5b4ce1cd2fb59d8548619d4cf$p$, $p$check (requested_scope_profile is distinct from 'full' or (purpose = 'connection' and not normal_use_requested and (disclosure_version is null or whimwren_private.storage_contract_id_v1(disclosure_version) in ('whimwren.storage-full-scope-disclosure/1','whimwren.storage-master-disclosure/1'))))$p$);
select pg_temp.b8k_check($p$storage_oauth_attempts_v1$p$, $p$storage_oauth_master_intent_v1$p$, $p$a8861e43c12ed8c146f6f2bd63d9c115$p$, $p$check (not master_requested or (purpose = 'connection' and requested_scope_profile = 'full' and whimwren_private.storage_contract_id_v1(disclosure_version) = 'whimwren.storage-master-disclosure/1' and master_status_digest is not null))$p$);
select pg_temp.b8k_check($p$storage_onboard_attempts_v1$p$, $p$storage_onboard_attempts_v1_disclosure_version_check$p$, $p$b541586da16f5893af6111637c542c35$p$, $p$check (whimwren_private.storage_contract_id_v1(disclosure_version) in ('whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure/2'))$p$);
select pg_temp.b8k_check($p$storage_policy_transition_manifests_v2$p$, $p$storage_policy_transition_manifests_v2_disclosure_version_check$p$, $p$4a8f30445e2a6c0118556f03de504dfd$p$, $p$check (whimwren_private.storage_contract_id_v1(disclosure_version) = 'whimwren.storage-account-consent/2')$p$);

-- The reviewed policy transition inserts with the column default and signs the policy with scope digest v2 (the clued
-- scope/2 hash), so the default keeps its value; it is now spelled through the legacy helper.
alter table whimwren_private.storage_account_policies_v2 alter column scope_contract
  set default whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-account-scope/2');

-- 2. Function bodies. pg_temp.b8k_patch(sig, from_md5, to_md5, [anchor, replacement, times]...) skips a body whose
--    md5 is to_md5, refuses any body other than from_md5, replaces each anchor (which must occur exactly `times`
--    times, in order) in the live definition, re-creates it and checks the result is to_md5.
create or replace function pg_temp.b8k_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
  -- Under the old names (a test database before the rename expand) every body prints clued_ identifiers, so the
  -- production md5 cannot match; there only the exact anchor counts guard the edit, as in 20261223150000.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  if legacy then
    if (length(body) - length(replace(body, edits[1], ''))) = 0
       and (length(body) - length(replace(body, edits[2], ''))) >= length(edits[2]) * edits[3]::integer then return; end if;
  end if;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if not legacy and cur <> from_md5 then raise exception 'whimwren_b8k_body_changed: %', sig; end if;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8k_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8k_result_mismatch: %', sig; end if;
end $fn$;

-- ii_priv_storage_onboard_oauth_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_priv_storage_onboard_oauth_v1(text,jsonb)$p$, 'd28b547412898984d966349044843b70', '84741197adb7ad956f1d717689302bca', array[
  $p$regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure$p$, '1']);
-- ii_pub_clued_storage_cloud_worker_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)$p$, '2f45a4a9ee809aecff7396c56d3451ad', '9d1c27fd3d0b34270663272017385722', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1']);
-- ii_pub_clued_storage_directory_probe_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_pub_clued_storage_directory_probe_v1(text,jsonb)$p$, 'e48ec3cf7d0aa94c1e4df9898f26fc17', 'cea9b992c5457f9fb178460cf77f8ec1', array[
  $p$regexp_replace(o->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-directory-observation$p$,
  $p$whimwren_private.storage_contract_id_v1(o->>'contract') is distinct from 'whimwren.storage-directory-observation$p$, '1']);
-- ii_pub_clued_storage_oauth_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$, '2e2989935144203106e8352100c5dd26', '982fd3645e609e2003a68dc65971fe39', array[
  $p$regexp_replace(p_input->'normal_use'->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->'normal_use'->>'disclosure_version')$p$, '1',
  $p$regexp_replace(coalesce(p_input->'full_scope'->>'disclosure_version',''),'^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(coalesce(p_input->'full_scope'->>'disclosure_version',''))$p$, '1',
  $p$regexp_replace(p_input->'full_scope'->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-master-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->'full_scope'->>'disclosure_version')='whimwren.storage-master-disclosure$p$, '1']);
-- ii_pub_clued_storage_refresh_worker_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_pub_clued_storage_refresh_worker_v1(text,jsonb)$p$, 'fbe4e3d2044406feb7086333c4aa3980', '71cc5563a940c39e0dc75d2fa98b058e', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1',
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract')='whimwren.storage-cloud-runtime$p$, '1']);
-- ii_pub_clued_storage_staging_v1
select pg_temp.b8k_patch($p$whimwren_private.ii_pub_clued_storage_staging_v1(text,text,jsonb)$p$, '8f47a8c33955acc15fc6d4ca013fdb0f', '574f4db8920b72d47b6acd6097337010', array[
  $p$'clued.storage-staging-inline/1:'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-staging-inline/1')||':'$p$, '1']);
-- issuer_verified_identity_matches_v1
select pg_temp.b8k_patch($p$whimwren_private.issuer_verified_identity_matches_v1(jsonb,text)$p$, '7ee96851988ca2c8afb3e563b369fbea', 'f30beb4c1850a27c3ed242bf0aa3e60e', array[
  $p$regexp_replace(p_saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')
    when 'clued.storage-persisted-verification/2' then p_saved->>'issuer_hash'=p_identity
    when 'clued.storage-persisted-verification$p$,
  $p$whimwren_private.storage_contract_id_v1(p_saved->>'contract')
    when 'whimwren.storage-persisted-verification/2' then p_saved->>'issuer_hash'=p_identity
    when 'whimwren.storage-persisted-verification$p$, '1']);
-- storage_absent_before_legacy_create_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_absent_before_legacy_create_v1(text,jsonb)$p$, '8039570d43cf60bebc5b26c30e35b93f', '8b92d831a9736caa6a16304816aa22bb', array[
  $p$regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-create-absent$p$,
  $p$whimwren_private.storage_contract_id_v1(proof->>'contract') is distinct from 'whimwren.storage-create-absent$p$, '1']);
-- storage_adopt_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_adopt_attempt_v1(whimwren_private.resource_center_mutations_v1,whimwren_private.storage_jobs_v1)$p$, 'ded0bc79e27ed433a29b3c4a94403393', '186dd4c255227bf9613140c7fce36378', array[
  $p$'clued.storage-adopt-attempt$p$,
  $p$'whimwren.storage-adopt-attempt$p$, '1']);
-- storage_client_redirect_identity_v3
select pg_temp.b8k_patch($p$whimwren_private.storage_client_redirect_identity_v3(uuid)$p$, 'dfb973ed0a6399db3a83d2cfb50d4941', '6c6c59c46806fc39ad627dcbcc6a58dd', array[
  $p$'clued.storage-client-redirect-identity/2'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-client-redirect-identity/2')$p$, '1']);
-- storage_client_request_digest_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_client_request_digest_v2(uuid)$p$, 'd7c294726924b2849b7f13ad82039bd1', 'eb0a7977f06cc67419f2582e291cccbc', array[
  $p$'clued.storage-client-registration/2'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-client-registration/2')$p$, '1',
  $p$'clued.storage-client-registration/3'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-client-registration/3')$p$, '1']);
-- storage_client_source_parse_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_client_source_parse_v2(text)$p$, '88a8b4202e6d34bbd36c0774b155a5b0', '26709f0d9261c195f2f7f5b6be933b95', array[
  $p$regexp_replace(s->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-client-source-snapshot$p$,
  $p$whimwren_private.storage_contract_id_v1(s->>'contract') is distinct from 'whimwren.storage-client-source-snapshot$p$, '1']);
-- storage_cloud_before_registration_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_cloud_before_registration_v1(text,jsonb)$p$, '510c97f693bd74fa1e20825a32cbfe36', '03c4bc87225e471e4f54d7de22963bd2', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1']);
-- storage_conflict_verified_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$, '934f478003bfec19c8edd107d8c1c857', '8ccca5910a9c332d35c887ffffc16196', array[
  $p$   else
    attempt_expected:=jsonb_build_object('contract','clued.resource-center-provider-attempt$p$,
  $p$   else
    attempt_expected:=jsonb_build_object('contract','whimwren.resource-center-provider-attempt$p$, '1',
  $p$','UTF8')),'hex') end);
    end if;
    if whimwren_private.storage_contract_ids_fold_v1(m.provider_attempt) is distinct from attempt_expected$p$,
  $p$','UTF8')),'hex') end);
    end if;
    if whimwren_private.storage_contract_ids_fold_v2(m.provider_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(attempt_expected)$p$, '1',
  $p$der-attempt:'||m.id::text,'intent_id',m.id,'attempt_digest',whimwren_private.m1_sha256(attempt_expected)$p$,
  $p$der-attempt:'||m.id::text,'intent_id',m.id,'attempt_digest',whimwren_private.m1_sha256(m.provider_attempt)$p$, '1',
  $p$,case j.mutation->>'operation' when 'delete'
          then 'clued.storage-trash-verified/1' else 'clued.storage-untrash-verified$p$,
  $p$,case j.mutation->>'operation' when 'delete'
          then 'whimwren.storage-trash-verified/1' else 'whimwren.storage-untrash-verified$p$, '1',
  $p$end if;
      expected:=post||jsonb_build_object('contract','clued.storage-adopt-verified$p$,
  $p$end if;
      expected:=post||jsonb_build_object('contract','whimwren.storage-adopt-verified$p$, '1',
  $p$e' then
      expected:=post||jsonb_build_object('contract','clued.storage-replace-verified$p$,
  $p$e' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-replace-verified$p$, '1',
  $p$y' then
      expected:=post||jsonb_build_object('contract','clued.storage-directory-move-verified$p$,
  $p$y' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-directory-move-verified$p$, '1',
  $p$') then
      expected:=post||jsonb_build_object('contract','clued.storage-$p$,
  $p$') then
      expected:=post||jsonb_build_object('contract','whimwren.storage-$p$, '1',
  $p$f' then
      expected:=post||jsonb_build_object('contract','clued.storage-create-verified$p$,
  $p$f' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-create-verified$p$, '1',
  $p$
    else
    expected:=post||jsonb_build_object('contract','clued.storage-create-verified$p$,
  $p$
    else
    expected:=post||jsonb_build_object('contract','whimwren.storage-create-verified$p$, '1',
  $p$ovider_access_digest');
    end if;
    if whimwren_private.storage_contract_ids_fold_v1(proof) is distinct from expected$p$,
  $p$ovider_access_digest');
    end if;
    if whimwren_private.storage_contract_ids_fold_v2(proof) is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1']);
-- storage_current_registration_observation_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_current_registration_observation_v1(jsonb,jsonb)$p$, '72f2fa8ef2254175e399b371dd63fe4c', '93f7e103a18e98c5d2bf4199ef5b0a9f', array[
  $p$regexp_replace(p_observation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-registration-observation$p$,
  $p$whimwren_private.storage_contract_id_v1(p_observation->>'contract') is distinct from 'whimwren.storage-registration-observation$p$, '1']);
-- storage_current_registration_plan_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_current_registration_plan_v1(text,uuid,uuid)$p$, 'b0702e6807ebc1eecc8b5f491fddf86c', 'a13d8b64e22e4e46f63a1769d805ef5d', array[
  $p$or m.provider_attempt is distinct from whimwren_private.storage_destructive_attempt_v1(m,j,'null'::jsonb)$p$,
  $p$or whimwren_private.storage_contract_ids_fold_v2(m.provider_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(whimwren_private.storage_destructive_attempt_v1(m,j,'null'::jsonb))$p$, '1']);
-- storage_delivery_issuer_compatible_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_delivery_issuer_compatible_v1(whimwren_private.storage_connections_v1,jsonb)$p$, 'f2b09bf89c9f7694a468116f7faaef72', '1e88fc7cf199995a1220953bb1b63ab8', array[
  $p$regexp_replace(saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-persisted-verification/2' then return true; end if;
 if regexp_replace(saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-persisted-verification$p$,
  $p$whimwren_private.storage_contract_id_v1(saved->>'contract')='whimwren.storage-persisted-verification/2' then return true; end if;
 if whimwren_private.storage_contract_id_v1(saved->>'contract') is distinct from 'whimwren.storage-persisted-verification$p$, '1']);
-- storage_destructive_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_destructive_attempt_v1(whimwren_private.resource_center_mutations_v1,whimwren_private.storage_jobs_v1,jsonb)$p$, '214813352852d7f025f99f6d7ae7837d', '9d9d4680edf2bd355358594d91ec6758', array[
  $p$'clued.storage-destructive-attempt$p$,
  $p$'whimwren.storage-destructive-attempt$p$, '1']);
-- storage_envelope_valid_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_envelope_valid_v1(jsonb)$p$, 'fdf47c9074ca0db34feaa4235fda24ba', 'eb68d0971272f26bcdc78f493e4a26c4', array[
  $p$regexp_replace(e->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-credential$p$,
  $p$whimwren_private.storage_contract_id_v1(e->>'contract')='whimwren.storage-credential$p$, '1']);
-- storage_job_provider_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_job_provider_attempt_v1(uuid,uuid,text,jsonb)$p$, '3dd9d69aa4a230df181161db11c10dd4', '73992e229826d4c04dda1f38f6780978', array[
  $p$'clued.resource-center-provider-attempt$p$,
  $p$'whimwren.resource-center-provider-attempt$p$, '1',
  $p$storage_contract_ids_fold_v1(p_attempt) is distinct from expected$p$,
  $p$storage_contract_ids_fold_v2(p_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1']);
-- storage_job_provider_attempt_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)$p$, '673884f9a642b5f83b016d5bd2c7854b', 'cff7372bbcbc42b595d31438899986b1', array[
  $p$'clued.resource-center-provider-attempt$p$,
  $p$'whimwren.resource-center-provider-attempt$p$, '1',
  $p$storage_contract_ids_fold_v1(p_attempt) is distinct from expected$p$,
  $p$storage_contract_ids_fold_v2(p_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1']);
-- storage_legacy_create_absent_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_legacy_create_absent_v1(text,jsonb)$p$, '165b28d080dbc24ff0877df2fb0056f2', 'b6f6b049b3f9345c144cd4a393c685f6', array[
  $p$private.storage_contract_ids_fold_v1(i->'proof') is distinct from jsonb_build_object('contract','clued.storage-create-absent$p$,
  $p$private.storage_contract_ids_fold_v2(i->'proof') is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object('contract','whimwren.storage-create-absent$p$, '1',
  $p$ent_id')$p$,
  $p$ent_id'))$p$, '1']);
-- storage_legacy_create_registration_observation_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_legacy_create_registration_observation_v1(jsonb,jsonb)$p$, '225e213af7329462f196872ceb79ddfb', '698f7b3707e7aa7484cf76c316c83cf3', array[
  $p$regexp_replace(p_observation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-registration-observation$p$,
  $p$whimwren_private.storage_contract_id_v1(p_observation->>'contract') is distinct from 'whimwren.storage-registration-observation$p$, '1']);
-- storage_legacy_create_registration_plan_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_legacy_create_registration_plan_v1(text,uuid,uuid)$p$, '6256cd93db8b83794ebce7c9dbafd311', 'c9eba916421d7a149933d02bba7f3104', array[
  $p$'clued.resource-center-provider-attempt$p$,
  $p$'whimwren.resource-center-provider-attempt$p$, '1',
  $p$storage_contract_ids_fold_v1(m.provider_attempt) is distinct from expected$p$,
  $p$storage_contract_ids_fold_v2(m.provider_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1',
  $p$whimwren_private.m1_sha256(expected)$p$,
  $p$whimwren_private.m1_sha256(m.provider_attempt)$p$, '3',
  $p$storage_contract_ids_fold_v1(descriptor->'attempt') is distinct from expected$p$,
  $p$storage_contract_ids_fold_v2(descriptor->'attempt') is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1']);
-- storage_legacy_directory_candidate_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_legacy_directory_candidate_v1(whimwren_private.storage_jobs_v1)$p$, '017fbdd25fded10da9cbc176d468141a', '37c117b9981ed6006dee929e162c94fb', array[
  $p$and m.provider_attempt=whimwren_private.storage_destructive_attempt_v1(m,j,'null'::jsonb)$p$,
  $p$and whimwren_private.storage_contract_ids_fold_v2(m.provider_attempt)=whimwren_private.storage_contract_ids_fold_v2(whimwren_private.storage_destructive_attempt_v1(m,j,'null'::jsonb))$p$, '1']);
-- storage_master_initialize_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_master_initialize_v1(uuid,uuid,boolean,text,text)$p$, '5582c83af7567e81e80f4e0b361f87e9', 'e5cc4f1c374cd315430ab6270008709d', array[
  $p$'clued.storage-master-disclosure/1'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-master-disclosure/1')$p$, '1']);
-- storage_master_native_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_master_native_v1(jsonb)$p$, 'ce286b6671abd69f3f522d10a2c629e9', '0c10febf17e3bd5f19fd0960beb61c0c', array[
  $p$regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-master-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version') is distinct from 'whimwren.storage-master-disclosure$p$, '1']);
-- storage_master_snapshot_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_master_snapshot_v1(uuid,uuid)$p$, 'b1e4ded5cf1b96beea531aaba26b9204', '61a390cb60e7518bf4a4b1e6ac1c5453', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract')='whimwren.storage-cloud-runtime$p$, '1']);
-- storage_modify_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_modify_attempt_v1(whimwren_private.resource_center_mutations_v1,whimwren_private.storage_jobs_v1,jsonb)$p$, 'd0e273dac8ed5e0ddeb073f8796e74c0', '9ca3ed7e6bbe85332e7cb92d51cf8cf6', array[
  $p$'clued.storage-modify-attempt$p$,
  $p$'whimwren.storage-modify-attempt$p$, '1']);
-- storage_normal_use_write_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_normal_use_write_v1(uuid,uuid,uuid,uuid,boolean,text,whimwren_audit_receipts,text,text)$p$, '7b2a2ba0e6c1356135a20dba9a85bd91', 'b99416e368ec6a92a9662937873ff0a1', array[
  $p$regexp_replace(p_disclosure,'^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-normal-use-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(p_disclosure) is distinct from 'whimwren.storage-normal-use-disclosure$p$, '1']);
-- storage_onboard_activate_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$, '0cf2da132aca16f2fc926c8fbd7a3253', '447e2e4e86dd3d2de7d34c586cca2f28', array[
  $p$'clued.storage-normal-use-disclosure/1' else 'clued.storage-read-disclosure/1'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-normal-use-disclosure/1') else whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-read-disclosure/1')$p$, '1',
  $p$regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure$p$, '3']);
-- storage_onboard_view_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_onboard_view_v1(whimwren_private.storage_onboard_attempts_v1)$p$, '78ccb7e0cbb06b9a7fe7c5cde4a1b2bb', '862cb99277b11060df281cea26542a25', array[
  $p$regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure$p$, '1']);
-- storage_policy_evaluate_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)$p$, 'ef4e695310c3fbabcf064519a2ebcaf1', 'be9f25be76b570f9781015f34dcfb498', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1']);
-- storage_policy_scope_digest_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_policy_scope_digest_v2(uuid)$p$, 'b3d4b4b504f31caa8207bdb5249788e9', 'e53357ccf3aca84daf4282949c8e86a5', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1',
  $p$'clued.storage-account-scope/2'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-account-scope/2')$p$, '1',
  $p$regexp_replace(p.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1(p.policy_version)$p$, '1']);
-- storage_policy_scope_digest_v3
select pg_temp.b8k_patch($p$whimwren_private.storage_policy_scope_digest_v3(uuid,text,text[])$p$, 'bfa9ec8fb9257500baee5efefc085fb9', 'da79d6fe48e2194a55f335eeba98ea9e', array[
  $p$'clued.storage-account-scope/2'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-account-scope/2')$p$, '1',
  $p$p_contract is distinct from 'clued.storage-account-scope/3' and p_contract is distinct from 'whimwren.storage-account-scope/3'$p$,
  $p$whimwren_private.storage_contract_id_v1(p_contract) is distinct from 'whimwren.storage-account-scope/3'$p$, '1',
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1',
  $p$regexp_replace(p.policy_version,'^clued\.(storage-|resource-center-)','whimwren.\1') else regexp_replace(p.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(p.policy_version) else whimwren_private.storage_contract_id_legacy_v1(p.policy_version)$p$, '1']);
-- storage_policy_transition_admin_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_policy_transition_admin_v2(jsonb)$p$, '3ded3c97aebd44cfeec9e36bff734b7c', '064d19eb162cfc7618e2dc4d6c7a1f21', array[
  $p$regexp_replace(doc->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-policy-transition/2'
    or regexp_replace(doc->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-account-consent$p$,
  $p$whimwren_private.storage_contract_id_v1(doc->>'contract') is distinct from 'whimwren.storage-policy-transition/2'
    or whimwren_private.storage_contract_id_v1(doc->>'disclosure_version') is distinct from 'whimwren.storage-account-consent$p$, '1']);
-- storage_policy_transition_inventory_v2
select pg_temp.b8k_patch($p$whimwren_private.storage_policy_transition_inventory_v2(uuid,uuid,jsonb)$p$, '10a85da443f04b1a363d97398c1df6f0', 'b68a9341796f87a9ab8501503e1f7877', array[
  $p$'clued.storage-transition-inventory/2'$p$,
  $p$whimwren_private.storage_contract_id_legacy_v1('whimwren.storage-transition-inventory/2')$p$, '1']);
-- storage_read_evaluate_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_read_evaluate_v1(text,uuid,text)$p$, '9df37727f35e6ca3b36509281647c524', '35b42cca2b29add2a6fc2968dd2dfa7b', array[
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(p.cloud_runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1']);
-- storage_registration_program_authority_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_registration_program_authority_v1(text,uuid,uuid,uuid)$p$, 'dcdf5b97611fc03c3144e21f5b740bdd', '360c6f51ca81522fb908d2cb0de94ce4', array[
  $p$regexp_replace(policy.scope_contract,'^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-account-scope$p$,
  $p$whimwren_private.storage_contract_id_v1(policy.scope_contract) is distinct from 'whimwren.storage-account-scope$p$, '1',
  $p$regexp_replace(runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime$p$,
  $p$whimwren_private.storage_contract_id_v1(runtime->>'contract') is distinct from 'whimwren.storage-cloud-runtime$p$, '1']);
-- storage_replace_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_replace_attempt_v1(whimwren_private.resource_center_mutations_v1,whimwren_private.storage_jobs_v1,jsonb)$p$, '3425dd72002bf9ef7bcb1a97f3688c42', '07b5327b820fd8993c65324323724111', array[
  $p$'clued.storage-replace-attempt$p$,
  $p$'whimwren.storage-replace-attempt$p$, '1']);
-- storage_semantic_observation_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_semantic_observation_v1(uuid,uuid,jsonb)$p$, 'b98abf405820f1c03e0087d3de6561a7', '4582ac3d7aa08ecf7d2b9658ade03536', array[
  $p$regexp_replace(o->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-semantic-observation$p$,
  $p$whimwren_private.storage_contract_id_v1(o->>'contract') is distinct from 'whimwren.storage-semantic-observation$p$, '1']);
-- storage_semantic_record_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_semantic_record_attempt_v1(uuid,uuid,jsonb,jsonb)$p$, '2e957aa7765bef9751455e4657efac93', '6ead2f254ef94623f0bd478b9e22ccc7', array[
  $p$regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-semantic-attempt$p$,
  $p$whimwren_private.storage_contract_id_v1(proof->>'contract') is distinct from 'whimwren.storage-semantic-attempt$p$, '1']);
-- storage_semantic_settle_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_semantic_settle_v1(text,jsonb)$p$, 'acad48108ca6e5836f2e3233a49d8735', '216c45281fe7c6ac56f97506ba536b92', array[
  $p$private.storage_contract_ids_fold_v1(i->'absence_proof') is distinct from jsonb_build_object('contract','clued.storage-create-absent$p$,
  $p$private.storage_contract_ids_fold_v2(i->'absence_proof') is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object('contract','whimwren.storage-create-absent$p$, '1',
  $p$ent_id')$p$,
  $p$ent_id'))$p$, '1']);
-- storage_subtree_attempt_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_subtree_attempt_v1(whimwren_private.resource_center_mutations_v1,whimwren_private.storage_jobs_v1,jsonb)$p$, '34661ecba7125c4b1270ad194af35637', '65b58dcca747c617bc4a308ff7ae1959', array[
  $p$'clued.storage-subtree-move-attempt$p$,
  $p$'whimwren.storage-subtree-move-attempt$p$, '1']);
-- storage_subtree_move_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_subtree_move_v1(whimwren_private.resource_center_profiles_v1,whimwren_private.resource_center_artifacts_v1,jsonb,uuid,uuid)$p$, '96be8bb4ec1f4d5011c89c346eb9d706', '0364f4caa59afaf0987a5e35ff70e0cb', array[
  $p$regexp_replace(m.verified_result_v2->'proof'->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-directory-move-verified$p$,
  $p$whimwren_private.storage_contract_id_v1(m.verified_result_v2->'proof'->>'contract')='whimwren.storage-directory-move-verified$p$, '1']);
-- storage_verified_before_conflict_v1
select pg_temp.b8k_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$, 'a4b343955f5acf62b0d5a7f98cbbfc07', '158609ace613c3f15480b45933169734', array[
  $p$   else
    attempt_expected:=jsonb_build_object('contract','clued.resource-center-provider-attempt$p$,
  $p$   else
    attempt_expected:=jsonb_build_object('contract','whimwren.resource-center-provider-attempt$p$, '1',
  $p$','UTF8')),'hex') end);
    end if;
    if whimwren_private.storage_contract_ids_fold_v1(m.provider_attempt) is distinct from attempt_expected$p$,
  $p$','UTF8')),'hex') end);
    end if;
    if whimwren_private.storage_contract_ids_fold_v2(m.provider_attempt) is distinct from whimwren_private.storage_contract_ids_fold_v2(attempt_expected)$p$, '1',
  $p$der-attempt:'||m.id::text,'intent_id',m.id,'attempt_digest',whimwren_private.m1_sha256(attempt_expected)$p$,
  $p$der-attempt:'||m.id::text,'intent_id',m.id,'attempt_digest',whimwren_private.m1_sha256(m.provider_attempt)$p$, '1',
  $p$,case j.mutation->>'operation' when 'delete'
          then 'clued.storage-trash-verified/1' else 'clued.storage-untrash-verified$p$,
  $p$,case j.mutation->>'operation' when 'delete'
          then 'whimwren.storage-trash-verified/1' else 'whimwren.storage-untrash-verified$p$, '1',
  $p$end if;
      expected:=post||jsonb_build_object('contract','clued.storage-adopt-verified$p$,
  $p$end if;
      expected:=post||jsonb_build_object('contract','whimwren.storage-adopt-verified$p$, '1',
  $p$e' then
      expected:=post||jsonb_build_object('contract','clued.storage-replace-verified$p$,
  $p$e' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-replace-verified$p$, '1',
  $p$y' then
      expected:=post||jsonb_build_object('contract','clued.storage-directory-move-verified$p$,
  $p$y' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-directory-move-verified$p$, '1',
  $p$') then
      expected:=post||jsonb_build_object('contract','clued.storage-$p$,
  $p$') then
      expected:=post||jsonb_build_object('contract','whimwren.storage-$p$, '1',
  $p$f' then
      expected:=post||jsonb_build_object('contract','clued.storage-create-verified$p$,
  $p$f' then
      expected:=post||jsonb_build_object('contract','whimwren.storage-create-verified$p$, '1',
  $p$
    else
    expected:=post||jsonb_build_object('contract','clued.storage-create-verified$p$,
  $p$
    else
    expected:=post||jsonb_build_object('contract','whimwren.storage-create-verified$p$, '1',
  $p$ovider_access_digest');
    end if;
    if whimwren_private.storage_contract_ids_fold_v1(proof) is distinct from expected$p$,
  $p$ovider_access_digest');
    end if;
    if whimwren_private.storage_contract_ids_fold_v2(proof) is distinct from whimwren_private.storage_contract_ids_fold_v2(expected)$p$, '1']);
-- task_goal_delivery_file_v1
select pg_temp.b8k_patch($p$whimwren_private.task_goal_delivery_file_v1(uuid,text,uuid,jsonb,jsonb,text,boolean)$p$, 'ce5cc9886a043f9a0b45715713f02708', 'adf955254dd1fe69e8bdc74be58b46e0', array[
  $p$regexp_replace(coalesce(proof->>'contract',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-create-verified/2','clued.storage-create-verified/3','clued.storage-replace-verified$p$,
  $p$whimwren_private.storage_contract_id_v1(coalesce(proof->>'contract','')) not in ('whimwren.storage-create-verified/2','whimwren.storage-create-verified/3','whimwren.storage-replace-verified$p$, '1',
  $p$regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-replace-verified$p$,
  $p$whimwren_private.storage_contract_id_v1(proof->>'contract')='whimwren.storage-replace-verified$p$, '1']);
-- whimwren_resource_center_authority_v1
select pg_temp.b8k_patch($p$whimwren_resource_center_authority_v1(text,jsonb)$p$, '7733a2f5467848a82d89ad56021b3917', '4a2d1521628c5255e2d7ef8eda92b422', array[
  $p$regexp_replace(coalesce(p_request->>'policy_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1')<>'clued.resource-center-mutation-policy$p$,
  $p$whimwren_private.storage_contract_id_v1(coalesce(p_request->>'policy_version',''))<>'whimwren.resource-center-mutation-policy$p$, '1',
  $p$regexp_replace(policy_version,'^clued\.(storage-|resource-center-)','whimwren.\1')=regexp_replace(p_request->>'policy_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(policy_version)=whimwren_private.storage_contract_id_v1(p_request->>'policy_version')$p$, '1']);
-- whimwren_resource_center_mutation_journal_v1
select pg_temp.b8k_patch($p$whimwren_resource_center_mutation_journal_v1(uuid,jsonb)$p$, 'ad2a4b4543332c9b33a95c5b4d469d8e', '1718c3515fcb01101784d5db7f32391b', array[
  $p$regexp_replace(v_exact_binding->>'policy_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from regexp_replace(v_profile.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(v_exact_binding->>'policy_version') is distinct from whimwren_private.storage_contract_id_v1(v_profile.policy_version)$p$, '1']);
-- whimwren_storage_normal_use_v1
select pg_temp.b8k_patch($p$whimwren_storage_normal_use_v1(jsonb)$p$, '0841121ca6c603b0a789b65e794d1f18', '067d296f0e8ef84d01ce457dbe2ae1f4', array[
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version')$p$, '1']);
-- whimwren_storage_onboard_v1
select pg_temp.b8k_patch($p$whimwren_storage_onboard_v1(text,jsonb)$p$, '4d097bf1691e80efd8dc3deb2c4112fa', 'fa8a4743dc931c6a2eaabb5bcc667e89', array[
  $p$regexp_replace(coalesce(p_input->>'disclosure_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-onboard-disclosure/1','clued.storage-onboard-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(coalesce(p_input->>'disclosure_version','')) not in ('whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure$p$, '1',
  $p$regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version')='whimwren.storage-onboard-disclosure$p$, '1']);
-- whimwren_storage_owner_lifecycle_v1
select pg_temp.b8k_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$, 'b409a9f49ecff9052bdd33b6e4c10ce1', '7cd17cfa7ec026cf3747d1cc5c16ad93', array[
  $p$wner_lifecycle_v1 where id=l.id for update;
    if l.state='completed' and op in ('recover','reconnect_activate') then return case when regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$wner_lifecycle_v1 where id=l.id for update;
    if l.state='completed' and op in ('recover','reconnect_activate') then return case when whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$er','reconnect_activate') then raise exception 'storage_owner_lifecycle_replayed' using errcode='42501'; end if;
      return case when regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$er','reconnect_activate') then raise exception 'storage_owner_lifecycle_replayed' using errcode='42501'; end if;
      return case when whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$conflict' using errcode='40001'; end if;
  end if;
  if l.id is not null and l.operation='delete' and l.intent_id is not null and (
    regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$conflict' using errcode='40001'; end if;
  end if;
  if l.id is not null and l.operation='delete' and l.intent_id is not null and (
    whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$/2'
    or exists(select 1 from whimwren_private.resource_center_mutations_v1 m where m.id=l.intent_id
      and regexp_replace(m.authority_request->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-root-lifecycle$p$,
  $p$/2'
    or exists(select 1 from whimwren_private.resource_center_mutations_v1 m where m.id=l.intent_id
      and whimwren_private.storage_contract_id_v1(m.authority_request->>'contract')='whimwren.storage-owner-root-lifecycle$p$, '1',
  $p$this durable whole-root intent. Neither
    -- caller input nor a changed confirmation can select another mode.
    if whimwren_private.storage_contract_ids_fold_v1(l.confirmation-'snapshot') is distinct from jsonb_build_object(
      'contract','clued.storage-owner-confirmation$p$,
  $p$this durable whole-root intent. Neither
    -- caller input nor a changed confirmation can select another mode.
    if whimwren_private.storage_contract_ids_fold_v2(l.confirmation-'snapshot') is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object(
      'contract','whimwren.storage-owner-confirmation$p$, '1',
  $p$/2','root_folder_id',root,'confirmed',true,
      'trash_created_root',true,'confirmation_mode','whole_created_root_v2')$p$,
  $p$/2','root_folder_id',root,'confirmed',true,
      'trash_created_root',true,'confirmation_mode','whole_created_root_v2'))$p$, '1',
  $p$sion=p.version
        and m.request_sha256=l.request_digest and m.exact_request=l.confirmation-'snapshot'
        and whimwren_private.storage_contract_ids_fold_v1(m.authority_request)=jsonb_build_object('contract','clued.storage-owner-root-lifecycle$p$,
  $p$sion=p.version
        and m.request_sha256=l.request_digest and m.exact_request=l.confirmation-'snapshot'
        and whimwren_private.storage_contract_ids_fold_v2(m.authority_request)=whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object('contract','whimwren.storage-owner-root-lifecycle$p$, '1',
  $p$/2',
          'purpose','owner_root_decommission','root_folder_id',root,'confirmation_mode','whole_created_root_v2')$p$,
  $p$/2',
          'purpose','owner_root_decommission','root_folder_id',root,'confirmation_mode','whole_created_root_v2'))$p$, '1',
  $p$ion 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    confirmation:=p_input->'confirmation';
    whole_root:=coalesce(regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$ion 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    confirmation:=p_input->'confirmation';
    whole_root:=coalesce(whimwren_private.storage_contract_id_v1(confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$/2',false);
    if whole_root then
      if op<>'delete_prepare' or whimwren_private.storage_contract_ids_fold_v1(confirmation) is distinct from jsonb_build_object(
        'contract','clued.storage-owner-confirmation$p$,
  $p$/2',false);
    if whole_root then
      if op<>'delete_prepare' or whimwren_private.storage_contract_ids_fold_v2(confirmation) is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object(
        'contract','whimwren.storage-owner-confirmation$p$, '1',
  $p$/2','root_folder_id',root,'confirmed',true,
        'trash_created_root',true,'confirmation_mode','whole_created_root_v2')$p$,
  $p$/2','root_folder_id',root,'confirmed',true,
        'trash_created_root',true,'confirmation_mode','whole_created_root_v2'))$p$, '1',
  $p$ then
        raise exception 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    elsif regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$ then
        raise exception 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    elsif whimwren_private.storage_contract_id_v1(confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '2',
  $p$distinct from 'boolean'
        or jsonb_typeof(confirmation->'default_refresh') is distinct from 'boolean'
        or whimwren_private.storage_contract_ids_fold_v1(confirmation) is distinct from jsonb_build_object('contract','clued.storage-owner-confirmation$p$,
  $p$distinct from 'boolean'
        or jsonb_typeof(confirmation->'default_refresh') is distinct from 'boolean'
        or whimwren_private.storage_contract_ids_fold_v2(confirmation) is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object('contract','whimwren.storage-owner-confirmation$p$, '1',
  $p$/4',
          'root_folder_id',root,'confirmed',true,'master_enabled',confirmation->'master_enabled',
          'disclosure_version','clued.storage-master-disclosure$p$,
  $p$/4',
          'root_folder_id',root,'confirmed',true,'master_enabled',confirmation->'master_enabled',
          'disclosure_version','whimwren.storage-master-disclosure$p$, '1',
  $p$/1','default_refresh',confirmation->'default_refresh',
          'refresh_disclosure_version','clued.storage-reconnect-refresh-disclosure/1')$p$,
  $p$/1','default_refresh',confirmation->'default_refresh',
          'refresh_disclosure_version','whimwren.storage-reconnect-refresh-disclosure/1'))$p$, '1',
  $p$n
      if op<>'reconnect_begin' or jsonb_typeof(confirmation->'master_enabled') is distinct from 'boolean'
        or whimwren_private.storage_contract_ids_fold_v1(confirmation) is distinct from jsonb_build_object('contract','clued.storage-owner-confirmation$p$,
  $p$n
      if op<>'reconnect_begin' or jsonb_typeof(confirmation->'master_enabled') is distinct from 'boolean'
        or whimwren_private.storage_contract_ids_fold_v2(confirmation) is distinct from whimwren_private.storage_contract_ids_fold_v2(jsonb_build_object('contract','whimwren.storage-owner-confirmation$p$, '1',
  $p$/3',
          'root_folder_id',root,'confirmed',true,'master_enabled',confirmation->'master_enabled',
          'disclosure_version','clued.storage-master-disclosure/1')$p$,
  $p$/3',
          'root_folder_id',root,'confirmed',true,'master_enabled',confirmation->'master_enabled',
          'disclosure_version','whimwren.storage-master-disclosure/1'))$p$, '1',
  $p$ then
        raise exception 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    elsif regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-owner-confirmation$p$,
  $p$ then
        raise exception 'storage_owner_lifecycle_denied' using errcode='42501'; end if;
    elsif whimwren_private.storage_contract_id_v1(confirmation->>'contract') is distinct from 'whimwren.storage-owner-confirmation$p$, '1',
  $p$' or not coalesce(stop.denied,false)
        or stop.generation is distinct from (p_input->>'root_stop_generation')::bigint
        or (regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-owner-confirmation/3','clued.storage-owner-confirmation$p$,
  $p$' or not coalesce(stop.denied,false)
        or stop.generation is distinct from (p_input->>'root_stop_generation')::bigint
        or (whimwren_private.storage_contract_id_v1(confirmation->>'contract') not in ('whimwren.storage-owner-confirmation/3','whimwren.storage-owner-confirmation$p$, '1',
  $p$ision:'||(p_input->>'request_id'),
        'mutation',jsonb_build_object('title','重新连接 Google Drive 资料根',
          'content',case when regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') in ('clued.storage-owner-confirmation/3','clued.storage-owner-confirmation$p$,
  $p$ision:'||(p_input->>'request_id'),
        'mutation',jsonb_build_object('title','重新连接 Google Drive 资料根',
          'content',case when whimwren_private.storage_contract_id_v1(confirmation->>'contract') in ('whimwren.storage-owner-confirmation/3','whimwren.storage-owner-confirmation$p$, '1',
  $p$ure_v1(coalesce(p.display_name,p.managed_root))||E'\nOwner 确认的总开关初始状态：'||case when normal then '全开' else '关闭' end
          ||case when regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$ure_v1(coalesce(p.display_name,p.managed_root))||E'\nOwner 确认的总开关初始状态：'||case when normal then '全开' else '关闭' end
          ||case when whimwren_private.storage_contract_id_v1(confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$ault_blocked,receipt_id)
      values(u,p.id,p.version,decision,dv,c.provider,c.provider_subject,app.oauth_client_id,
        case when regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') in ('clued.storage-owner-confirmation/3','clued.storage-owner-confirmation$p$,
  $p$ault_blocked,receipt_id)
      values(u,p.id,p.version,decision,dv,c.provider,c.provider_subject,app.oauth_client_id,
        case when whimwren_private.storage_contract_id_v1(confirmation->>'contract') in ('whimwren.storage-owner-confirmation/3','whimwren.storage-owner-confirmation$p$, '1',
  $p$lues(c.id,u,r.id);
    update whimwren_private.storage_owner_lifecycle_v1 x set state='completed',result=answer where x.id=l.id;
    if regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') in ('clued.storage-owner-confirmation/3','clued.storage-owner-confirmation$p$,
  $p$lues(c.id,u,r.id);
    update whimwren_private.storage_owner_lifecycle_v1 x set state='completed',result=answer where x.id=l.id;
    if whimwren_private.storage_contract_id_v1(l.confirmation->>'contract') in ('whimwren.storage-owner-confirmation/3','whimwren.storage-owner-confirmation$p$, '1',
  $p$x set result=answer where x.id=l.id;
    end if;
    -- Completed replay returns above this branch and cannot undo a later stop.
    if regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$x set result=answer where x.id=l.id;
    end if;
    -- Completed replay returns above this branch and cannot undo a later stop.
    if whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$oauth_client_id',c.oauth_client_id,'root_folder_id',root,'root_parent_id',p.root_parent_id,'created_by_clued',true)
        ||case when regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$oauth_client_id',c.oauth_client_id,'root_folder_id',root,'root_parent_id',p.root_parent_id,'created_by_clued',true)
        ||case when whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1',
  $p$/2'
          then jsonb_build_object('root_trash_confirmation_mode','whole_created_root_v2') else '{}'::jsonb end)
      ||case when regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation$p$,
  $p$/2'
          then jsonb_build_object('root_trash_confirmation_mode','whole_created_root_v2') else '{}'::jsonb end)
      ||case when whimwren_private.storage_contract_id_v1(l.confirmation->>'contract')='whimwren.storage-owner-confirmation$p$, '1']);
-- whimwren_storage_read_access_v1
select pg_temp.b8k_patch($p$whimwren_storage_read_access_v1(jsonb)$p$, '4d900cd39142b32568dac49514940abf', '969dd702af50352e493bc92500247168', array[
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version')$p$, '1']);
-- whimwren_storage_write_access_v1
select pg_temp.b8k_patch($p$whimwren_storage_write_access_v1(jsonb)$p$, '790df51696c3785e0d028661d876e281', '8a2c1dd4e323a4539844afe77b6b748c', array[
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$,
  $p$whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version')$p$, '1']);

-- 3. Data: profiles of revoked connections (history) take the new policy id. Scope digests hash policy_version in the
--    family of the policy's own scope id, so every policy's stored digest that matched before still matches.
update whimwren_private.resource_center_profiles_v1
  set policy_version = whimwren_private.storage_contract_id_v1(policy_version)
  where policy_version is distinct from whimwren_private.storage_contract_id_v1(policy_version);

-- 4. Nothing reads the old fold any more.
do $drop$
begin
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public', 'whimwren_private') and p.proname <> 'storage_contract_ids_fold_v1'
        and p.prosrc like '%storage_contract_ids_fold_v1%') then
    raise exception 'whimwren_b8k_fold_v1_still_used';
  end if;
end $drop$;
drop function if exists whimwren_private.storage_contract_ids_fold_v1(jsonb);

-- 5. Checks: only the three helpers spell the old name; no CHECK or default names it; no policy digest broke.
do $check$
declare names text; broken integer;
begin
  select string_agg(n.nspname || '.' || p.proname, ', ' order by p.proname) into names
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'whimwren_private')
    and p.proname not in ('storage_contract_id_v1', 'storage_contract_id_legacy_v1', 'storage_contract_ids_fold_v2')
    and (p.prosrc ~ 'clued\.(storage|resource-center)-' or strpos(p.prosrc, $q$'clued.\1'$q$) > 0
      or strpos(p.prosrc, '^clued\.') > 0 or strpos(p.prosrc, 'storage_contract_ids_fold_v1') > 0);
  if names is not null then raise exception 'whimwren_b8k_old_name_left: %', names; end if;
  select string_agg(k.conrelid::regclass || '.' || k.conname, ', ') into names
  from pg_catalog.pg_constraint k
  where k.connamespace = 'whimwren_private'::regnamespace and pg_get_constraintdef(k.oid) ~ 'clued\.(storage|resource-center)-';
  if names is not null then raise exception 'whimwren_b8k_old_name_left: %', names; end if;
  select string_agg(d.adrelid::regclass::text, ', ') into names
  from pg_catalog.pg_attrdef d join pg_catalog.pg_class c on c.oid = d.adrelid
  where c.relnamespace = 'whimwren_private'::regnamespace and pg_get_expr(d.adbin, d.adrelid) ~ 'clued\.(storage|resource-center)-';
  if names is not null then raise exception 'whimwren_b8k_old_name_left: %', names; end if;
  select count(*) into broken
  from b8k_policy_digest_before b
  join whimwren_private.storage_account_policies_v2 p on p.id = b.id
  where b.matched
    and p.scope_digest is distinct from whimwren_private.storage_policy_scope_digest_v3(p.connection_id, p.scope_contract, p.actions);
  if broken > 0 then raise exception 'whimwren_b8k_policy_digest_changed: % policies', broken; end if;
end $check$;

notify pgrst, 'reload schema';
